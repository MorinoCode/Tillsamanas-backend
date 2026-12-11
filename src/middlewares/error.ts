import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { captureServerError } from '../services/errorTracking';
import { routeLabel } from '../utils/routeLabel';

export function errorHandler(
  err: any,
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (err instanceof ZodError) {
    return res.status(400).json({
      success: false,
      message: 'Validation failed',
      // Project a stable DTO: Zod 4 issues also carry version-specific fields
      // (pattern, origin, format). Clients only need where and why.
      errors: err.issues.map((issue) => ({
        path: issue.path,
        message: issue.message
      }))
    });
  }

  const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 500;

  // 4xx are expected outcomes (locked chat, invalid cursor, declined invite);
  // only real faults deserve a stack trace. Internal driver messages must never
  // be echoed to the client.
  if (statusCode >= 500) {
    captureServerError(err, req, statusCode);
    // A driver error can carry query fragments or row values in `meta`; keep
    // the class and stack so the log is useful without copying payloads.
    console.error('[Error Middleware]:', {
      name: err instanceof Error ? err.name : 'NonError',
      stack: err instanceof Error ? err.stack : undefined
    });
  } else {
    // Keep visibility into 4xx storms without a full stack for expected paths.
    // Never `originalUrl`: reset/unsubscribe/verify links carry signed tokens
    // in the query string, and a failed 4xx must not write them to the log.
    console.warn(
      `[HTTP ${statusCode}] method=${req.method} route=${routeLabel(req)}: ${err.message}`
    );
  }

  return res.status(statusCode).json({
    success: false,
    message: statusCode >= 500 ? 'Internal server error' : err.message || 'Request failed'
  });
}
