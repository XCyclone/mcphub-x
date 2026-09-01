import { betterAuth, BetterAuthOptions } from 'better-auth';
import { genericOAuth } from 'better-auth/plugins';
import { PostgresDialect } from 'kysely';
import { MysqlDialect } from 'kysely';
import {
  createPool as createMySqlPool,
  type Pool as MySqlPool,
} from 'mysql2/promise';
import { Pool as PgPool } from 'pg';
import defaultConfig, { loadSettings } from './config/index.js';
import {
  resolveBetterAuthBaseUrl,
  resolveBetterAuthRuntimeConfig,
} from './services/betterAuthConfig.js';
import { getCachedSystemConfig, isDatabaseModeEnabled } from './utils/systemConfigCache.js';
import { logger } from './utils/logger.js';

const resolveSystemConfig = () => {
  const cachedSystemConfig = getCachedSystemConfig();
  if (cachedSystemConfig) {
    return cachedSystemConfig;
  }

  if (!isDatabaseModeEnabled()) {
    return loadSettings().systemConfig ?? null;
  }

  return null;
};

const systemConfig = resolveSystemConfig();
const runtimeConfig = resolveBetterAuthRuntimeConfig(systemConfig);
const socialProviders: Record<string, { clientId: string; clientSecret: string }> = {};
const plugins: any[] = [];
if (
  runtimeConfig.providers.google.enabled &&
  process.env.GOOGLE_CLIENT_ID &&
  process.env.GOOGLE_CLIENT_SECRET
) {
  socialProviders.google = {
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  };
}
if (
  runtimeConfig.providers.github.enabled &&
  process.env.GITHUB_CLIENT_ID &&
  process.env.GITHUB_CLIENT_SECRET
) {
  socialProviders.github = {
    clientId: process.env.GITHUB_CLIENT_ID,
    clientSecret: process.env.GITHUB_CLIENT_SECRET,
  };
}
if (
  runtimeConfig.providers.oidc.enabled &&
  runtimeConfig.providers.oidc.discoveryUrl &&
  process.env.OIDC_CLIENT_ID &&
  process.env.OIDC_CLIENT_SECRET
) {
  plugins.push(
    genericOAuth({
      config: [
        {
          providerId: runtimeConfig.providers.oidc.providerId,
          discoveryUrl: runtimeConfig.providers.oidc.discoveryUrl,
          clientId: process.env.OIDC_CLIENT_ID,
          clientSecret: process.env.OIDC_CLIENT_SECRET,
          scopes: runtimeConfig.providers.oidc.scopes,
          pkce: runtimeConfig.providers.oidc.pkce,
          prompt: runtimeConfig.providers.oidc.prompt,
        },
      ],
    }),
  );
}

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
};

const resolveBaseURL = (baseUrl: string, basePath: string): string => {
  const normalizedPath = basePath.startsWith('/') ? basePath : `/${basePath}`;
  try {
    const url = new URL(baseUrl);
    if (url.pathname === '/' || url.pathname === '') {
      url.pathname = normalizedPath;
      return url.toString();
    }
    if (url.pathname.endsWith(normalizedPath)) {
      return url.toString();
    }
    url.pathname = `${trimTrailingSlashes(url.pathname)}${normalizedPath}`;
    return url.toString();
  } catch {
    const trimmedBase = trimTrailingSlashes(baseUrl);
    return `${trimmedBase}${normalizedPath}`;
  }
};

const betterAuthBaseUrl = resolveBetterAuthBaseUrl(systemConfig);
const baseURL = resolveBaseURL(
  betterAuthBaseUrl || `http://localhost:${defaultConfig.port}${defaultConfig.basePath}`,
  runtimeConfig.basePath,
);

type DbKind = 'mysql' | 'postgres';
const detectDbKind = (url: string): DbKind => {
  const scheme = (url.split('://')[0] || '').toLowerCase();
  if (scheme.includes('postgres')) return 'postgres';
  return 'mysql';
};

const databaseUrl = process.env.DB_URL;
if (!databaseUrl) {
  throw new Error('DB_URL is required for Better Auth storage (MySQL or PostgreSQL).');
}
const dbKind = detectDbKind(databaseUrl);

interface DbAdapter {
  kind: DbKind;
  dialect: any;
  listExistingTables(schema: string, tableNames: string[]): Promise<Set<string>>;
  resolveCurrentSchema(): Promise<string>;
  shutdown(): Promise<void>;
}

const buildPostgresAdapter = (url: string): DbAdapter => {
  const pool = new PgPool({ connectionString: url });
  return {
    kind: 'postgres',
    dialect: new PostgresDialect({ pool }),
    async resolveCurrentSchema(): Promise<string> {
      try {
        const result = await pool.query<{ schema: string }>('select current_schema() as schema');
        return result.rows[0]?.schema || 'public';
      } catch {
        return 'public';
      }
    },
    async listExistingTables(schema: string, tableNames: string[]): Promise<Set<string>> {
      if (!tableNames.length) return new Set();
      const result = await pool.query<{ table_name: string }>(
        'select table_name from information_schema.tables where table_schema = $1 and table_name = any($2)',
        [schema, tableNames],
      );
      return new Set(result.rows.map((row) => row.table_name));
    },
    async shutdown() {
      await pool.end();
    },
  };
};

