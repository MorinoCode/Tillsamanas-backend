import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisMock = vi.hoisted(() => ({ getRedisClient: vi.fn() }));
vi.mock('../../src/db/redis', () => ({ getRedisClient: redisMock.getRedisClient }));

import {
  HISTOGRAM_BUCKETS,
  histogramDelta,
  histogramQuantile,
  httpCounters,
  httpHistogram,
  httpHistogramTotals,
  httpMetrics,
  recordHttpDuration,
  recordSocketAuthFailure,
  recordSocketDisconnect,
  renderHistogramLines,
} from '../../src/middlewares/metrics';

function request(overrides: Record<string, any> = {}) {
  return {
    method: 'GET',
    headers: {},
    originalUrl: '/api/v1/events',
    ...overrides,
  } as any;
}

function response() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  return res;
}

type PublicCacheModule = typeof import('../../src/middlewares/publicCache');
let cacheModule: PublicCacheModule;

describe('publicCache', () => {
  beforeEach(async () => {
    // The cache module keeps generation state. Re-import it so test order and
    // a previous Redis failure cannot leak into the next scenario.
    vi.resetModules();
    cacheModule = await import('../../src/middlewares/publicCache');
    redisMock.getRedisClient.mockReturnValue(null);
  });

  it('caches an anonymous 200 and serves the next request without hitting the route', async () => {
    const handler = cacheModule.publicCache(1000, 15);
    const next = vi.fn();
    const first = response();
    await handler(request(), first, next);
    expect(first.headers['Cache-Control']).toBe('public, max-age=15, stale-while-revalidate=30');
    first.json({ items: [1] });
    expect(next).toHaveBeenCalledTimes(1);

    const second = response();
    const secondNext = vi.fn();
    await handler(request(), second, secondNext);
    expect(secondNext).not.toHaveBeenCalled();
    expect(second.body).toEqual({ items: [1] });
    expect(second.headers['Cache-Control']).toContain('public');
  });

  it('never caches an authenticated or non-GET request', async () => {
    const handler = cacheModule.publicCache(1000, 15);
    const auth = response();
    const authNext = vi.fn();
    await handler(request({ headers: { authorization: 'Bearer x' } }), auth, authNext);
    expect(auth.headers['Cache-Control']).toBe('private, no-store');
    expect(authNext).toHaveBeenCalled();

    const post = response();
    const postNext = vi.fn();
    await handler(request({ method: 'POST' }), post, postNext);
    expect(post.headers['Cache-Control']).toBe('private, no-store');
    expect(postNext).toHaveBeenCalled();
  });

  it('does not let a shared cache remember an error response', async () => {
    const handler = cacheModule.publicCache(1000, 15);
    const failed = response();
    failed.statusCode = 404;
    await handler(request(), failed, vi.fn());
    failed.json({ success: false });
    expect(failed.headers['Cache-Control']).toBe('private, no-store');

    const retry = response();
    const retryNext = vi.fn();
    await handler(request(), retry, retryNext);
    expect(retryNext).toHaveBeenCalled();
  });

  it('expires entries and reaches a new generation after an invalidation', async () => {
    vi.useFakeTimers();
    const handler = cacheModule.publicCache(1000, 15);
    const first = response();
    await handler(request(), first, vi.fn());
    first.json({ v: 1 });

    await vi.advanceTimersByTimeAsync(1001);
    const expired = response();
    const expiredNext = vi.fn();
    await handler(request(), expired, expiredNext);
    expect(expiredNext).toHaveBeenCalled();

    await cacheModule.invalidatePublicCache();
    const invalidated = response();
    const invalidatedNext = vi.fn();
    await handler(request(), invalidated, invalidatedNext);
    expect(invalidatedNext).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('uses the shared Redis generation when one is configured', async () => {
    let sharedGeneration = 7;
    const redis = {
      incr: vi.fn().mockImplementation(async () => ++sharedGeneration),
      get: vi.fn().mockImplementation(async () => String(sharedGeneration)),
    };
    redisMock.getRedisClient.mockReturnValue(redis);
    const handler = cacheModule.publicCache(1000, 15);
    const first = response();
    await handler(request({ originalUrl: '/shared' }), first, vi.fn());
    first.json({ v: 1 });
    expect(redis.get).toHaveBeenCalled();

    const hit = response();
    await handler(request({ originalUrl: '/shared' }), hit, vi.fn());
    expect(hit.body).toEqual({ v: 1 });

    await cacheModule.invalidatePublicCache();
    expect(redis.incr).toHaveBeenCalled();
    const miss = response();
    const next = vi.fn();
    await handler(request({ originalUrl: '/shared' }), miss, next);
    expect(next).toHaveBeenCalled();
  });

  it('survives a Redis failure during invalidation', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    redisMock.getRedisClient.mockReturnValue({
      incr: vi.fn().mockRejectedValue(new Error('redis down')),
      get: vi.fn().mockResolvedValue(null),
    });
    await expect(cacheModule.invalidatePublicCache()).resolves.toBeUndefined();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe('http metrics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('records buckets at their inclusive upper bound and ignores invalid values', () => {
    const before = httpHistogram();
    recordHttpDuration('GET', '/api/v1/metrics-test', 0.05);
    recordHttpDuration('GET', '/api/v1/metrics-test', 0.051);
    recordHttpDuration('GET', '/api/v1/metrics-test', Number.NaN);
    recordHttpDuration('GET', '/api/v1/metrics-test', -1);

    const entry = httpHistogram().find((item) => item.route === '/api/v1/metrics-test')!;
    expect(entry.count).toBe(2);
    expect(entry.buckets[0]).toBe(1);
    expect(entry.buckets[1]).toBe(2);
    expect(entry.sum).toBeCloseTo(0.101);
    expect(httpHistogram().length).toBeGreaterThanOrEqual(before.length);
  });

  it('sorts series and totals every bucket', () => {
    recordHttpDuration('POST', '/z', 0.2);
    recordHttpDuration('GET', '/a', 0.2);
    const rows = httpHistogram();
    expect(rows[0].method).toBe('GET');
    const totals = httpHistogramTotals(rows);
    expect(totals.count).toBe(rows.reduce((sum, row) => sum + row.count, 0));
    expect(totals.buckets).toHaveLength(HISTOGRAM_BUCKETS.length);
    expect(totals.buckets[2]).toBe(rows.reduce((sum, row) => sum + row.buckets[2], 0));
  });

  it('clamps a delta after a process reset', () => {
    const before = { buckets: [5, 0, 0, 0, 0, 0, 0, 0], sum: 9, count: 5 };
    const after = { buckets: [1, 0, 0, 0, 0, 0, 0, 0], sum: 1, count: 1 };
    expect(histogramDelta(before, after)).toEqual({
      buckets: [0, 0, 0, 0, 0, 0, 0, 0],
      sum: 0,
      count: 0,
    });
  });

  it('treats absent bucket snapshots as zero', () => {
    expect(
      histogramDelta(
        { buckets: [], sum: 3, count: 3 },
        { buckets: [], sum: 1, count: 1 }
      )
    ).toEqual({
      buckets: [0, 0, 0, 0, 0, 0, 0, 0],
      sum: 0,
      count: 0,
    });
  });

  it('computes a Prometheus-style quantile', () => {
    expect(() => histogramQuantile({ buckets: [], sum: 0, count: 0 }, 0)).toThrow();
    expect(() => histogramQuantile({ buckets: [], sum: 0, count: 0 }, 1.1)).toThrow();
    expect(histogramQuantile({ buckets: [0], sum: 0, count: 0 }, 0.5)).toBeNull();

    const p50 = histogramQuantile({ buckets: [2, 0, 0, 0, 0, 0, 0, 0], sum: 0.1, count: 2 }, 0.5);
    expect(p50).toBe(HISTOGRAM_BUCKETS[0]);

    const slow = { buckets: [0, 0, 0, 0, 0, 0, 0, 0], sum: 20, count: 1 };
    expect(histogramQuantile(slow, 0.99)).toBe(Number.POSITIVE_INFINITY);
    expect(histogramQuantile(slow, 1)).toBe(Number.POSITIVE_INFINITY);
  });

  it('returns infinity when a nonzero histogram has no bucket observations', () => {
    expect(
      histogramQuantile({ buckets: [], sum: 0, count: 1 }, 0.5)
    ).toBe(Number.POSITIVE_INFINITY);
  });

  it('renders stable Prometheus lines with escaped labels and +Inf', () => {
    recordHttpDuration('GET', '/quote"\\\n', 1.5);
    const lines = renderHistogramLines();
    const series = lines.filter((line) => line.includes('quote'));
    expect(series.length).toBe(HISTOGRAM_BUCKETS.length + 3);
    expect(series[0]).toContain('method="GET"');
    expect(series[0]).toContain('route="/quote\\"\\\\\\n"');
    expect(series.at(-3)).toContain('le="+Inf"');
    expect(series.at(-2)).toContain('_sum');
    expect(series.at(-1)).toContain('_count');
  });

  it('observes finish and close exactly once', () => {
    const req: any = { method: 'GET', route: { path: '/x' }, baseUrl: '/api' };
    const res: any = new EventEmitter();
    res.statusCode = 500;
    const countersBefore = httpCounters();
    httpMetrics(req, res, vi.fn());
    expect(httpCounters().requests).toBe(countersBefore.requests + 1);
    res.emit('finish');
    res.emit('close');
    expect(httpCounters().serverErrors).toBe(countersBefore.serverErrors + 1);

    const closeRes: any = new EventEmitter();
    closeRes.statusCode = 200;
    httpMetrics(req, closeRes, vi.fn());
    closeRes.emit('close');
    expect(httpCounters().requests).toBe(countersBefore.requests + 2);
  });

  it('counts socket reliability signals', () => {
    const before = httpCounters();
    recordSocketAuthFailure();
    recordSocketDisconnect();
    expect(httpCounters()).toMatchObject({
      socketAuthFailures: before.socketAuthFailures + 1,
      socketDisconnects: before.socketDisconnects + 1,
    });
  });
});
