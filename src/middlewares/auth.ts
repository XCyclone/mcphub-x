import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import defaultConfig from '../config/index.js';
import { JWT_SECRET } from '../config/jwt.js';
import { getToken } from '../models/OAuth.js';
import { isOAuthServerEnabled } from '../services/oauthServerService.js';
import { getBearerKeyDao, getSystemConfigDao } from '../dao/index.js';
import { BearerKey, SystemConfig } from '../types/index.js';
import { getBetterAuthRuntimeConfig } from '../services/betterAuthConfig.js';
import { safeCompare } from '../utils/safeCompare.js';
import { getBearerTokenFromHeaders } from '../utils/bearerAuth.js';
import { logger } from '../utils/logger.js';
import { getAigcInvokeMcpDao } from '../dao/AigcInvokeMcpDao.js';

const isTestEnv =
  process.env.NODE_ENV === 'test' ||
  process.env.JEST_WORKER_ID !== undefined ||
  process.env.VITEST_WORKER_ID !== undefined;

const resolveBetterAuthUserSafe = async (req: Request) => {
  if (isTestEnv) {
    return null;
  }

  const module = await import('../services/betterAuthSession.js');
  return module.resolveBetterAuthUser(req);
};

const validateBearerAuth = async (
  req: Request,
  systemConfig?: SystemConfig | null,
): Promise<BearerKey | null> => {
  const enableBearerAuth = systemConfig?.routing?.enableBearerAuth ?? true;
  if (!enableBearerAuth) {
    return null;
  }

  const token = getBearerTokenFromHeaders(req.headers, systemConfig);
  if (!token) {
    return null;
  }

  // Check existing static bearer keys first
  const bearerKeyDao = getBearerKeyDao();
  const enabledKeys = await bearerKeyDao.findEnabled();

  if (enabledKeys.length > 0) {
    const matchingKey: BearerKey | undefined = enabledKeys.find((key) =>
      safeCompare(key.token, token),
    );
    if (matchingKey) {
      // Dashboard/API bearer authentication grants access to non-MCP management routes.
      // Scoped keys are enforced on MCP routes in sseService.ts and must not bypass
      // dashboard API authorization.
      if (matchingKey.kind === 'user' || matchingKey.accessType !== 'all') {
        logger.warn(
          `Bearer auth denied for dashboard API: key id=${matchingKey.id}, name=${matchingKey.name} is not a system-level all-access key`,
        );
        return null;
      }

      logger.log(
        `Bearer auth succeeded with key id=${matchingKey.id}, name=${matchingKey.name}, accessType=${matchingKey.accessType}`,
      );
      return matchingKey;
    }
  }

  // Fallback: check AIGC application-level api_key table
  try {
    const aigcDao = getAigcInvokeMcpDao();
    const validation = await aigcDao.validateApiKey(token);
    if (validation.valid && validation.record) {
      logger.log(
        `AIGC api_key authenticated: id=${validation.record.id}, server=${validation.record.server}, tool=${validation.record.tool || '*'}`,
      );
      // Return a synthetic system-level BearerKey so the existing auth flow works.
      // The _aigcRecord property is used by toolController to enforce server/tool scope.
      const synthKey: BearerKey = {
        id: `aigc-${validation.record.id}`,
        name: `aigc-${validation.record.apiKey.substring(0, 8)}`,
        token: validation.record.apiKey,
        enabled: true,
        kind: 'system',
        accessType: 'all',
        allowedGroups: [],
        allowedServers: [validation.record.server],
      };
      (synthKey as any)._aigcRecord = validation.record;
      return synthKey;
    }
  } catch (err: any) {
    // AIGC database may not be initialized; log and continue
    logger.debug('AIGC api_key check skipped:', err.message);
  }

  logger.warn('Bearer auth failed: token did not match any configured bearer key or AIGC record');
  return null;
};

const readonlyAllowPaths = ['/tools/'];

const checkReadonly = (req: Request): boolean => {
  if (!defaultConfig.readonly) {
    return true;
  }

  for (const path of readonlyAllowPaths) {
    if (req.path.startsWith(defaultConfig.basePath + path)) {
      return true;
    }
  }

  return req.method === 'GET';
};

const createSkipAuthUser = () => ({
  username: 'guest',
  isAdmin: true,
});

const isDashboardApiRequest = (req: Request): boolean => {
  const basePath = defaultConfig.basePath || '';
  const apiPrefix = `${basePath}/api`;

  return (
    req.baseUrl === apiPrefix ||
    req.originalUrl === apiPrefix ||
    req.originalUrl.startsWith(`${apiPrefix}/`)
  );
};

// Middleware to authenticate JWT token
export const auth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const t = (req as any).t;
  if (!checkReadonly(req)) {
    res.status(403).json({ success: false, message: t('api.errors.readonly') });
    return;
  }

  // Check if authentication is disabled globally
  const systemConfig = await getSystemConfigDao().get();
  const routingConfig = systemConfig?.routing || {
    enableGlobalRoute: true,
    enableGroupNameRoute: true,
    skipAuth: false,
  };

  // Check if bearer auth via configured keys can validate this request
  let matchingBearerKey: BearerKey | null = null;
  try {
    matchingBearerKey = await validateBearerAuth(req, systemConfig);
  } catch (error) {
    next(error as Error);
    return;
  }

  if (matchingBearerKey) {
    (req as any).user = {
      username: matchingBearerKey.owner || 'system',
      isAdmin: true,
    };
    (req as any).bearerKey = matchingBearerKey;
    next();
    return;
  }

  // Check for OAuth access token in the configured bearer auth header
  const accessToken = getBearerTokenFromHeaders(req.headers, systemConfig);
  if (accessToken && isOAuthServerEnabled()) {
    const oauthToken = await getToken(accessToken);

    if (oauthToken && oauthToken.accessToken === accessToken) {
      // Valid OAuth token - look up user to get admin status
      const { findUserByUsername } = await import('../models/User.js');
      const user = await findUserByUsername(oauthToken.username);

      // Set user context with proper admin status
      (req as any).user = {
        username: oauthToken.username,
        isAdmin: user?.isAdmin || false,
      };
      (req as any).oauthToken = oauthToken;
      next();
      return;
    }
  }

  const betterAuthConfig = await getBetterAuthRuntimeConfig(systemConfig);
  if (betterAuthConfig.enabled) {
    const betterAuthUser = await resolveBetterAuthUserSafe(req);
    if (betterAuthUser) {
      (req as any).user = {
        username: betterAuthUser.username,
        isAdmin: betterAuthUser.isAdmin || false,
      };
      next();
      return;
    }
  }

  // Get token from header or query parameter
  const headerToken = req.header('x-auth-token');
  const queryToken = req.query.token as string;
  const token = headerToken || queryToken;

  if (!token && routingConfig.skipAuth && isDashboardApiRequest(req)) {
    (req as any).user = createSkipAuthUser();
    next();
    return;
  }

  // Check if no token
  if (!token) {
    res.status(401).json({ success: false, message: 'No token, authorization denied' });
    return;
  }

  // Verify JWT token
  try {
    const decoded = jwt.verify(token, JWT_SECRET);

    // Add user from payload to request
    (req as any).user = (decoded as any).user;
    next();
  } catch (error) {
    res.status(401).json({ success: false, message: 'Token is not valid' });
  }
};
