import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const limiter = vi.hoisted(() => ({
  blockApi: false,
  blockReady: false,
  apiCalls: 0,
  readyCalls: 0,
}));
const prismaMocks = vi.hoisted(() => ({ queryRaw: vi.fn() }));

vi.mock('../../src/db/prisma', () => ({
  prisma: { $queryRaw: prismaMocks.queryRaw },
}));
vi.mock('../../src/services/metricsReport', () => ({
  buildMetricsReport: vi.fn(),
}));
vi.mock('../../src/middlewares/rateLimit', () => {
  const gate =
    (kind: 'api' | 'ready') =>
    (_req: unknown, res: any, next: () => void) => {
      if (kind === 'api') limiter.apiCalls += 1;
      else limiter.readyCalls += 1;
      const blocked = kind === 'api' ? limiter.blockApi : limiter.blockReady;
      if (blocked) {
        res.status(429).json({ success: false, message: 'Too many requests.' });
        return;
      }
      next();
    };
  const passthrough = (_req: unknown, _res: unknown, next: () => void) => next();
  return {
    apiLimiter: gate('api'),
    readyLimiter: gate('ready'),
    nearbyLimiter: passthrough,
    authLimiter: passthrough,
    sessionLimiter: passthrough,
    messageLimiter: passthrough,
    inviteLimiter: passthrough,
    emailLimiter: passthrough,
    appealLimiter: passthrough,
    securityLimiter: passthrough,
    eventLimiter: passthrough,
    initRateLimiters: vi.fn(),
  };
});

import { createApp } from '../../src/app';

beforeEach(() => {
  limiter.blockApi = false;
  limiter.blockReady = false;
  limiter.apiCalls = 0;
  limiter.readyCalls = 0;
  prismaMocks.queryRaw.mockReset();
});

describe('public route rate limits', () => {
  it('rate limits /api/ready before the database probe', async () => {
    const app = createApp();
    prismaMocks.queryRaw.mockResolvedValue([{ '?column?': 1 }]);

    limiter.blockReady = true;
    const blocked = await request(app).get('/api/ready');
    expect(blocked.status).toBe(429);
    expect(limiter.readyCalls).toBe(1);
    expect(prismaMocks.queryRaw).not.toHaveBeenCalled();

    limiter.blockReady = false;
    const allowed = await request(app).get('/api/ready');
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual({ status: 'ready' });
    expect(limiter.readyCalls).toBe(2);
    expect(prismaMocks.queryRaw).toHaveBeenCalledTimes(1);
  });

  it('applies the API limiter to openapi.json and the docs page', async () => {
    const app = createApp();

    limiter.blockApi = true;
    const blockedSpec = await request(app).get('/api/openapi.json');
    expect(blockedSpec.status).toBe(429);
    const blockedDocs = await request(app).get('/api/docs/');
    expect(blockedDocs.status).toBe(429);
    expect(limiter.apiCalls).toBe(2);

    limiter.blockApi = false;
    const spec = await request(app).get('/api/openapi.json');
    expect(spec.status).toBe(200);
    expect(spec.body.openapi).toMatch(/^3\./);
    const docs = await request(app).get('/api/docs/');
    expect(docs.status).toBe(200);
    expect(limiter.apiCalls).toBe(4);
    expect(limiter.readyCalls).toBe(0);
  });

  it('serves the liveness probe without spending an API or readiness budget', async () => {
    const app = createApp();
    limiter.blockApi = true;
    limiter.blockReady = true;

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(limiter.apiCalls).toBe(0);
    expect(limiter.readyCalls).toBe(0);
  });
});
