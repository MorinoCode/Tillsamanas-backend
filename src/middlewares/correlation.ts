import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { INSTANCE_ID } from '../utils/instance';
import { routeLabel } from '../utils/routeLabel';

declare module 'express-serve-static-core' {
  interface Request {
    /** Correlation id echoed to the client and attached to logs/Sentry. */
    requestId?: string;
  }
}

/**
 * An inbound id is only accepted when it is harmless in a log line and long
 * enough to be unique. Anything else is replaced, so a client cannot inject
 * spaces/newlines into structured logs or claim a colliding id.
 */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;

export function resolveRequestId(supplied: string | undefined): string {
  return supplied && REQUEST_ID_PATTERN.test(supplied) ? supplied : randomUUID();
}

/**
 * Runs before routing and before the body parser so even a malformed JSON
 * request is correlated. The route label is read on `finish`, after Express has
 * matched a handler; until then `req.route` does not exist.
 */
export function correlation(req: Request, res: Response, next: NextFunction): void {
  const requestId = resolveRequestId(req.get('x-request-id'));
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);

  const startedAt = process.hrtime.bigint();
  res.once('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    // No query string and no body: reset/unsubscribe links carry signed tokens
    // in the query and must never reach the log.
    console.log(
      `[req] method=${req.method} route=${routeLabel(req)} status=${res.statusCode} ` +
        `duration_ms=${durationMs.toFixed(1)} request_id=${requestId} instance=${INSTANCE_ID}`
    );
  });

  next();
}
