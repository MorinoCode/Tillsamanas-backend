import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError, z } from 'zod';
import { config } from '../../src/config';
import { generateToken } from '../../src/utils/jwt';

const prismaMocks = vi.hoisted(() => ({
  sessionFindUnique: vi.fn(),
  sessionUpdateMany: vi.fn(),
}));
const tracking = vi.hoisted(() => ({ captureServerError: vi.fn() }));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    session: {
      findUnique: prismaMocks.sessionFindUnique,
      updateMany: prismaMocks.sessionUpdateMany,
    },
  },
}));
vi.mock('../../src/services/errorTracking', () => ({
  captureServerError: tracking.captureServerError,
}));

import {
  hasActiveSession,
  isSuspended,
  optionalAuth,
  requireAccount,
  requireAuth,
  sessionState,
} from '../../src/middlewares/auth';
import { correlation, resolveRequestId, REQUEST_ID_PATTERN } from '../../src/middlewares/correlation';
import { errorHandler } from '../../src/middlewares/error';

function response() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    setHeader: vi.fn(),
    once: vi.fn(),
  };
  return res;
}

function request(overrides: Record<string, any> = {}) {
  return {
    headers: {},
    method: 'GET',
    path: '/api/v1/x',
    ...overrides,
  } as any;
}

const future = (minutes = 1) => new Date(Date.now() + minutes * 60_000);
const liveUser = {
  deletedAt: null,
  suspendedAt: null,
  suspendedUntil: null,
  name: 'Member One',
  age: 30,
  city: 'Stockholm',
  interests: 'fika',
};
const past = () => new Date(Date.now() - 60_000);

beforeEach(() => {
  prismaMocks.sessionFindUnique.mockReset();
  prismaMocks.sessionUpdateMany.mockReset();
  prismaMocks.sessionUpdateMany.mockResolvedValue({ count: 1 });
  prismaMocks.sessionFindUnique.mockResolvedValue({
    userId: 'u1',
    revokedAt: null,
    lastUsedAt: new Date(),
    idleExpiresAt: future(),
    absoluteExpiresAt: future(),
    expiresAt: future(),
    user: { ...liveUser },
  });
});

