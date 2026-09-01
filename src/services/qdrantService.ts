/**
 * Lightweight Qdrant client used to persist tool/server embeddings.
 *
 * Design notes
 * ------------
 * - The @qdrant/js-client-rest SDK is imported lazily so deployments that keep
 *   the legacy pgvector path (SmartRoutingConfig.qdrantUrl empty) do not pay the
 *   import cost of the SDK.
 * - All operations are idempotent: upsert replaces previous points with the same
 *   content_id, and deleteByFilter reclaims stale entries.
 * - Collections are auto-created on first write with a COSINE distance metric
 *   (matches the semantics the smart-routing engine uses for similarity ranking)
 *   and a configurable size.
 */

import type { SmartRoutingConfig } from '../utils/smartRouting.js';
import { logger } from '../utils/logger.js';
import { getSmartRoutingConfig } from '../utils/smartRouting.js';

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export type EmbeddingKind = 'tool' | 'server';

export interface EmbeddingMetadata {
  kind: EmbeddingKind;
  serverName: string;
  toolName?: string;
  description?: string;
  inputSchema?: any;
  toolSetHash?: string;
  contentId?: string;
  textContent?: string;
  /** Name of the embedding model used to generate the vector. */
  model?: string;
  /** Dimensions of the persisted vector (purely informational / audit trail). */
  dimensions?: number;
  /** Serialized timestamp (ISO string) when the point was last updated. */
  updatedAt?: string;
  /** Catch-all for any future metadata the caller wants to attach. */
  [key: string]: any;
}

export interface SearchResult {
  pointId: string;
  contentId: string;
  kind: EmbeddingKind;
  similarity: number;
  text_content: string;
  metadata: EmbeddingMetadata;
  model?: string;
}

// ---------------------------------------------------------------------------
// Client singleton
// ---------------------------------------------------------------------------

type QdrantClient = any; // The @qdrant/js-client-rest type is resolved lazily.

let clientPromise: Promise<QdrantClient> | null = null;
let lastConfigSnapshot: { url: string; apiKey: string } | null = null;

const ensureClient = async (): Promise<{ client: QdrantClient; config: SmartRoutingConfig }> => {
  const config = await getSmartRoutingConfig();
  const qdrantUrl = (config.qdrantUrl || process.env.QDRANT_URL || '').trim();
  if (!qdrantUrl) {
    throw new Error(
      'Qdrant is not configured. Set SmartRoutingConfig.qdrantUrl or QDRANT_URL env var.',
    );
  }
  const qdrantApiKey = (config.qdrantApiKey || process.env.QDRANT_API_KEY || '').trim();

  const snapshot = { url: qdrantUrl, apiKey: qdrantApiKey };
  if (
    clientPromise &&
    lastConfigSnapshot &&
    lastConfigSnapshot.url === snapshot.url &&
    lastConfigSnapshot.apiKey === snapshot.apiKey
  ) {
    const client = await clientPromise;
    return { client, config };
  }

  clientPromise = (async () => {
    const { QdrantClient } = await import('@qdrant/js-client-rest');
    const client = new QdrantClient({
      url: qdrantUrl,
      ...(qdrantApiKey ? { apiKey: qdrantApiKey } : {}),
    });
    lastConfigSnapshot = snapshot;
    logger.log(`[Qdrant] Initialized client against ${qdrantUrl}`);
    return client;
  })();

  const client = await clientPromise;
  return { client, config };
};

const getCollectionName = (config: SmartRoutingConfig): string =>
  config.qdrantCollection || 'mcphub_embeddings';

// Cosine similarity in Qdrant is stored as 1 - cosine_distance, and the raw
// distance returned by search is the cosine distance. Convert back to the
// 0-1 similarity score the rest of the codebase already expects.
// The formula used below is stable regardless of whether distances are clipped.
const distanceToSimilarity = (distance: number): number => {
  if (!Number.isFinite(distance)) return 0;
  return Math.max(0, Math.min(1, 1 - distance));
};

