import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({ createClient: vi.fn() }));

vi.mock('redis', () => ({ createClient: redis.createClient }));

const originalUrl = process.env.REDIS_URL;

function client(overrides: Record<string, unknown> = {}) {
  return {
    on: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    quit: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    ...overrides,
  };
}

async function load() {
  vi.resetModules();
  return import('../../src/db/redis');
}

beforeEach(() => {
  delete process.env.REDIS_URL;
  redis.createClient.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  if (originalUrl === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = originalUrl;
  vi.restoreAllMocks();
});

describe('redis lifecycle', () => {
  it('stays disabled without REDIS_URL', async () => {
    const { initRedis, getRedisClient, closeRedis } = await load();
    await expect(initRedis()).resolves.toBeNull();
    expect(redis.createClient).not.toHaveBeenCalled();
    expect(getRedisClient()).toBeNull();
    await expect(closeRedis()).resolves.toBeUndefined();
  });

  it('connects once, logs errors and closes the shared client', async () => {
    process.env.REDIS_URL = 'redis://example.test:6379';
    const connected = client();
    redis.createClient.mockReturnValue(connected);
    const { initRedis, getRedisClient, closeRedis } = await load();

    await expect(initRedis()).resolves.toBe(connected);
    await expect(initRedis()).resolves.toBe(connected);
    expect(redis.createClient).toHaveBeenCalledTimes(1);
    expect(redis.createClient).toHaveBeenCalledWith({ url: 'redis://example.test:6379' });
    expect(getRedisClient()).toBe(connected);
    expect(console.log).toHaveBeenCalledWith('[redis] connected');

    const errorHandler = connected.on.mock.calls.find(
      (call: unknown[]) => call[0] === 'error'
    )?.[1];
    errorHandler(new Error('socket reset'));
    expect(console.error).toHaveBeenCalledWith('[redis] error:', 'socket reset');

    await closeRedis();
    expect(connected.quit).toHaveBeenCalled();
    expect(getRedisClient()).toBeNull();
  });

  it('refuses to boot when a configured connection fails and disconnects the half-open client', async () => {
    process.env.REDIS_URL = 'redis://example.test:6379';
    const failed = client({
      connect: vi.fn().mockRejectedValue(new Error('refused')),
    });
    redis.createClient.mockReturnValue(failed);
    const { initRedis, getRedisClient } = await load();

    await expect(initRedis()).rejects.toThrow('Redis connection failed: refused');
    expect(failed.disconnect).toHaveBeenCalled();
    expect(getRedisClient()).toBeNull();
    expect(console.error).toHaveBeenCalledWith(
      '[redis] connection failed; refusing to start without shared realtime/rate-limit state: refused'
    );
  });

  it('includes a non-Error connection failure in the boot error', async () => {
    process.env.REDIS_URL = 'redis://example.test:6379';
    const failed = client({
      connect: vi.fn().mockRejectedValue('offline'),
    });
    redis.createClient.mockReturnValue(failed);
    const { initRedis } = await load();

    await expect(initRedis()).rejects.toThrow('Redis connection failed: offline');
  });

  it('tolerates a disconnect that also fails', async () => {
    process.env.REDIS_URL = 'redis://example.test:6379';
    const failed = client({
      connect: vi.fn().mockRejectedValue(new Error('refused')),
      disconnect: vi.fn(() => {
        throw new Error('already closed');
      }),
    });
    redis.createClient.mockReturnValue(failed);
    const { initRedis } = await load();

    await expect(initRedis()).rejects.toThrow('Redis connection failed: refused');
  });

  it('falls back to disconnect when quit fails', async () => {
    process.env.REDIS_URL = 'redis://example.test:6379';
    const connected = client({
      quit: vi.fn().mockRejectedValue(new Error('quit failed')),
    });
    redis.createClient.mockReturnValue(connected);
    const { initRedis, closeRedis } = await load();

    await initRedis();
    await expect(closeRedis()).resolves.toBeUndefined();
    expect(connected.disconnect).toHaveBeenCalled();
  });

  it('tolerates quit and disconnect both failing during shutdown', async () => {
    process.env.REDIS_URL = 'redis://example.test:6379';
    const connected = client({
      quit: vi.fn().mockRejectedValue(new Error('quit failed')),
      disconnect: vi.fn(() => {
        throw new Error('already closed');
      }),
    });
    redis.createClient.mockReturnValue(connected);
    const { initRedis, closeRedis } = await load();

    await initRedis();
    await expect(closeRedis()).resolves.toBeUndefined();
  });
});