describe('session state', () => {
  beforeEach(() => {
    prismaMocks.sessionFindUnique.mockResolvedValue({
      userId: 'u1',
      revokedAt: null,
      lastUsedAt: new Date(),
      idleExpiresAt: future(),
      absoluteExpiresAt: future(),
      expiresAt: future(),
      user: { ...liveUser },
    });
  });

  it('requires a session id in the token', async () => {
    await expect(sessionState({ userId: 'u1' })).resolves.toBe('invalid');
    expect(prismaMocks.sessionFindUnique).not.toHaveBeenCalled();
  });

  it('accepts a live session and rejects every unusable state', async () => {
    await expect(sessionState({ userId: 'u1', sid: 's1' })).resolves.toBe('active');

    prismaMocks.sessionFindUnique.mockResolvedValueOnce(null);
    await expect(sessionState({ userId: 'u1', sid: 's1' })).resolves.toBe('invalid');

    prismaMocks.sessionFindUnique.mockResolvedValueOnce({
      userId: 'other',
      revokedAt: null,
      lastUsedAt: new Date(),
      idleExpiresAt: future(),
      absoluteExpiresAt: future(),
      expiresAt: future(),
      user: { ...liveUser },
    });
    await expect(sessionState({ userId: 'u1', sid: 's1' })).resolves.toBe('invalid');

    prismaMocks.sessionFindUnique.mockResolvedValueOnce({
      userId: 'u1',
      revokedAt: null,
      lastUsedAt: new Date(),
      idleExpiresAt: future(),
      absoluteExpiresAt: future(),
      expiresAt: future(),
      user: { deletedAt: new Date(), suspendedAt: null, suspendedUntil: null },
    });
    await expect(sessionState({ userId: 'u1', sid: 's1' })).resolves.toBe('invalid');

    prismaMocks.sessionFindUnique.mockResolvedValueOnce({
      userId: 'u1',
      revokedAt: new Date(),
      expiresAt: future(),
      user: { ...liveUser },
    });
    await expect(sessionState({ userId: 'u1', sid: 's1' })).resolves.toBe('invalid');

    prismaMocks.sessionFindUnique.mockResolvedValueOnce({
      userId: 'u1',
      revokedAt: null,
      lastUsedAt: new Date(),
      idleExpiresAt: future(),
      absoluteExpiresAt: future(),
      expiresAt: past(),
      user: { ...liveUser },
    });
    await expect(sessionState({ userId: 'u1', sid: 's1' })).resolves.toBe('invalid');

    prismaMocks.sessionFindUnique.mockResolvedValueOnce({
      userId: 'u1',
      revokedAt: null,
      lastUsedAt: new Date(),
      idleExpiresAt: past(),
      absoluteExpiresAt: future(),
      expiresAt: future(),
      user: { ...liveUser },
    });
    await expect(sessionState({ userId: 'u1', sid: 's1' })).resolves.toBe('invalid');

    prismaMocks.sessionFindUnique.mockResolvedValueOnce({
      userId: 'u1',
      revokedAt: null,
      lastUsedAt: new Date(),
      idleExpiresAt: future(),
      absoluteExpiresAt: past(),
      expiresAt: future(),
      user: { ...liveUser },
    });
    await expect(sessionState({ userId: 'u1', sid: 's1' })).resolves.toBe('invalid');
  });

  it('extends only the idle cap after five active minutes', async () => {
    const absolute = future(30 * 24 * 60);
    prismaMocks.sessionFindUnique.mockResolvedValueOnce({
      userId: 'u1',
      revokedAt: null,
      lastUsedAt: new Date(Date.now() - 6 * 60 * 1000),
      idleExpiresAt: future(),
      absoluteExpiresAt: absolute,
      expiresAt: future(),
      user: { ...liveUser },
    });
    await expect(sessionState({ userId: 'u1', sid: 's1' })).resolves.toBe('active');
    expect(prismaMocks.sessionUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 's1',
          idleExpiresAt: { gt: expect.any(Date) },
          absoluteExpiresAt: { gt: expect.any(Date) },
        }),
        data: expect.objectContaining({ idleExpiresAt: expect.any(Date) }),
      })
    );
  });

  it('checks suspension before revocation so guests can still browse', async () => {
    prismaMocks.sessionFindUnique.mockResolvedValue({
      userId: 'u1',
      revokedAt: new Date(),
      expiresAt: future(),
      user: { deletedAt: null, suspendedAt: new Date(), suspendedUntil: null },
    });
    await expect(sessionState({ userId: 'u1', sid: 's1' })).resolves.toBe('suspended');
    await expect(hasActiveSession({ userId: 'u1', sid: 's1' })).resolves.toBe(false);
  });

  it('ends a suspension when its end date has passed', () => {
    expect(isSuspended({ suspendedAt: null, suspendedUntil: null })).toBe(false);
    expect(
      isSuspended({ suspendedAt: new Date(), suspendedUntil: future() })
    ).toBe(true);
    expect(isSuspended({ suspendedAt: new Date(), suspendedUntil: null })).toBe(true);
    expect(isSuspended({ suspendedAt: new Date(), suspendedUntil: past() })).toBe(false);
  });

  it('reports an active session as active', async () => {
    await expect(hasActiveSession({ userId: 'u1', sid: 's1' })).resolves.toBe(true);
  });
});

