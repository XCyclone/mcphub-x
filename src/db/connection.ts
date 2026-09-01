import 'reflect-metadata'; // Ensure reflect-metadata is imported here too
import { DataSource, DataSourceOptions } from 'typeorm';
import entities from './entities/index.js';
import { getSmartRoutingConfig } from '../utils/smartRouting.js';
import { isRetryableDbError } from '../utils/dbRetry.js';
import { logger } from '../utils/logger.js';
import { v4 as uuidv4 } from 'uuid';

// Connection pool and retry configuration
const CONNECTION_CONFIG = {
  // Connection pool settings
  poolSize: parseInt(process.env.DB_POOL_SIZE || '10', 10),
  poolIdleTimeout: parseInt(process.env.DB_POOL_IDLE_TIMEOUT || '30000', 10), // 30 seconds
  connectionTimeout: parseInt(process.env.DB_CONNECTION_TIMEOUT || '60000', 10), // 60 seconds

  // Automatic reconnection settings
  maxConnectionRetries: parseInt(process.env.DB_MAX_CONNECTION_RETRIES || '5', 10),
  connectionRetryDelayMs: parseInt(process.env.DB_CONNECTION_RETRY_DELAY || '3000', 10),

  // Health check settings
  healthCheckIntervalMs: parseInt(process.env.DB_HEALTH_CHECK_INTERVAL || '30000', 10), // 30 seconds
  enableHealthCheck: process.env.DB_ENABLE_HEALTH_CHECK !== 'false',
};

// Health check state
let healthCheckInterval: NodeJS.Timeout | null = null;
let isHealthy = false;
let lastHealthCheckError: Error | null = null;
let reconnectionInProgress = false;
let reconnectionPromise: Promise<DataSource> | null = null;

// Detect database driver from DB_URL. Defaults to 'mysql' when scheme matches
// mysql:/ mysql2:/ mariadb:; otherwise falls back to the user-supplied url.
function detectDbType(url: string): 'mysql' | 'postgres' {
  if (!url) return 'mysql';
  const scheme = url.split('://')[0] || '';
  if (scheme.includes('postgres')) return 'postgres';
  return 'mysql';
}

/**
 * Pre-processing helper: ensure the target MySQL database exists.
 * PolarDB / MySQL does not auto-create a database like some Postgres providers do,
 * so we connect without specifying the catalog and issue CREATE DATABASE IF NOT
 * EXISTS before TypeORM attempts to initialize against a database that does not
 * exist yet.
 */
