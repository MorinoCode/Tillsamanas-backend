import { describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({ getRedisClient: vi.fn() }));
vi.mock('../../src/db/redis', () => ({ getRedisClient: boundary.getRedisClient }));

import { invalidatePublicCache, publicCache } from '../../src/middlewares/publicCache';

function makeRes(statusCode = 200) {
  const res = {
    setHeader: vi.fn(),
    statusCode,
    status: vi.fn(),
    json: vi.fn(),
  };
  res.status.mockReturnValue(res);
  return res;
}

async function runRequest(
  middleware: ReturnType<typeof publicCache>,
  originalUrl: string,
  body: unknown = { ok: true },
  statusCode = 200
) {
  const res = makeRes(statusCode);
  const json = res.json;
  const req = { method: 'GET', headers: {}, originalUrl };
  const next = vi.fn();

  await middleware(req as any, res as any, next);
  // A miss leaves the response to the downstream handler, which goes through
  // the wrapped json() and stores the body; a hit already answered. Either way
  // the middleware calls the original json mock captured above.
  if (next.mock.calls.length > 0) res.json(body);

  return { json, next, res };
}

describe('public cache generation lookup', () => {
  it('falls back to the process-local generation when Redis read fails', async () => {
    boundary.getRedisClient.mockReturnValue({
      get: vi.fn().mockRejectedValue(new Error('redis down')),
    });
    const middleware = publicCache(15_000, 15);
    const req = { method: 'GET', headers: {}, originalUrl: '/api/v1/events' };
    const res = {
      setHeader: vi.fn(),
      statusCode: 200,
      status: vi.fn(),
      json: vi.fn(),
    };
    const next = vi.fn();

    await middleware(req as any, res as any, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'public, max-age=15, stale-while-revalidate=30'
    );
  });

  it('uses the local generation without Redis and serves a repeat request from memory', async () => {
    boundary.getRedisClient.mockReturnValue(null);
    const middleware = publicCache(15_000, 15);

    const first = await runRequest(middleware, '/api/v1/events');
    expect(first.next).toHaveBeenCalledTimes(1);
    expect(first.res.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'public, max-age=15, stale-while-revalidate=30'
    );

    const second = await runRequest(middleware, '/api/v1/events');
    expect(second.next).not.toHaveBeenCalled();
    expect(second.res.status).toHaveBeenCalledWith(200);
    expect(second.json).toHaveBeenCalledWith({ ok: true });
  });

  it('treats an empty shared generation as zero', async () => {
    const get = vi.fn().mockResolvedValueOnce(null).mockResolvedValue('0');
    boundary.getRedisClient.mockReturnValue({ get });
    const middleware = publicCache(15_000, 15);

    const first = await runRequest(middleware, '/api/v1/events');
    expect(first.next).toHaveBeenCalledTimes(1);

    const second = await runRequest(middleware, '/api/v1/events');
    expect(second.next).not.toHaveBeenCalled();
    expect(second.json).toHaveBeenCalledWith({ ok: true });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('falls back to zero when the shared generation is not a number', async () => {
    const get = vi.fn().mockResolvedValueOnce('not-a-number').mockResolvedValue('0');
    boundary.getRedisClient.mockReturnValue({ get });
    const middleware = publicCache(15_000, 15);

    const first = await runRequest(middleware, '/api/v1/events');
    expect(first.next).toHaveBeenCalledTimes(1);

    // The first request fell back to generation 0, so the second (shared
    // generation "0") still hits its entry; a NaN generation would have missed.
    const second = await runRequest(middleware, '/api/v1/events');
    expect(second.next).not.toHaveBeenCalled();
    expect(second.json).toHaveBeenCalledWith({ ok: true });
  });

  it('drops every entry when the cache reaches its size limit', async () => {
    boundary.getRedisClient.mockReturnValue(null);
    const middleware = publicCache(60_000, 15);

    for (let i = 0; i < 300; i += 1) {
      await runRequest(middleware, `/api/v1/events/${i}`, { id: i });
    }

    const cached = await runRequest(middleware, '/api/v1/events/0', { id: 0 });
    expect(cached.next).not.toHaveBeenCalled();

    // The 301st distinct URL finds a full map, clears it, and starts again.
    await runRequest(middleware, '/api/v1/events/300', { id: 300 });
    const evicted = await runRequest(middleware, '/api/v1/events/0', { id: 0 });
    expect(evicted.next).toHaveBeenCalledTimes(1);
    expect(evicted.json).toHaveBeenCalledWith({ id: 0 });
  });

  it('never caches a non-GET or authorized request', async () => {
    boundary.getRedisClient.mockReturnValue(null);
    const middleware = publicCache(15_000, 15);

    for (const req of [
      { method: 'POST', headers: {}, originalUrl: '/api/v1/events' },
      {
        method: 'GET',
        headers: { authorization: 'Bearer token' },
        originalUrl: '/api/v1/events',
      },
    ]) {
      const res = makeRes();
      const next = vi.fn();

      await middleware(req as any, res as any, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
      expect(res.json).not.toHaveBeenCalled();
    }
  });

  it('marks a non-200 response private and never stores it', async () => {
    boundary.getRedisClient.mockReturnValue(null);
    const middleware = publicCache(15_000, 15);

    const failed = await runRequest(middleware, '/api/v1/events', { error: 'nope' }, 404);
    expect(failed.next).toHaveBeenCalledTimes(1);
    expect(failed.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(failed.json).toHaveBeenCalledWith({ error: 'nope' });

    // The failure was not stored, so a retry still reaches the handler.
    const retry = await runRequest(middleware, '/api/v1/events', { ok: true });
    expect(retry.next).toHaveBeenCalledTimes(1);
  });

  it('keeps using the local generation while an invalidation is still publishing', async () => {
    let finish: (value: number) => void = () => {};
    const incr = vi.fn().mockReturnValue(
      new Promise<number>((resolve) => {
        finish = resolve;
      })
    );
    const get = vi.fn().mockResolvedValue('99');
    boundary.getRedisClient.mockReturnValue({ incr, get });
    const middleware = publicCache(15_000, 15);

    const first = await runRequest(middleware, '/api/v1/events', { version: 1 });
    expect(first.next).toHaveBeenCalledTimes(1);

    const publishing = invalidatePublicCache();
    const during = await runRequest(middleware, '/api/v1/events', { version: 2 });
    expect(during.next).toHaveBeenCalledTimes(1);
    // The pending window never consulted the shared counter.
    expect(get).toHaveBeenCalledTimes(1);

    finish(1);
    await publishing;

    // With the shared generation back, the first entry is reachable again.
    const after = await runRequest(middleware, '/api/v1/events', { version: 3 });
    expect(after.next).not.toHaveBeenCalled();
    expect(after.json).toHaveBeenCalledWith({ version: 1 });
  });

  it('invalidates locally when no Redis client is configured', async () => {
    boundary.getRedisClient.mockReturnValue(null);
    const middleware = publicCache(15_000, 15);

    const first = await runRequest(middleware, '/api/v1/events', { version: 1 });
    expect(first.next).toHaveBeenCalledTimes(1);

    await invalidatePublicCache();

    // The generation moved, so the previous entry is now unreachable.
    const after = await runRequest(middleware, '/api/v1/events', { version: 2 });
    expect(after.next).toHaveBeenCalledTimes(1);
    expect(after.json).toHaveBeenCalledWith({ version: 2 });
  });

  it('stops reading the shared generation after publishing an invalidation fails', async () => {
    // This path permanently sets module-level failure state, so run it against
    // a fresh module instance: shuffled order must not leak the flag into the
    // other cases (or inherit it from them).
    vi.resetModules();
    const fresh = await import('../../src/middlewares/publicCache');

    const incr = vi.fn().mockRejectedValue(new Error('redis down'));
    const get = vi.fn().mockResolvedValue('99');
    boundary.getRedisClient.mockReturnValue({ incr, get });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await fresh.invalidatePublicCache();

    expect(error).toHaveBeenCalledWith(
      '[cache] could not publish cache invalidation:',
      'redis down'
    );

    // The replica must keep using its local generation, not the stale shared
    // one, so it never reads Redis again after the failed publish.
    const middleware = fresh.publicCache(15_000, 15);
    const result = await runRequest(middleware, '/api/v1/events');
    expect(result.next).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
  });
});