const parseMysqlUrl = (
  url: string,
): { host: string; port: number; user: string; password: string; database: string } => {
  const match =
    /^mysql(?:2)?(?:x)?:\/\/([^:]+):([^@]+)@([^:/?#]+)(?::(\d+))?\/([^?#]+)/.exec(url) ||
    /^([^:]+):([^@]+)@([^:/?#]+)(?::(\d+))?\/([^?#]+)/.exec(url);
  if (!match) {
    throw new Error(`Could not parse MySQL DB_URL for Better Auth: ${url}`);
  }
  const [, user, password, host, port, database] = match;
  return {
    host,
    port: port ? parseInt(port, 10) : 3306,
    user,
    password,
    database,
  };
};

const buildMysqlAdapter = (url: string): DbAdapter => {
  const parsed = parseMysqlUrl(url);
  const pool: MySqlPool = createMySqlPool({
    host: parsed.host,
    port: parsed.port,
    user: parsed.user,
    password: parsed.password,
    database: parsed.database,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
  });
  return {
    kind: 'mysql',
    dialect: new MysqlDialect({ pool: pool as any }),
    async resolveCurrentSchema(): Promise<string> {
      // MySQL doesn't use a "schema" namespace the way Postgres does — the
      // database itself acts as the namespace, and we've already selected it
      // via the pool connection config. We return the database name so the
      // table-existence predicate below still operates in a deterministic
      // namespace.
      try {
        const [rows]: any = await pool.query('select database() as `schema`');
        return rows?.[0]?.schema || parsed.database;
      } catch {
        return parsed.database;
      }
    },
    async listExistingTables(schema: string, tableNames: string[]): Promise<Set<string>> {
      if (!tableNames.length) return new Set();
      const placeholders = tableNames.map(() => '?').join(',');
      const sql =
        'select table_name from information_schema.tables where table_schema = ? and table_name in (' +
        placeholders +
        ')';
      const [rows]: any = await pool.query(sql, [schema, ...tableNames]);
      return new Set((rows || []).map((row: any) => row.table_name || row.TABLE_NAME));
    },
    async shutdown() {
      await pool.end();
    },
  };
};

const dbAdapter: DbAdapter =
  dbKind === 'postgres' ? buildPostgresAdapter(databaseUrl) : buildMysqlAdapter(databaseUrl);

logger.log(`[better-auth] Using ${dbKind.toUpperCase()} dialect for session storage.`);

const authOptions: BetterAuthOptions = {
  baseURL,
  database: dbAdapter.dialect,
  emailAndPassword: {
    enabled: false,
  },
  account: {
    accountLinking: {
      enabled: true,
      trustedProviders: [
        ...(runtimeConfig.providers.oidc.enabled && runtimeConfig.providers.oidc.trustEmail
          ? [runtimeConfig.providers.oidc.providerId]
          : []),
      ],
    },
  },
  plugins,
  socialProviders,
  trustedOrigins: runtimeConfig.trustedOrigins,
  logger: {
    disabled: false,
    disableColors: false,
    level: 'info',
    log: (level, message, ...args) => {
      logger.log('[better-auth]', { level, message }, ...args);
    },
  },
};

export const auth = betterAuth(authOptions);

const extractMigrationTableName = (entry: unknown): string | null => {
  if (typeof entry === 'string') {
    return entry;
  }
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const record = entry as Record<string, unknown>;
  const candidate = record.tableName ?? record.table ?? record.name;
  return typeof candidate === 'string' ? candidate : null;
};

const resolveCurrentSchema = (): Promise<string> => dbAdapter.resolveCurrentSchema();
const listExistingTables = (schema: string, tableNames: string[]): Promise<Set<string>> =>
  dbAdapter.listExistingTables(schema, tableNames);

const isRelationAlreadyExistsError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { message?: string; code?: unknown };
  const message = String(err.message ?? '');
  if (/relation\s+".*"\s+already\s+exists/i.test(message)) return true;
  // MySQL: ER_TABLE_EXISTS_ERROR
  if (String(err.code || '').toUpperCase() === 'ER_TABLE_EXISTS_ERROR') return true;
  if (/table\s+.*\s+already\s+exists/i.test(message)) return true;
  return false;
};

export const ensureBetterAuthSchema = async (): Promise<void> => {
  if (!runtimeConfig.enabled) {
    return;
  }

  const { getMigrations } = await import('better-auth/db/migration');
  const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(authOptions);

  if (!toBeCreated.length && !toBeAdded.length) {
    return;
  }

  if (toBeCreated.length) {
    const tableNames = toBeCreated
      .map((entry) => extractMigrationTableName(entry))
      .filter((tableName): tableName is string => Boolean(tableName));
    if (tableNames.length === toBeCreated.length) {
      const schema = await resolveCurrentSchema();
      const existingTables = await listExistingTables(schema, tableNames);
      const allTablesExist = tableNames.every((tableName) => existingTables.has(tableName));
      if (allTablesExist && !toBeAdded.length) {
        logger.warn(
          `[better-auth] Detected existing tables in schema "${schema}"; skipping migrations.`,
        );
        return;
      }
    }
  }

  try {
    await runMigrations();
  } catch (error) {
    if (isRelationAlreadyExistsError(error)) {
      logger.warn('[better-auth] Migration skipped due to existing relations.', error);
      return;
    }
    throw error;
  }
};

export { runtimeConfig as betterAuthRuntimeConfig };