const ensureMysqlDatabaseExists = async (url: string): Promise<void> => {
  try {
    // mysql://user:pass@host:port/dbname
    const match =
      /^mysql(?:2)?(?:x)?:\/\/([^:]+):([^@]+)@([^:/?#]+)(?::(\d+))?\/([^?#]+)/.exec(url) ||
      /^([^:]+):([^@]+)@([^:/?#]+)(?::(\d+))?\/([^?#]+)/.exec(url);
    if (!match) {
      logger.warn('Could not parse DB_URL for pre-flight database creation; continuing.');
      return;
    }
    const [, user, password, host, port, database] = match;
    // Import lazily so `mysql2` is only required when the driver is actually MySQL.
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
    logger.log(`Ensured MySQL database exists: ${database}`);
  } catch (err: any) {
    logger.warn('Failed to pre-create MySQL database (will let TypeORM try next):', err.message);
  }
};

// Get database URL from smart routing config or fallback to environment variable
const getDatabaseUrl = async (): Promise<string> => {
  return (await getSmartRoutingConfig()).dbUrl;
};

/**
 * Resolve a TypeORM-compatible DataSourceOptions that targets either MySQL
 * (default when Qdrant is configured / PolarDB) or the legacy Postgres path.
 * UUIDs are generated in-application — this keeps behavior consistent across
 * Postgres, MySQL, and environments where `uuid-ossp`/server-side generation
 * is unavailable.
 */
const getDefaultConfig = async (): Promise<DataSourceOptions> => {
  const url = await getDatabaseUrl();
  const dbType = detectDbType(url);

  if (dbType === 'postgres') {
    return {
      type: 'postgres',
      url,
      synchronize: true,
      entities: entities,
      subscribers: [],
      extra: {
        max: CONNECTION_CONFIG.poolSize,
        idleTimeoutMillis: CONNECTION_CONFIG.poolIdleTimeout,
        connectionTimeoutMillis: CONNECTION_CONFIG.connectionTimeout,
        keepAlive: true,
        keepAliveInitialDelayMillis: 10000,
      },
    };
  }

  // MySQL (PolarDB-MySQL compatible). Pre-create the schema before we ask
  // TypeORM to connect with `database` in the URL — otherwise the first
  // connection throws "Unknown database" on fresh installs.
  await ensureMysqlDatabaseExists(url);

  return {
    type: 'mysql',
    url,
    charset: 'utf8mb4_unicode_ci',
    synchronize: true,
    entities: entities,
    subscribers: [],
    supportBigNumbers: true,
    bigNumberStrings: false,
    dateStrings: false,
    connectorPackage: 'mysql2',
    // MySQL-compatible connection pool options
    extra: {
      connectionLimit: CONNECTION_CONFIG.poolSize,
      idleTimeout: CONNECTION_CONFIG.poolIdleTimeout,
      connectTimeout: CONNECTION_CONFIG.connectionTimeout,
      keepAliveInitialDelay: 10000,
      enableKeepAlive: true,
    },
  };
};

// AppDataSource is the TypeORM data source (initialized with empty config, will be updated)
let appDataSource: DataSource | null = null;

// Global promise to track initialization status
let initializationPromise: Promise<DataSource> | null = null;

// Function to create a new DataSource with updated configuration
export const updateDataSourceConfig = async (): Promise<DataSource> => {
  const newConfig = await getDefaultConfig();

  if (appDataSource) {
    const currentUrl = (appDataSource.options as any).url;
    const newUrl = (newConfig as any).url;
    if (currentUrl !== newUrl) {
      logger.log('Database URL configuration changed, updating DataSource...');
      appDataSource = new DataSource(newConfig);
      initializationPromise = null;
    }
  } else {
    appDataSource = new DataSource(newConfig);
  }

  return appDataSource;
};

// Get the current AppDataSource instance
export const getAppDataSource = (): DataSource => {
  if (!appDataSource) {
    throw new Error('Database not initialized. Call initializeDatabase() first.');
  }
  return appDataSource;
};

// Reconnect the database using the current DataSource configuration
export const reconnectDatabase = async (): Promise<DataSource> => {
  try {
    return await attemptReconnection();
  } catch (error) {
    logger.error('Error during database reconnection:', error);
    throw error;
  }
};

// Initialize database connection with concurrency control
export const initializeDatabase = async (): Promise<DataSource> => {
  if (initializationPromise) {
    logger.log('Database initialization already in progress, waiting for completion...');
    return initializationPromise;
  }

  if (appDataSource && appDataSource.isInitialized) {
    logger.log('Database already initialized, returning existing instance');
    return Promise.resolve(appDataSource);
  }

  initializationPromise = performDatabaseInitialization();

  try {
    const result = await initializationPromise;
    logger.log('Database initialization completed successfully');
    isHealthy = true;
    startHealthCheck();
    return result;
  } catch (error) {
    initializationPromise = null;
    logger.error('Database initialization failed:', error);
    throw error;
  }
};

/**
 * Before running synchronize on MySQL, make sure the `uuid`-based primary keys
 * have a valid client-side default. TypeORM's PrimaryColumn without a default
 * will not auto-populate, so we install a lightweight BeforeInsert hook.
 *
 * This uses the registered subscribers list, so it's a single place to add it.
 */
const attachUuidHooks = (ds: DataSource): void => {
  for (const entityMeta of ds.entityMetadatas) {
    const primaryUuidColumns = entityMeta.primaryColumns.filter(
      (col) => col.propertyName === 'id' && col.type === 'varchar',
    );
    if (primaryUuidColumns.length === 0) continue;
    ds.subscribers.push({
      listenTo() {
        return entityMeta.target;
      },
      beforeInsert(event: any) {
        for (const col of primaryUuidColumns) {
          if (!event.entity || event.entity[col.propertyName]) continue;
          event.entity[col.propertyName] = uuidv4();
        }
      },
    } as any);
  }
};

// Internal function to perform the actual database initialization
const performDatabaseInitialization = async (): Promise<DataSource> => {
  try {
    appDataSource = await updateDataSourceConfig();

    if (!appDataSource.isInitialized) {
      logger.log('Initializing database connection...');
      await appDataSource.initialize();

      // Install UUID defaults for the MySQL driver
      if (appDataSource.driver.options.type === 'mysql' ||
          appDataSource.driver.options.type === 'mariadb') {
        attachUuidHooks(appDataSource);
      }

      if (appDataSource.driver.options.type === 'postgres') {
        try {
          await appDataSource.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";');
          logger.log('UUID extension created or already exists.');
        } catch (err: any) {
          logger.warn('Failed to create uuid-ossp extension:', err.message);
        }
      }

      logger.log('Database connection established successfully.');
    }
    return appDataSource;
  } catch (error) {
    logger.error('Error during database initialization:', error);
    throw error;
  }
};

// Get database connection status
export const isDatabaseConnected = (): boolean => {
  return appDataSource ? appDataSource.isInitialized : false;
};

// Get database health status
export const getDatabaseHealth = (): {
  connected: boolean;
  healthy: boolean;
  lastError: string | null;
  reconnecting: boolean;
} => {
  return {
    connected: isDatabaseConnected(),
    healthy: isHealthy,
    lastError: lastHealthCheckError?.message || null,
    reconnecting: reconnectionInProgress,
  };
};

// Perform a health check on the database connection
export const checkDatabaseHealth = async (): Promise<boolean> => {
  if (!appDataSource) {
    isHealthy = false;
    lastHealthCheckError = new Error('Database not initialized');
    return false;
  }

  if (!appDataSource.isInitialized) {
    isHealthy = false;
    lastHealthCheckError = new Error('Database not initialized');
    logger.log('[DB Health] DataSource is disconnected, attempting reconnection...');
    try {
      await attemptReconnection();
      return true;
    } catch (error) {
      lastHealthCheckError = error instanceof Error ? error : new Error(String(error));
      logger.error('[DB Health] Reconnection attempt failed:', lastHealthCheckError.message);
      return false;
    }
  }

  try {
    const checkSql =
      appDataSource.driver.options.type === 'postgres' ? 'SELECT 1' : 'SELECT 1 as x';
    await appDataSource.query(checkSql);
    isHealthy = true;
    lastHealthCheckError = null;
    return true;
  } catch (error) {
    isHealthy = false;
    lastHealthCheckError = error instanceof Error ? error : new Error(String(error));
    logger.warn('[DB Health] Health check failed:', lastHealthCheckError.message);

    if (isRetryableDbError(error)) {
      logger.log('[DB Health] Detected connection issue, attempting reconnection...');
      try {
        await attemptReconnection();
        return true;
      } catch (reconnectError) {
        lastHealthCheckError =
          reconnectError instanceof Error ? reconnectError : new Error(String(reconnectError));
        logger.error('[DB Health] Reconnection attempt failed:', lastHealthCheckError.message);
      }
    }

    return false;
  }
};

// Start the health check interval
export const startHealthCheck = (): void => {
  if (!CONNECTION_CONFIG.enableHealthCheck || healthCheckInterval) {
    return;
  }

  logger.log(
    `[DB Health] Starting health check (interval: ${CONNECTION_CONFIG.healthCheckIntervalMs}ms)`,
  );

  healthCheckInterval = setInterval(async () => {
    await checkDatabaseHealth();
  }, CONNECTION_CONFIG.healthCheckIntervalMs);

  healthCheckInterval.unref();
};

// Stop the health check interval
export const stopHealthCheck = (): void => {
  if (healthCheckInterval) {
    clearInterval(healthCheckInterval);
    healthCheckInterval = null;
    logger.log('[DB Health] Health check stopped');
  }
};

// Attempt to reconnect to the database with retries
const attemptReconnection = (): Promise<DataSource> => {
  if (reconnectionPromise) {
    logger.log('[DB Reconnect] Reconnection already in progress, waiting...');
    return reconnectionPromise;
  }

  const promise = (async () => {
    reconnectionInProgress = true;
    logger.log('[DB Reconnect] Starting reconnection attempt...');

    try {
      if (!appDataSource) {
        return await initializeDatabase();
      }

      const dataSource = appDataSource;

      if (dataSource.isInitialized) {
        try {
          logger.log('[DB Reconnect] Closing existing connection...');
          await dataSource.destroy();
        } catch (closeError: any) {
          logger.warn('[DB Reconnect] Error closing connection:', closeError.message);
          Object.assign(dataSource, { isInitialized: false });
        }
      }

      let lastError: Error | null = null;
      for (let attempt = 1; attempt <= CONNECTION_CONFIG.maxConnectionRetries; attempt++) {
        try {
          logger.log(
            `[DB Reconnect] Connection attempt ${attempt}/${CONNECTION_CONFIG.maxConnectionRetries}...`,
          );

          await dataSource.initialize();
          if (
            dataSource.driver.options.type === 'mysql' ||
            dataSource.driver.options.type === 'mariadb'
          ) {
            attachUuidHooks(dataSource);
          }
          appDataSource = dataSource;

          logger.log('[DB Reconnect] Successfully reconnected to database');
          isHealthy = true;
          lastHealthCheckError = null;
          return dataSource;
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          logger.warn(`[DB Reconnect] Attempt ${attempt} failed: ${lastError.message}`);

          if (dataSource.isInitialized) {
            try {
              await dataSource.destroy();
            } catch (destroyError: any) {
              logger.warn(
                '[DB Reconnect] Error cleaning up partially initialized connection:',
                destroyError.message,
              );
              Object.assign(dataSource, { isInitialized: false });
            }
          }

          if (attempt < CONNECTION_CONFIG.maxConnectionRetries) {
            const delay = CONNECTION_CONFIG.connectionRetryDelayMs * Math.pow(2, attempt - 1);
            logger.log(`[DB Reconnect] Waiting ${delay}ms before next attempt...`);
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
      }

      logger.error(
        `[DB Reconnect] Failed to reconnect after ${CONNECTION_CONFIG.maxConnectionRetries} attempts`,
      );
      lastHealthCheckError = lastError;
      throw lastError || new Error('Database reconnection failed');
    } finally {
      reconnectionInProgress = false;
      reconnectionPromise = null;
      initializationPromise = null;
    }
  })();

  reconnectionPromise = promise;
  initializationPromise = promise;

  return promise;
};

// Close database connection
export const closeDatabase = async (): Promise<void> => {
  stopHealthCheck();

  if (appDataSource && appDataSource.isInitialized) {
    await appDataSource.destroy();
    logger.log('Database connection closed.');
  }
  isHealthy = false;
};

// Export AppDataSource for backward compatibility
export const AppDataSource = appDataSource;

export default getAppDataSource;