// ---------------------------------------------------------------------------
// Collection setup
// ---------------------------------------------------------------------------

const ensureCollection = async (client: QdrantClient, collectionName: string, dimensions: number): Promise<void> => {
  try {
    const info = await client.collectionExists(collectionName);
    if (info?.exists) {
      // Qdrant's collection-config API exposes the vectors size. When it differs
      // from the requested dimensions we recreate — this only happens when the
      // embedding model changes, which already triggers a full resync upstream.
      try {
        const details = await client.getCollection(collectionName);
        const params = details?.config?.params;
        const size =
          typeof params?.vectors?.size === 'number'
            ? params.vectors.size
            : params?.vectors?.vectors?.size;
        if (size && size !== dimensions) {
          logger.warn(
            `[Qdrant] Collection "${collectionName}" has size=${size}, recreating with size=${dimensions}`,
          );
          await client.deleteCollection(collectionName);
        } else {
          return;
        }
      } catch (detailErr: any) {
        logger.warn(`[Qdrant] Could not read collection details, assuming exists: ${detailErr?.message}`);
        return;
      }
    }

    await client.createCollection(collectionName, {
      vectors: {
        size: dimensions,
        distance: 'Cosine',
      },
      optimizers_config: {
        default_segment_number: 2,
        memmap_threshold: 20000,
        indexing_threshold: 500,
      },
      // HNSW options work well for the typical server/tool embedding cardinality
      hnsw_config: {
        m: 16,
        ef_construct: 100,
        full_scan_threshold: 10000,
      },
    });

    // Add payload indices on fields used for filtering/searching.
    try {
      await Promise.all([
        client.createPayloadIndex(collectionName, {
          field_name: 'kind',
          field_schema: 'keyword',
          wait: true,
        }),
        client.createPayloadIndex(collectionName, {
          field_name: 'serverName',
          field_schema: 'keyword',
          wait: true,
        }),
        client.createPayloadIndex(collectionName, {
          field_name: 'contentId',
          field_schema: 'keyword',
          wait: true,
        }),
        client.createPayloadIndex(collectionName, {
          field_name: 'model',
          field_schema: 'keyword',
          wait: true,
        }),
      ]);
    } catch (indexErr: any) {
      logger.warn(`[Qdrant] Payload index creation skipped: ${indexErr?.message}`);
    }

    logger.log(`[Qdrant] Collection "${collectionName}" created (size=${dimensions}, metric=Cosine)`);
  } catch (err: any) {
    if (err?.message?.includes('already exists') || err?.status?.['AlreadyExists?']) {
      return;
    }
    throw err;
  }
};

// ---------------------------------------------------------------------------
// Core operations
// ---------------------------------------------------------------------------

/**
 * Upsert a single embedding.
 *
 * point ID is deterministically derived from `contentId` — this keeps the
 * upsert behavior stable across restarts and compatible with the delete
 * operations below (which filter by contentId too).
 */
export const saveEmbedding = async (
  kind: EmbeddingKind,
  contentId: string,
  textContent: string,
  embedding: number[],
  metadata: EmbeddingMetadata,
  model?: string,
): Promise<void> => {
  if (!embedding || embedding.length === 0) {
    throw new Error('[Qdrant] saveEmbedding requires a non-empty vector');
  }
  const { client, config } = await ensureClient();
  const collection = getCollectionName(config);
  await ensureCollection(client, collection, embedding.length);

  const pointId = hashToUuid(contentId);
  const payload: EmbeddingMetadata = {
    ...metadata,
    kind,
    contentId,
    textContent,
    model: model ?? metadata.model,
    dimensions: embedding.length,
    updatedAt: new Date().toISOString(),
  };

  await client.upsert(collection, {
    wait: true,
    points: [
      {
        id: pointId,
        vector: embedding,
        payload,
      },
    ],
  });
};

/**
 * Bulk upsert. Preferred to saveEmbedding() when there is more than one point,
 * as it amortizes the HTTP round-trip.
 */
