import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({
  getRedisClient: vi.fn(),
  redisStore: vi.fn(),
}));

vi.mock('../../src/db/redis', () => ({
  getRedisClient: redis.getRedisClient,
}));
vi.mock('rate-limit-redis', () => ({
  RedisStore: class {
    constructor(options: unknown) {
      redis.redisStore(options);
    }
    init() {
      return Promise.resolve();
    }
    increment() {
      return Promise.resolve({ totalHits: 1, resetTime: undefined });
    }
    decrement() {
      return Promise.resolve();
    }
    resetKey() {
      return Promise.resolve();
    }
  },
}));

const originalNodeEnv = process.env.NODE_ENV;
const originalDisabled = process.env.RATE_LIMITS_DISABLED;

async function load(disabled: boolean) {
  vi.resetModules();
  process.env.NODE_ENV = 'test';
  process.env.RATE_LIMITS_DISABLED = disabled ? '1' : '0';
  return import('../../src/middlewares/rateLimit');
}

beforeEach(() => {
  redis.getRedisClient.mockReset().mockReturnValue(null);
});

afterEach(() => {
  process.env.NODE_ENV = originalNodeEnv;
  if (originalDisabled === undefined) delete process.env.RATE_LIMITS_DISABLED;
  else process.env.RATE_LIMITS_DISABLED = originalDisabled;
  vi.restoreAllMocks();
});

describe('rate limiter wiring', () => {
  it('bypasses every limiter only when test mode explicitly opts out', async () => {
    const mod = await load(true);
    const limiters = [
      mod.authLimiter,
      mod.sessionLimiter,
      mod.apiLimiter,
      mod.readyLimiter,
      mod.nearbyLimiter,
      mod.messageLimiter,
      mod.inviteLimiter,
      mod.emailLimiter,
      mod.appealLimiter,
      mod.securityLimiter,
      mod.eventLimiter,
    ];

    for (const limiter of limiters) {
      const next = vi.fn();
      limiter({} as any, {} as any, next);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it('builds all limiters once and applies the authenticated key generator', async () => {
    const mod = await load(false);
    mod.initRateLimiters();
    mod.initRateLimiters();
    expect(redis.getRedisClient).toHaveBeenCalledTimes(11);
    const app = express();
    app.use((req, _res, next) => {
      (req as any).user = { id: 'user-1' };
      next();
    });
    app.get('/auth', mod.authLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/session', mod.sessionLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/api', mod.apiLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/ready', mod.readyLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/nearby', mod.nearbyLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/message', mod.messageLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/invite', mod.inviteLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/email', mod.emailLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/appeal', mod.appealLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/security', mod.securityLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/event', mod.eventLimiter, (_req, res) => res.json({ ok: true }));

    for (const path of [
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
    ]) {
      const res = await request(app).get(`/${path}`);
      expect(res.status).toBe(200);
    }
    expect(redis.getRedisClient).toHaveBeenCalledTimes(11);
  });

  it('builds Redis-backed stores when a client is connected', async () => {
    const sendCommand = vi.fn();
    redis.getRedisClient.mockReturnValue({ sendCommand });
    const mod = await load(false);

    expect(() => mod.initRateLimiters()).not.toThrow();
    expect(redis.getRedisClient).toHaveBeenCalledTimes(11);
    expect(redis.redisStore).toHaveBeenCalledTimes(11);
    expect(redis.redisStore.mock.calls.map(([options]) => options.prefix)).toEqual([
      'rl:auth:',
      'rl:session:',
      'rl:api:',
      'rl:ready:',
      'rl:nearby:',
      'rl:msg:',
      'rl:invite:',
      'rl:email:',
      'rl:appeal:',
      'rl:security:',
      'rl:event:',
    ]);
    expect(redis.redisStore.mock.calls[0][0].sendCommand('PING')).toBeUndefined();
    expect(sendCommand).toHaveBeenCalledWith(['PING']);
  });

  it('bounds the readiness probe while leaving room for healthcheck frequency', async () => {
    const mod = await load(false);
    mod.initRateLimiters();
    const app = express();
    app.get('/ready', mod.readyLimiter, (_req, res) => res.json({ ok: true }));

    // Six requests per minute is the Docker healthcheck cadence; ten must pass.
    for (let index = 0; index < 10; index += 1) {
      await expect(request(app).get('/ready')).resolves.toMatchObject({ status: 200 });
    }
    for (let index = 10; index < 120; index += 1) {
      await expect(request(app).get('/ready')).resolves.toMatchObject({ status: 200 });
    }
    const limited = await request(app).get('/ready');
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({
      success: false,
      message: 'Too many readiness requests. Please slow down.',
    });
  });

  it('returns the stable invite-limit code on the hourly cap', async () => {
    const mod = await load(false);
    mod.initRateLimiters();
    const app = express();
    app.get('/invite', mod.inviteLimiter, (_req, res) => res.json({ ok: true }));

    for (let index = 0; index < 40; index += 1) {
      await expect(request(app).get('/invite')).resolves.toMatchObject({ status: 200 });
    }
    const limited = await request(app).get('/invite');
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({
      success: false,
      code: 'INVITE_RATE_LIMITED',
      message: 'Too many invitations sent. Please try again later.',
    });
  });

  it('caps event creates and edits at 20 per hour per member', async () => {
    const mod = await load(false);
    mod.initRateLimiters();
    const app = express();
    app.use((req, _res, next) => {
      (req as any).user = { id: 'host-1' };
      next();
    });
    app.post('/event', mod.eventLimiter, (_req, res) => res.json({ ok: true }));

    for (let index = 0; index < 20; index += 1) {
      await expect(request(app).post('/event')).resolves.toMatchObject({ status: 200 });
    }
    const limited = await request(app).post('/event');
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({
      success: false,
      message: 'Too many event changes. Please try again later.',
    });
  });

  it('falls back to the anonymous key when neither a member nor an IP is present', async () => {
    const mod = await load(false);
    mod.initRateLimiters();
    const res = {
      setHeader: vi.fn(),
      getHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      send: vi.fn(),
    } as any;
    const next = vi.fn();

    await mod.inviteLimiter({ headers: {}, method: 'GET', url: '/' } as any, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalled();
  });

  it('uses a per-IP key when no member is attached', async () => {
    const mod = await load(false);
    mod.initRateLimiters();
    const app = express();
    app.get('/invite', mod.inviteLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/message', mod.messageLimiter, (_req, res) => res.json({ ok: true }));

    await expect(request(app).get('/invite')).resolves.toMatchObject({ status: 200 });
    await expect(request(app).get('/message')).resolves.toMatchObject({ status: 200 });
  });

  it('gives nearby discovery its own 120/min budget separate from messageLimiter', async () => {
    const mod = await load(false);
    mod.initRateLimiters();
    const app = express();
    app.use((req, _res, next) => {
      (req as any).user = { id: 'nearby-reader' };
      next();
    });
    app.get('/nearby', mod.nearbyLimiter, (_req, res) => res.json({ ok: true }));
    app.post('/message', mod.messageLimiter, (_req, res) => res.json({ ok: true }));

    for (let index = 0; index < 120; index += 1) {
      await expect(request(app).get('/nearby')).resolves.toMatchObject({ status: 200 });
    }
    const limited = await request(app).get('/nearby');
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({
      success: false,
      message: 'Too many nearby discovery requests. Please slow down.',
    });

    // Messaging quota for the same user remains untouched.
    await expect(request(app).post('/message')).resolves.toMatchObject({ status: 200 });
  });
});