describe('requireAuth', () => {
  it('rejects a missing or non-bearer header', async () => {
    const res = response();
    const next = vi.fn();
    await requireAuth(request(), res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();

    const basic = response();
    await requireAuth(request({ headers: { authorization: 'Basic abc' } }), basic, next);
    expect(basic.statusCode).toBe(401);
  });

  it('rejects an invalid token and a revoked session', async () => {
    const res = response();
    await requireAuth(request({ headers: { authorization: 'Bearer nope' } }), res, vi.fn());
    expect(res.statusCode).toBe(401);

    const token = generateToken({ userId: 'u1', sid: 's1' });
    prismaMocks.sessionFindUnique.mockResolvedValueOnce({
      userId: 'u1',
      revokedAt: new Date(),
      expiresAt: future(),
      user: { ...liveUser },
    });
    const revoked = response();
    await requireAuth(
      request({ headers: { authorization: `Bearer ${token}` } }),
      revoked,
      vi.fn()
    );
    expect(revoked.statusCode).toBe(401);
    expect(revoked.body.message).toBe('Invalid or expired authentication token');
  });

  it('attaches the decoded member and continues', async () => {
    const token = generateToken({ userId: 'u1', email: 'a@example.test', sid: 's1' });
    const req = request({ headers: { authorization: `Bearer ${token}` } });
    const next = vi.fn();
    await requireAuth(req, response(), next);
    expect(next).toHaveBeenCalled();
    expect(req.user).toEqual({
      id: 'u1',
      email: 'a@example.test',
      sessionId: 's1',
    });
  });

  it('passes a session lookup failure to the error handler instead of 401', async () => {
    const token = generateToken({ userId: 'u1', sid: 's1' });
    prismaMocks.sessionFindUnique.mockRejectedValueOnce(new Error('db down'));
    const res = response();
    const next = vi.fn();
    await requireAuth(
      request({ headers: { authorization: `Bearer ${token}` } }),
      res,
      next
    );
    expect(res.statusCode).not.toBe(401);
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});

describe('members who have not finished onboarding', () => {
  const token = () => generateToken({ userId: 'u1', sid: 's1' });
  const authed = () => request({ headers: { authorization: `Bearer ${token()}` } });
  const signInAs = (fields: Record<string, unknown>) =>
    prismaMocks.sessionFindUnique.mockResolvedValue({
      userId: 'u1',
      revokedAt: null,
      lastUsedAt: new Date(),
      idleExpiresAt: future(),
      absoluteExpiresAt: future(),
      expiresAt: future(),
      user: { ...liveUser, ...fields },
    });

  it.each([{ name: '' }, { age: null }, { age: 15 }, { city: '' }, { interests: '' }])(
    'keeps %o out of member routes but not out of account routes',
    async (fields) => {
      signInAs(fields);
      const blocked = response();
      const next = vi.fn();
      await requireAuth(authed(), blocked, next);
      expect(blocked.statusCode).toBe(403);
      expect(blocked.body.code).toBe('ONBOARDING_REQUIRED');
      expect(next).not.toHaveBeenCalled();

      const req = authed();
      await requireAccount(req, response(), next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(req.user).toMatchObject({ id: 'u1' });
      await expect(hasActiveSession({ userId: 'u1', sid: 's1' })).resolves.toBe(true);
    }
  );

  it('serves them public routes as a guest', async () => {
    signInAs({ age: null });
    const req = authed();
    const next = vi.fn();
    await optionalAuth(req, response(), next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toBeUndefined();
  });

  it('still rejects a suspended or revoked account on account routes', async () => {
    signInAs({ suspendedAt: new Date() });
    const res = response();
    await requireAccount(authed(), res, vi.fn());
    expect(res.statusCode).toBe(401);
  });
});

describe('optionalAuth', () => {
  it('treats a missing token as a guest', async () => {
    const next = vi.fn();
    await optionalAuth(request(), response(), next);
    expect(next).toHaveBeenCalled();
  });

  it('passes an optional session lookup failure to the error handler', async () => {
    const token = generateToken({ userId: 'u1', sid: 's1' });
    prismaMocks.sessionFindUnique.mockRejectedValueOnce(new Error('db down'));
    const res = response();
    const next = vi.fn();
    await optionalAuth(
      request({ headers: { authorization: `Bearer ${token}` } }),
      res,
      next
    );
    expect(res.statusCode).not.toBe(401);
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });

  it('lets a suspended member browse as a guest', async () => {
    const token = generateToken({ userId: 'u1', sid: 's1' });
    prismaMocks.sessionFindUnique.mockResolvedValueOnce({
      userId: 'u1',
      revokedAt: new Date(),
      expiresAt: future(),
      user: { deletedAt: null, suspendedAt: new Date(), suspendedUntil: null },
    });
    const req = request({ headers: { authorization: `Bearer ${token}` } });
    const next = vi.fn();
    await optionalAuth(req, response(), next);
    expect(next).toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });

  it('answers 401 for an invalid or revoked token', async () => {
    const invalid = response();
    const next = vi.fn();
    await optionalAuth(
      request({ headers: { authorization: 'Bearer broken' } }),
      invalid,
      next
    );
    expect(invalid.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();

    const token = generateToken({ userId: 'u1', sid: 's1' });
    prismaMocks.sessionFindUnique.mockResolvedValueOnce({
      userId: 'u1',
      revokedAt: new Date(),
      expiresAt: future(),
      user: { ...liveUser },
    });
    const revoked = response();
    await optionalAuth(
      request({ headers: { authorization: `Bearer ${token}` } }),
      revoked,
      next
    );
    expect(revoked.statusCode).toBe(401);
  });

  it('attaches a valid member', async () => {
    const token = generateToken({ userId: 'u1', sid: 's1' });
    const req = request({ headers: { authorization: `Bearer ${token}` } });
    const next = vi.fn();
    await optionalAuth(req, response(), next);
    expect(req.user).toMatchObject({ id: 'u1', sessionId: 's1' });
  });
});

describe('errorHandler', () => {
  beforeEach(() => {
    tracking.captureServerError.mockReset();
  });

  it('projects Zod issues into the stable { path, message } DTO', () => {
    const res = response();
    const parsed = z.object({ email: z.string().email('Invalid email') }).safeParse({
      email: 'nope',
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    errorHandler(parsed.error as ZodError, request() as any, res, vi.fn());
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      success: false,
      message: 'Validation failed',
      errors: [{ path: ['email'], message: 'Invalid email' }],
    });
  });

  it('keeps a 4xx message and logs without a stack', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = response();
    const err = Object.assign(new Error('Already joined'), { statusCode: 409 });
    errorHandler(err, request({ method: 'POST', route: { path: '/rsvp' } }) as any, res, vi.fn());
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ success: false, message: 'Already joined' });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[HTTP 409] method=POST route=')
    );
    warn.mockRestore();
  });

  it('hides a 5xx message, captures it and never leaks the stack', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = response();
    errorHandler(new Error('connection string secret'), request() as any, res, vi.fn());
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ success: false, message: 'Internal server error' });
    expect(tracking.captureServerError).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('handles a non-Error 4xx and a missing message', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = response();
    errorHandler({ statusCode: 422 }, request() as any, res, vi.fn());
    expect(res.statusCode).toBe(422);
    expect(res.body.message).toBe('Request failed');
    warn.mockRestore();
  });
});

