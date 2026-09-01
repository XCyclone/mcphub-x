import { DataSource, DataSourceOptions } from 'typeorm';
import { AigcInvokeMcp } from './entities/AigcInvokeMcp.js';
import { getSmartRoutingConfig } from '../utils/smartRouting.js';
import { logger } from '../utils/logger.js';

/**
 * Separate DataSource for the AIGC application database.
 *
 * The `aigc` database stores the `aigc_invoke_mcp` table which controls
 * application-level access to MCP tools. It is independent from the mcphub
 * catalog database so that AIGC-side data lifecycle (creation, TTL, rotation)
 * does not interfere with hub operations.
 *
 * Connection details are derived from the primary DB_URL with the database
 * name replaced by `aigc` (override via AIGC_DB_URL / AIGC_DB_NAME).
 */

let aigcDataSource: DataSource | null = null;
let aigcInitPromise: Promise<DataSource> | null = null;

const AIGC_DB_NAME = process.env.AIGC_DB_NAME || 'aigc';

/** Replace the database segment of a MySQL connection URL. */
const replaceDatabaseInUrl = (url: string, newDb: string): string => {
  // mysql://user:pass@host:port/dbname?params
  const idx = url.indexOf('://');
  if (idx === -1) return url;
  const scheme = url.substring(0, idx + 3);
  const rest = url.substring(idx + 3);
  const pathStart = rest.indexOf('/');
  if (pathStart === -1) return `${scheme}${rest}/${newDb}`;
  const hostPort = rest.substring(0, pathStart);
  const queryStart = rest.indexOf('?', pathStart + 1);
  const query = queryStart !== -1 ? rest.substring(queryStart) : '';
  return `${scheme}${hostPort}/${newDb}${query}`;
};

const getAigcDbUrl = async (): Promise<string> => {
  if (process.env.AIGC_DB_URL) return process.env.AIGC_DB_URL;
  const primaryUrl = (await getSmartRoutingConfig()).dbUrl || process.env.DB_URL || '';
  if (!primaryUrl) throw new Error('Cannot derive AIGC DB URL: DB_URL is not set');
  return replaceDatabaseInUrl(primaryUrl, AIGC_DB_NAME);
};

const ensureAigcDatabaseExists = async (url: string): Promise<void> => {
  try {
    const match =
      /^mysql(?:2)?(?:x)?:\/\/([^:]+):([^@]+)@([^:/?#]+)(?::(\d+))?\/([^?#]+)/.exec(url) ||
      /^([^:]+):([^@]+)@([^:/?#]+)(?::(\d+))?\/([^?#]+)/.exec(url);
    if (!match) return;
    const [, user, password, host, port, database] = match;
    const mysql = await import('mysql2/promise');
    const conn = await mysql.createConnection({
      host,
      port: port ? parseInt(port, 10) : 3306,
      user,
      password,
    });
    const escaped = await conn.escapeId(database);
    await conn.execute(`CREATE DATABASE IF NOT EXISTS ${escaped} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await conn.end();
    logger.log(`Ensured AIGC database exists: ${database}`);
  } catch (err: any) {
    logger.warn('Failed to pre-create AIGC database:', err.message);
  }
};

const buildAigcConfig = async (): Promise<DataSourceOptions> => {
  const url = await getAigcDbUrl();
  await ensureAigcDatabaseExists(url);
  return {
    type: 'mysql',
    url,
    charset: 'utf8mb4_unicode_ci',
    synchronize: true,
    entities: [AigcInvokeMcp],
    subscribers: [],
    connectorPackage: 'mysql2',
    extra: {
      connectionLimit: 5,
      idleTimeout: 30000,
      connectTimeout: 60000,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
    },
  };
};

export const initAigcDataSource = async (): Promise<DataSource> => {
  if (aigcDataSource?.isInitialized) return aigcDataSource;
  if (aigcInitPromise) return aigcInitPromise;

  aigcInitPromise = (async () => {
    const config = await buildAigcConfig();
    aigcDataSource = new DataSource(config);
    await aigcDataSource.initialize();
    logger.log('AIGC DataSource initialized successfully');
    return aigcDataSource;
  })();

  return aigcInitPromise;
};

export const getAigcDataSource = (): DataSource => {
  if (!aigcDataSource || !aigcDataSource.isInitialized) {
    throw new Error('AIGC database not initialized. Call initAigcDataSource() first.');
  }
  return aigcDataSource;
};

export const closeAigcDataSource = async (): Promise<void> => {
  if (aigcDataSource?.isInitialized) {
    await aigcDataSource.destroy();
    aigcDataSource = null;
    aigcInitPromise = null;
  }
};
