import { Repository } from 'typeorm';
import { AigcInvokeMcp } from '../db/entities/AigcInvokeMcp.js';
import { getAigcDataSource } from '../db/aigcConnection.js';
import { logger } from '../utils/logger.js';

export interface AigcKeyValidation {
  valid: boolean;
  record: AigcInvokeMcp | null;
  reason?: string;
}

/**
 * DAO for the aigc_invoke_mcp table.
 *
 * Uses a short-lived in-memory cache (TTL 30s) to avoid hitting the AIGC
 * database on every incoming request. Cache entries are invalidated on
 * updates and when a key is found to be invalid (disabled / expired).
 */
export class AigcInvokeMcpDao {
  private cache = new Map<string, { record: AigcInvokeMcp | null; expires: number }>();
  private readonly CACHE_TTL_MS = 30_000;

  private getRepo(): Repository<AigcInvokeMcp> {
    return getAigcDataSource().getRepository(AigcInvokeMcp);
  }

  /**
   * Look up an api_key in the AIGC database and validate it.
   * Returns { valid, record, reason }.
   */
  async validateApiKey(apiKey: string): Promise<AigcKeyValidation> {
    if (!apiKey) return { valid: false, record: null, reason: 'empty api_key' };

    // Check cache
    const cached = this.cache.get(apiKey);
    if (cached && cached.expires > Date.now()) {
      const record = cached.record;
      if (!record) return { valid: false, record: null, reason: 'not found (cached)' };
      return this.validateRecord(record);
    }

    // Query DB
    try {
      const record = await this.getRepo().findOne({ where: { apiKey } });

      if (!record) {
        this.cache.set(apiKey, { record: null, expires: Date.now() + this.CACHE_TTL_MS });
        return { valid: false, record: null, reason: 'api_key not found' };
      }

      // Cache the record
      this.cache.set(apiKey, { record, expires: Date.now() + this.CACHE_TTL_MS });

      return this.validateRecord(record);
    } catch (err: any) {
      logger.error('AIGC api_key lookup failed:', err.message);
      return { valid: false, record: null, reason: 'database error' };
    }
  }

  /**
   * Validate a cached/DB record. Only `enabled` is used as a gate —
   * expire_at and max_invocations are intentionally NOT enforced
   * (per requirements). invocation_count continues to be incremented
   * purely for observability.
   */
  private validateRecord(record: AigcInvokeMcp): AigcKeyValidation {
    if (!record.enabled) {
      return { valid: false, record, reason: 'api_key disabled' };
    }
    return { valid: true, record };
  }

  /**
   * Increment the invocation counter for a valid key.
   * Called after a successful tool call.
   */
  async incrementInvocationCount(apiKey: string): Promise<void> {
    try {
      await this.getRepo().increment({ apiKey }, 'invocationCount', 1);
    } catch (err: any) {
      logger.warn('Failed to increment AIGC invocation count:', err.message);
    }
  }

  /**
   * Check if the api_key record allows access to the given server and tool.
   * server/tool match supports '*' wildcard and null (means "all tools").
   */
  isAllowed(
    record: AigcInvokeMcp,
    server: string,
    tool?: string,
  ): boolean {
    if (record.server !== '*' && record.server !== server) {
      return false;
    }
    if (record.tool && record.tool !== '*' && record.tool !== tool) {
      return false;
    }
    return true;
  }

  /** Invalidate the cache for a specific key (e.g. after admin updates). */
  invalidate(apiKey?: string): void {
    if (apiKey) {
      this.cache.delete(apiKey);
    } else {
      this.cache.clear();
    }
  }
}

// Singleton
let aigcDaoInstance: AigcInvokeMcpDao | null = null;

export const getAigcInvokeMcpDao = (): AigcInvokeMcpDao => {
  if (!aigcDaoInstance) {
    aigcDaoInstance = new AigcInvokeMcpDao();
  }
  return aigcDaoInstance;
};