export const upsertMany = async (
  points: Array<{
    kind: EmbeddingKind;
    contentId: string;
    textContent: string;
    embedding: number[];
    metadata: EmbeddingMetadata;
    model?: string;
  }>,
): Promise<void> => {
  if (!points.length) return;
  const dims = points[0].embedding.length;
  const { client, config } = await ensureClient();
  const collection = getCollectionName(config);
  await ensureCollection(client, collection, dims);

  const qpoints = points.map((p) => ({
    id: hashToUuid(p.contentId),
    vector: p.embedding,
    payload: {
      ...p.metadata,
      kind: p.kind,
      contentId: p.contentId,
      textContent: p.textContent,
      model: p.model ?? p.metadata.model,
      dimensions: p.embedding.length,
      updatedAt: new Date().toISOString(),
    } as EmbeddingMetadata,
  }));

  // Qdrant prefers batches <= 1000 points per request.
  const batchSize = 500;
  for (let i = 0; i < qpoints.length; i += batchSize) {
    await client.upsert(collection, {
      wait: true,
      points: qpoints.slice(i, i + batchSize),
    });
  }
};

/**
 * Remove stale tool embeddings whose content IDs are not in currentContentIds.
 * Returns the number of points removed.
 */
export const deleteStaleToolEmbeddings = async (
  serverName: string,
  currentContentIds: string[],
  model?: string,
): Promise<number> => {
  const { client, config } = await ensureClient();
  const collection = getCollectionName(config);

  try {
    // Get all tool points for the server, then remove those with missing contentId
    const filter: Record<string, any> = {
      must: [
        { key: 'kind', match: { value: 'tool' } },
        { key: 'serverName', match: { value: serverName } },
      ],
    };
    if (model) {
      filter.must.push({ key: 'model', match: { value: model } });
    }

    const allPoints = await scrollAll(client, collection, filter, ['contentId']);
    const keep = new Set(currentContentIds);
    const toDelete = allPoints.filter((p) => !keep.has(String(p.payload?.contentId || '')));
    if (toDelete.length === 0) return 0;

    await client.delete(collection, {
      wait: true,
      points: toDelete.map((p) => p.id),
    });
    return toDelete.length;
  } catch (err: any) {
    logger.warn(`[Qdrant] deleteStaleToolEmbeddings failed: ${err?.message}`);
    return 0;
  }
};

/**
 * Delete every point whose serverName matches. Removes both tool & server points.
 */
export const deleteByServerName = async (serverName: string): Promise<number> => {
  const { client, config } = await ensureClient();
  const collection = getCollectionName(config);

  try {
    const filter = {
      must: [{ key: 'serverName', match: { value: serverName } }],
    };
    const toDelete = await scrollAll(client, collection, filter, []);
    if (toDelete.length === 0) return 0;
    await client.delete(collection, {
      wait: true,
      points: toDelete.map((p) => p.id),
    });
    return toDelete.length;
  } catch (err: any) {
    logger.warn(`[Qdrant] deleteByServerName failed: ${err?.message}`);
    return 0;
  }
};

/**
 * KNN-like similarity search. Mirrors the legacy VectorEmbeddingRepository
 * signature so the smart-routing layer can switch between back-ends with a
 * single condition.
 */
export const searchSimilar = async (
  vector: number[],
  limit: number,
  threshold: number,
  kinds?: EmbeddingKind[],
): Promise<SearchResult[]> => {
  if (!vector || vector.length === 0) return [];
  const { client, config } = await ensureClient();
  const collection = getCollectionName(config);
  await ensureCollection(client, collection, vector.length);

  const filter: Record<string, any> | undefined =
    kinds && kinds.length > 0
      ? {
          should: kinds.map((k) => ({ key: 'kind', match: { value: k } })),
        }
      : undefined;

  const raw = await client.search(collection, {
    vector,
    limit: Math.max(1, Math.min(10000, limit)),
    with_payload: true,
    with_vector: false,
    filter,
    // Use higher ef for search for better recall at modest latency cost
    params: { hnsw_ef: 128 },
  });

  const results: SearchResult[] = [];
  for (const hit of raw || []) {
    const similarity = distanceToSimilarity(hit.score);
    if (similarity < threshold) continue;
    const payload = (hit.payload ?? {}) as EmbeddingMetadata;
    results.push({
      pointId: String(hit.id),
      contentId: String(payload.contentId || ''),
      kind: payload.kind || 'tool',
      similarity,
      text_content: payload.textContent || '',
      metadata: payload,
      model: payload.model,
    });
  }
  return results;
};

