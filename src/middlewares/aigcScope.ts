import type { Request, Response } from 'express';
import { getAigcInvokeMcpDao } from '../dao/AigcInvokeMcpDao.js';
import { logger } from '../utils/logger.js';

/**
 * Shared helper used by tool controllers to enforce AIGC application-level
 * server/tool scope.  Returns true if the request passed scope checks
 * (including "no AIGC context = allowed").  If scope is violated, the
 * helper writes a 403 response to `res` and returns false (caller should
 * short-circuit).
 *
 * AIGC context lives on `req.bearerKey._aigcRecord` which is set by the
 * AIGC fallback in `auth.ts` / `sseService.ts`.
 */
export const enforceAigcScope = (
  req: Request,
  res: Response,
  server: string,
  toolName: string,
): boolean => {
  const aigcRecord = (req as any).bearerKey?._aigcRecord;
  if (!aigcRecord) return true;

  const aigcDao = getAigcInvokeMcpDao();
  if (aigcDao.isAllowed(aigcRecord, server, toolName)) return true;

  const masked = (aigcRecord.apiKey || '').substring(0, 8);
  logger.warn(
    `AIGC scope denied: api_key=${masked}..., required server=${server}, tool=${toolName}, allowed server=${aigcRecord.server}, tool=${aigcRecord.tool || '*'}`,
  );
  res.status(403).json({
    success: false,
    message: `AIGC api_key not authorized for server '${server}' tool '${toolName}'`,
  });
  return false;
};

/**
 * Bump AIGC invocation counter for a request that used an AIGC api_key.
 * Safe to call when there's no AIGC context (noop).
 */
export const incrementAigcCount = (req: Request): void => {
  const apiKey = (req as any).bearerKey?._aigcRecord?.apiKey;
  if (!apiKey) return;
  getAigcInvokeMcpDao()
    .incrementInvocationCount(apiKey)
    .catch((err: any) => logger.warn('Failed to increment AIGC count:', err.message));
};
