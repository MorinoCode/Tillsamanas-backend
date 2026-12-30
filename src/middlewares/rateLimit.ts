import type { RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { getRedisClient } from '../db/redis';
import type { AuthenticatedRequest } from './auth';

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const ONE_MINUTE = 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;

function redisStore(prefix: string): RedisStore | undefined {
  const client = getRedisClient();
  if (!client) return undefined;

  return new RedisStore({
    prefix,
    sendCommand: (...args: string[]) => client.sendCommand(args) as never
  });
}

function build(
  kind:
    | 'auth'
    | 'session'
    | 'api'
    | 'ready'
    | 'nearby'
    | 'message'
    | 'invite'
    | 'email'
    | 'appeal'
    | 'security'
    | 'event'
): RequestHandler {
  // The E2E suites intentionally create many accounts and sessions from one
  // loopback address. Only a process explicitly started in test mode can opt
  // out; production never takes this branch.
  if (process.env.NODE_ENV === 'test' && process.env.RATE_LIMITS_DISABLED === '1') {
    return (_req, _res, next) => next();
  }

  const common = {
    standardHeaders: true,
    legacyHeaders: false
  } as const;

  // Non-security read/write limits may fail open on a Redis hiccup so a store
  // outage does not take ordinary browsing down with it.
  const failOpen = { ...common, passOnStoreError: true } as const;

  // Authentication, mail, appeal and account-security limits must fail closed:
  // an unreachable store rejects the request (503) instead of letting a brute
  // force or mail-bomb flood through uncounted.
  const failClosed =
    (limiter: RequestHandler): RequestHandler =>
    (req, res, next) =>
      limiter(req, res, (error?: unknown) => {
        if (error) {
          res.status(503).json({
            success: false,
            message: 'Service temporarily unavailable. Please try again later.'
          });
          return;
        }
        next();
      });

  if (kind === 'auth') {
    return failClosed(
      rateLimit({
        ...common,
        passOnStoreError: false,
        windowMs: FIFTEEN_MINUTES,
        limit: 20,
        store: redisStore('rl:auth:'),
        message: {
          success: false,
          message: 'Too many authentication attempts. Please try again later.'
        }
      })
    );
  }

  // Refresh and logout are unauthenticated routes that hit the Session table;
  // throttle per IP fail-closed so a flood cannot exhaust DB connections.
  if (kind === 'session') {
    return failClosed(
      rateLimit({
        ...common,
        passOnStoreError: false,
        windowMs: FIFTEEN_MINUTES,
        limit: 60,
        store: redisStore('rl:session:'),
        message: {
          success: false,
          message: 'Too many session requests. Please try again later.'
        }
      })
    );
  }

  // Password-reset and verification mail: expensive (provider quota) and the
  // classic way to use a product as a mail bomb. Five per IP per 15 minutes.
  if (kind === 'email') {
    return failClosed(
      rateLimit({
        ...common,
        passOnStoreError: false,
        windowMs: FIFTEEN_MINUTES,
        limit: 5,
        store: redisStore('rl:email:'),
        message: {
          success: false,
          message: 'Too many email requests. Please try again later.'
        }
      })
    );
  }

  // A leaked appeal link must not become a mail-bomb into the review queue.
  // The database also limits one appeal per member per day.
  if (kind === 'appeal') {
    return failClosed(
      rateLimit({
        ...common,
        passOnStoreError: false,
        windowMs: FIFTEEN_MINUTES,
        limit: 5,
        store: redisStore('rl:appeal:'),
        message: { success: false, message: 'Too many appeal submissions. Please try again later.' }
      })
    );
  }

  if (kind === 'api') {
    return rateLimit({
      ...failOpen,
      windowMs: ONE_MINUTE,
      // A shared NAT or the Next.js server rendering pages can legitimately
      // produce many reads per minute. 1000/min still bounds abuse without
      // turning ordinary browsing (or the browser test suite) into 429s.
      limit: 1000,
      store: redisStore('rl:api:'),
      message: { success: false, message: 'Too many requests. Please slow down.' }
    });
  }

  // Readiness runs a database query on every call. Keep it cheap for the
  // Docker healthcheck (every 10s = 6/min) and fail open on a Redis hiccup so
  // a store outage does not mark every replica unhealthy; the database probe
  // itself still reports 503 when the database is down.
  if (kind === 'ready') {
    return rateLimit({
      ...failOpen,
      windowMs: ONE_MINUTE,
      limit: 120,
      store: redisStore('rl:ready:'),
      message: { success: false, message: 'Too many readiness requests. Please slow down.' }
    });
  }

  // Per-user limits: mounted after requireAuth, so req.user is available.
  const keyGenerator = (req: Parameters<RequestHandler>[0]) =>
    (req as AuthenticatedRequest).user?.id || req.ip || 'anonymous';

  // Read-only nearby discovery gets its own generous per-user bucket so
  // rapid city/filter browsing never consumes a member's messaging/RSVP quota.
  if (kind === 'nearby') {
    return rateLimit({
      ...failOpen,
      windowMs: ONE_MINUTE,
      limit: 120,
      keyGenerator,
      store: redisStore('rl:nearby:'),
      message: {
        success: false,
        message: 'Too many nearby discovery requests. Please slow down.'
      }
    });
  }

  // Password/email changes are authenticated and expensive (bcrypt + mail).
  if (kind === 'security') {
    return failClosed(
      rateLimit({
        ...common,
        passOnStoreError: false,
        windowMs: ONE_HOUR,
        limit: 10,
        keyGenerator,
        store: redisStore('rl:security:'),
        message: { success: false, message: 'Too many security changes. Please try again later.' }
      })
    );
  }

  if (kind === 'message') {
    return failClosed(
      rateLimit({
        ...common,
        passOnStoreError: false,
        windowMs: ONE_MINUTE,
        limit: 30,
        keyGenerator,
        store: redisStore('rl:msg:'),
        message: { success: false, message: 'You are sending messages too quickly.' }
      })
    );
  }

  // Event creates and edits fan out notices and mail to every attendee, and
  // creation pings IndexNow. Keep them on a per-member budget and fail closed
  // so a store outage cannot turn edits into an uncounted mail flood.
  if (kind === 'event') {
    return failClosed(
      rateLimit({
        ...common,
        passOnStoreError: false,
        windowMs: ONE_HOUR,
        limit: 20,
        keyGenerator,
        store: redisStore('rl:event:'),
        message: { success: false, message: 'Too many event changes. Please try again later.' }
      })
    );
  }

  // Invitations send mail to arbitrary recipients; a store outage must not
  // turn the hourly per-sender cap into an uncounted mail flood.
  return failClosed(
    rateLimit({
      ...common,
      passOnStoreError: false,
      windowMs: ONE_HOUR,
      limit: 40,
      keyGenerator,
      store: redisStore('rl:invite:'),
      message: {
        success: false,
        code: 'INVITE_RATE_LIMITED',
        message: 'Too many invitations sent. Please try again later.'
      }
    })
  );
}

const limiters: Partial<Record<string, RequestHandler>> = {};
const kinds = [
  'auth',
  'session',
  'api',
  'ready',
  'nearby',
  'message',
  'invite',
  'email',
  'appeal',
  'security',
  'event',
] as const;

/**
 * Builds every limiter once, after Redis is connected and before the server
 * starts listening. Constructing a limiter inside a request handler trips
 * express-rate-limit's ERR_ERL_CREATED_IN_REQUEST_HANDLER validation.
 */
export function initRateLimiters(): void {
  for (const kind of kinds) {
    if (!limiters[kind]) limiters[kind] = build(kind);
  }
}

function get(kind: (typeof kinds)[number]): RequestHandler {
  if (!limiters[kind]) initRateLimiters();
  return limiters[kind]!;
}

export const authLimiter: RequestHandler = (req, res, next) =>
  get('auth')(req, res, next);
export const sessionLimiter: RequestHandler = (req, res, next) =>
  get('session')(req, res, next);
export const apiLimiter: RequestHandler = (req, res, next) => get('api')(req, res, next);
export const readyLimiter: RequestHandler = (req, res, next) =>
  get('ready')(req, res, next);
export const nearbyLimiter: RequestHandler = (req, res, next) =>
  get('nearby')(req, res, next);
export const messageLimiter: RequestHandler = (req, res, next) =>
  get('message')(req, res, next);
export const inviteLimiter: RequestHandler = (req, res, next) =>
  get('invite')(req, res, next);
export const emailLimiter: RequestHandler = (req, res, next) =>
  get('email')(req, res, next);
export const appealLimiter: RequestHandler = (req, res, next) =>
  get('appeal')(req, res, next);
export const securityLimiter: RequestHandler = (req, res, next) =>
  get('security')(req, res, next);
export const eventLimiter: RequestHandler = (req, res, next) =>
  get('event')(req, res, next);