// ---------------------------------------------------------------------------
// Skip-check helpers (mirror methods on VectorEmbeddingRepository)
// ---------------------------------------------------------------------------

export const countByServerNameAndModel = async (
  serverName: string,
  model: string,
): Promise<number> => {
  const { client, config } = await ensureClient();
  const collection = getCollectionName(config);
  const filter = {
    must: [
      { key: 'kind', match: { value: 'tool' } },
      { key: 'serverName', match: { value: serverName } },
      { key: 'model', match: { value: model } },
    ],
  };
  const points = await scrollAll(client, collection, filter, ['contentId']);
  return points.length;
};

export interface ToolIdentityRow {
  contentId: string;
  toolSetHash: string;
}

export const getToolIdentityByServerNameAndModel = async (
  serverName: string,
  model: string,
): Promise<ToolIdentityRow[]> => {
  const { client, config } = await ensureClient();
  const collection = getCollectionName(config);
  const filter = {
    must: [
      { key: 'kind', match: { value: 'tool' } },
      { key: 'serverName', match: { value: serverName } },
      { key: 'model', match: { value: model } },
    ],
  };
  const points = await scrollAll(client, collection, filter, ['contentId', 'toolSetHash']);
  return points.map((p) => ({
    contentId: String(p.payload?.contentId || ''),
    toolSetHash: String(p.payload?.toolSetHash || ''),
  }));
};

export interface EmbeddingStatus {
  kind: EmbeddingKind;
  content_id: string;
  text_content: string;
  model?: string;
  hasEmbedding: boolean;
}

export const findEmbeddingStatus = async (
  kind: EmbeddingKind,
  serverName: string,
): Promise<EmbeddingStatus | null> => {
  const { client, config } = await ensureClient();
  const collection = getCollectionName(config);
  const filter = {
    must: [
      { key: 'kind', match: { value: kind } },
      { key: 'serverName', match: { value: serverName } },
    ],
  };
  const points = await scrollAll(client, collection, filter, [
    'contentId',
    'textContent',
    'model',
  ]);
  if (!points.length) return null;
  const first = points[0].payload || ({} as any);
  return {
    kind,
    content_id: String(first.contentId || serverName),
    text_content: String(first.textContent || ''),
    model: first.model,
    hasEmbedding: true,
  };
};

// ---------------------------------------------------------------------------
// Dimension checks / maintenance
// ---------------------------------------------------------------------------

/**
 * Verify that the current collection (if any) matches the expected vector size.
 * When it does not, recreate the collection (and return true) so that the
 * caller knows to schedule a full embedding resync.
 */
export const ensureCollectionDimensions = async (dimensionsNeeded: number): Promise<boolean> => {
  const { client, config } = await ensureClient();
  const collection = getCollectionName(config);
  try {
    const info = await client.collectionExists(collection);
    if (!info?.exists) {
      await ensureCollection(client, collection, dimensionsNeeded);
      return false; // first setup, no resync needed
    }
    const details = await client.getCollection(collection);
    const params = details?.config?.params;
    const size =
      typeof params?.vectors?.size === 'number'
        ? params.vectors.size
        : params?.vectors?.vectors?.size;
    if (!size || size === dimensionsNeeded) return false;
    logger.warn(
      `[Qdrant] Collection dimensions mismatch (${size} != ${dimensionsNeeded}), recreating.`,
    );
    await client.deleteCollection(collection);
    await ensureCollection(client, collection, dimensionsNeeded);
    return true;
  } catch (err: any) {
    logger.warn(`[Qdrant] ensureCollectionDimensions failed: ${err?.message}`);
    return false;
  }
};