describe('correlation', () => {
  it('accepts only a bounded, log-safe request id', () => {
    expect(REQUEST_ID_PATTERN.test('abc-123_XYZ.1')).toBe(true);
    expect(REQUEST_ID_PATTERN.test('short')).toBe(false);
    expect(REQUEST_ID_PATTERN.test('bad id with spaces')).toBe(false);
    expect(REQUEST_ID_PATTERN.test('x'.repeat(65))).toBe(false);
    expect(resolveRequestId('abcdefgh')).toBe('abcdefgh');
    expect(resolveRequestId('bad id')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(resolveRequestId(undefined)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('echoes the id, logs one finish line and never logs the query', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const req: any = {
      method: 'GET',
      path: '/api/v1/reset',
      headers: { 'x-request-id': 'request-123' },
      get: (name: string) => (name === 'x-request-id' ? 'request-123' : undefined),
      route: { path: '/reset' },
      baseUrl: '/api/v1',
    };
    const finishHandlers: Array<() => void> = [];
    const res: any = {
      statusCode: 401,
      setHeader: vi.fn(),
      once: vi.fn((event: string, handler: () => void) => {
        if (event === 'finish') finishHandlers.push(handler);
      }),
    };
    const next = vi.fn();
    correlation(req, res, next);
    expect(req.requestId).toBe('request-123');
    expect(res.setHeader).toHaveBeenCalledWith('x-request-id', 'request-123');
    expect(next).toHaveBeenCalled();
    for (const handler of finishHandlers) handler();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('request_id=request-123'));
    expect(log.mock.calls[0][0]).not.toContain('token=');
    log.mockRestore();
  });
});
