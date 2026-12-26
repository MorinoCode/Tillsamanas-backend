import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({
  getRedisClient: vi.fn(),
  increment: vi.fn(),
}));

vi.mock('../../src/db/redis', () => ({ getRedisClient: redis.getRedisClient }));
vi.mock('rate-limit-redis', () => ({
  RedisStore: class {
    init() {
      return Promise.resolve();
    }
    increment() {
      return redis.increment();
    }
    decrement() {
      return Promise.resolve();
    }
    resetKey() {
      return Promise.resolve();
    }
  },
}));

const originalDisabled = process.env.RATE_LIMITS_DISABLED;
const originalEnv = process.env.NODE_ENV;

async function loadLimiters() {
  vi.resetModules();
  process.env.NODE_ENV = 'test';
  process.env.RATE_LIMITS_DISABLED = '0';
  return import('../../src/middlewares/rateLimit');
}

afterEach(() => {
  process.env.RATE_LIMITS_DISABLED = originalDisabled;
  process.env.NODE_ENV = originalEnv;
  vi.restoreAllMocks();
});

describe('security limiters fail closed on store errors', () => {
  it('answers 503 for auth, email, appeal, security, invite, message and event when Redis errors', async () => {
    redis.getRedisClient.mockReturnValue({ sendCommand: vi.fn() });
    redis.increment.mockRejectedValue(new Error('redis down'));
    const mod = await loadLimiters();
    mod.initRateLimiters();
    const app = express();
    const reached = vi.fn((_req: unknown, res: { json: (body: unknown) => void }) =>
      res.json({ ok: true })
    );
    app.get('/auth', mod.authLimiter, reached);
    app.get('/email', mod.emailLimiter, reached);
    app.get('/appeal', mod.appealLimiter, reached);
    app.get('/security', mod.securityLimiter, reached);
    app.get('/invite', mod.inviteLimiter, reached);
    app.get('/message', mod.messageLimiter, reached);
    app.get('/event', mod.eventLimiter, reached);

    for (const path of ['auth', 'email', 'appeal', 'security', 'invite', 'message', 'event']) {
      const res = await request(app).get(`/${path}`);
      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        success: false,
        message: 'Service temporarily unavailable. Please try again later.',
      });
    }
    expect(reached).not.toHaveBeenCalled();
  });

  it('keeps the API and readiness limiters available during a store outage', async () => {
    redis.getRedisClient.mockReturnValue({ sendCommand: vi.fn() });
    redis.increment.mockRejectedValue(new Error('redis down'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mod = await loadLimiters();
    mod.initRateLimiters();
    const app = express();
    app.get('/api', mod.apiLimiter, (_req, res) => res.json({ ok: true }));
    app.get('/ready', mod.readyLimiter, (_req, res) => res.json({ ok: true }));

    const res = await request(app).get('/api');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    const ready = await request(app).get('/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ ok: true });
    expect(consoleError).toHaveBeenCalled();
  });
});