export const createVectorIndex = async (dimensions: number): Promise<{
  success: boolean;
  indexType: string | null;
  message: string;
}> => {
  const { client, config } = await ensureClient();
  const collection = getCollectionName(config);
  try {
    await ensureCollection(client, collection, dimensions);
    return {
      success: true,
      indexType: 'hnsw',
      message: `Qdrant HNSW index ready for ${dimensions} dimensions`,
    };
  } catch (err: any) {
    return {
      success: false,
      indexType: null,
      message: err?.message || 'Failed to setup Qdrant collection',
    };
  }
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const scrollAll = async (
  client: QdrantClient,
  collection: string,
  filter: Record<string, any>,
  withPayloadFields: string[],
): Promise<Array<{ id: string; payload: EmbeddingMetadata | null }>> => {
  const results: Array<{ id: string; payload: EmbeddingMetadata | null }> = [];
  let nextPageOffset: any = null;
  const pageSize = 500;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const res = await client.scroll(collection, {
      filter,
      limit: pageSize,
      with_payload: withPayloadFields.length === 0 ? false : { include: withPayloadFields },
      with_vector: false,
      offset: nextPageOffset ?? undefined,
    });
    const points = res?.points ?? [];
    for (const p of points) {
      results.push({ id: String(p.id), payload: (p.payload ?? null) as EmbeddingMetadata | null });
    }
    if (points.length < pageSize) break;
    nextPageOffset = res?.next_page_offset;
    if (!nextPageOffset) break;
  }
  return results;
};

/**
 * Stable hash-to-uuid helper. Qdrant prefers UUID v4 formatted IDs when using
 * UUID point IDs, so we format a deterministic 128-bit SHA-256 hash as a
 * UUID-shaped string. This is intentionally NOT cryptographic (we only need
 * collision resistance within an MCPHub instance).
 */
const hashToUuid = (input: string): string => {
  // Node 19+ provides crypto.webcrypto; fall back to manual XOR-based folding
  // in the rare case it's missing (keeps this file testable without a mock).
  try {
    const encoder = new TextEncoder();
    const data = encoder.encode(input);
    const hashBytes = sha256Sync(data);
    // Set the version to 4 (pseudo-random) and variant to 10xxxxxx (RFC 4122).
    hashBytes[6] = (hashBytes[6] & 0x0f) | 0x40;
    hashBytes[8] = (hashBytes[8] & 0x3f) | 0x80;
    const hex = bytesToHex(hashBytes.slice(0, 16));
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  } catch {
    // Unlikely fallback: just use a UUID-formatted placeholder. Callers who get
    // here should not be relying on cross-run deterministic point IDs.
    return `00000000-0000-0000-0000-${padZero(fnv1a32(input).toString(16), 12)}`;
  }
};

const sha256Sync = (data: Uint8Array): Uint8Array => {
  // crypto.hash is available in Node 21.7+. Use the legacy createHash path
  // if it isn't — synchronous hashing is fine since input is bounded small.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const crypto = require('node:crypto');
  if (typeof crypto.hash === 'function') {
    return new Uint8Array(crypto.hash('sha256', data));
  }
  const sum = crypto.createHash('sha256').update(Buffer.from(data)).digest();
  return new Uint8Array(sum.buffer, sum.byteOffset, sum.byteLength);
};

const bytesToHex = (buf: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    out += buf[i].toString(16).padStart(2, '0');
  }
  return out;
};

const padZero = (s: string, n: number): string => s.padStart(n, '0');

const fnv1a32 = (str: string): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return hash >>> 0;
};

// Re-export for convenience from vectorSearchService
export default {
  saveEmbedding,
  upsertMany,
  searchSimilar,
  deleteStaleToolEmbeddings,
  deleteByServerName,
  countByServerNameAndModel,
  getToolIdentityByServerNameAndModel,
  findEmbeddingStatus,
  ensureCollectionDimensions,
  createVectorIndex,
};
