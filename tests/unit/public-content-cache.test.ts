import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getRedisClient: vi.fn(),
}));

vi.mock('../../src/db/redis', () => ({
  getRedisClient: mocks.getRedisClient,
}));

import { invalidatePublicCache } from '../../src/middlewares/publicCache';
import {
  getCachedUnreadNotificationCount,
  getOrLoadAnalytics,
  getOrLoadPublicContent,
  invalidateUnreadNotificationCache,
  resetPublicContentCacheForTests,
} from '../../src/services/publicContentCache';

describe('publicContentCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPublicContentCacheForTests();
    mocks.getRedisClient.mockReturnValue(null);
  });

  it('bypasses L1 in test mode without Redis and serves L1, Redis L2 and single-flight for public content', async () => {
    const loader = vi.fn().mockResolvedValue([{ id: 'c1' }]);
    await getOrLoadPublicContent('home-cards', 'active', { l1TtlMs: 30_000, redisTtlSec: 120 }, loader);
    await getOrLoadPublicContent('home-cards', 'active', { l1TtlMs: 30_000, redisTtlSec: 120 }, loader);
    expect(loader).toHaveBeenCalledTimes(2);

    const store = new Map<string, string>();
    const redis = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return 'OK';
      }),
      incr: vi.fn(async (k: string) => {
        const next = Number(store.get(k) ?? '0') + 1;
        store.set(k, String(next));
        return next;
      }),
    };
    mocks.getRedisClient.mockReturnValue(redis);

    let resolveFlight!: (v: Array<{ id: string }>) => void;
    const sfLoader = vi.fn(
      () =>
        new Promise<Array<{ id: string }>>((resolve) => {
          resolveFlight = resolve;
        })
    );
    const p1 = getOrLoadPublicContent('home-cards', 'active', { l1TtlMs: 30_000, redisTtlSec: 120 }, sfLoader);
    const p2 = getOrLoadPublicContent('home-cards', 'active', { l1TtlMs: 30_000, redisTtlSec: 120 }, sfLoader);
    await vi.waitFor(() => expect(sfLoader).toHaveBeenCalledTimes(1));
    resolveFlight([{ id: 'c1' }]);
    expect(await Promise.all([p1, p2])).toEqual([[{ id: 'c1' }], [{ id: 'c1' }]]);

    // L1 hit.
    expect(
      await getOrLoadPublicContent('home-cards', 'active', { l1TtlMs: 30_000, redisTtlSec: 120 }, sfLoader)
    ).toEqual([{ id: 'c1' }]);
    expect(sfLoader).toHaveBeenCalledTimes(1);

    // Clear L1 -> L2 Redis hit.
    resetPublicContentCacheForTests();
    expect(
      await getOrLoadPublicContent('home-cards', 'active', { l1TtlMs: 30_000, redisTtlSec: 120 }, sfLoader)
    ).toEqual([{ id: 'c1' }]);
    expect(sfLoader).toHaveBeenCalledTimes(1);

    // Shared invalidation clears L1 and bumps Redis generation.
    await invalidatePublicCache();
    sfLoader.mockResolvedValueOnce([{ id: 'c2' }]);
    expect(
      await getOrLoadPublicContent('home-cards', 'active', { l1TtlMs: 30_000, redisTtlSec: 120 }, sfLoader)
    ).toEqual([{ id: 'c2' }]);
    expect(sfLoader).toHaveBeenCalledTimes(2);
  });

  it('handles public content Redis errors, malformed JSON, and L1 eviction', async () => {
    const broken = {
      get: vi
        .fn()
        .mockResolvedValueOnce('1')
        .mockRejectedValueOnce(new Error('read fail'))
        .mockResolvedValueOnce('1')
        .mockResolvedValueOnce(JSON.stringify({ wrong: true })),
      set: vi.fn().mockRejectedValue(new Error('write fail')),
    };
    mocks.getRedisClient.mockReturnValue(broken);

    const loader = vi.fn().mockResolvedValue('ics-body');
    expect(
      await getOrLoadPublicContent('calendar-ics', 'all:fa', { l1TtlMs: 30_000, redisTtlSec: 300 }, loader)
    ).toBe('ics-body');
    expect(
      await getOrLoadPublicContent('calendar-ics', 'all:sv', { l1TtlMs: 30_000, redisTtlSec: 300 }, loader)
    ).toBe('ics-body');
    expect(loader).toHaveBeenCalledTimes(2);

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    mocks.getRedisClient.mockReturnValue(null);
    resetPublicContentCacheForTests();
    try {
      for (let i = 0; i <= 200; i += 1) {
        await getOrLoadPublicContent(
          'calendar-ics',
          `city-${i}`,
          { l1TtlMs: 30_000, redisTtlSec: 300 },
          async () => `body-${i}`
        );
      }
      const reload = vi.fn().mockResolvedValue('fresh-0');
      expect(
        await getOrLoadPublicContent('calendar-ics', 'city-0', { l1TtlMs: 30_000, redisTtlSec: 300 }, reload)
      ).toBe('fresh-0');
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('caches analytics in L1 + Redis with single-flight, explicit refresh bypass, and error fallback', async () => {
    const bypassLoader = vi.fn().mockResolvedValue({ pending: 1 });
    await getOrLoadAnalytics('community', false, bypassLoader);
    await getOrLoadAnalytics('community', false, bypassLoader);
    expect(bypassLoader).toHaveBeenCalledTimes(2);

    const store = new Map<string, string>();
    const redis = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return 'OK';
      }),
    };
    mocks.getRedisClient.mockReturnValue(redis);

    let resolveA!: (v: { pending: number }) => void;
    const loader = vi.fn(
      () =>
        new Promise<{ pending: number }>((resolve) => {
          resolveA = resolve;
        })
    );
    const a1 = getOrLoadAnalytics('community', false, loader);
    const a2 = getOrLoadAnalytics('community', false, loader);
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
    resolveA({ pending: 4 });
    expect(await Promise.all([a1, a2])).toEqual([{ pending: 4 }, { pending: 4 }]);

    // L1 hit.
    expect(await getOrLoadAnalytics('community', false, loader)).toEqual({ pending: 4 });
    expect(loader).toHaveBeenCalledTimes(1);

    // L2 Redis hit after L1 reset.
    resetPublicContentCacheForTests();
    expect(await getOrLoadAnalytics('community', false, loader)).toEqual({ pending: 4 });
    expect(loader).toHaveBeenCalledTimes(1);

    // Explicit `?refresh=1` bypasses both L1 and L2.
    loader.mockResolvedValueOnce({ pending: 9 });
    expect(await getOrLoadAnalytics('community', true, loader)).toEqual({ pending: 9 });
    expect(loader).toHaveBeenCalledTimes(2);

    // Broken Redis falls back to loader.
    resetPublicContentCacheForTests();
    mocks.getRedisClient.mockReturnValue({
      get: vi
        .fn()
        .mockRejectedValueOnce(new Error('read err'))
        .mockResolvedValueOnce(JSON.stringify({ nope: true })),
      set: vi.fn().mockRejectedValue(new Error('write err')),
    });
    const fb = vi.fn().mockResolvedValue({ pending: 0 });
    expect(await getOrLoadAnalytics('k1', false, fb)).toEqual({ pending: 0 });
    expect(await getOrLoadAnalytics('k2', false, fb)).toEqual({ pending: 0 });

    // Non-test env without Redis exercises L1-only analytics path.
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    mocks.getRedisClient.mockReturnValue(null);
    resetPublicContentCacheForTests();
    try {
      const prodLoader = vi.fn().mockResolvedValue({ pending: 7 });
      expect(await getOrLoadAnalytics('prod', false, prodLoader)).toEqual({ pending: 7 });
      expect(await getOrLoadAnalytics('prod', false, prodLoader)).toEqual({ pending: 7 });
      expect(prodLoader).toHaveBeenCalledTimes(1);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('caches and invalidates per-user unread notification counts in Redis', async () => {
    const loader = vi.fn().mockResolvedValue(5);
    expect(await getCachedUnreadNotificationCount('u1', loader)).toBe(5);
    await invalidateUnreadNotificationCache('u1');
    expect(loader).toHaveBeenCalledTimes(1);

    const store = new Map<string, string>();
    const redis = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return 'OK';
      }),
      del: vi.fn(async (keys: string[]) => {
        for (const k of keys) store.delete(k);
        return keys.length;
      }),
    };
    mocks.getRedisClient.mockReturnValue(redis);

    expect(await getCachedUnreadNotificationCount('u1', loader)).toBe(5);
    expect(await getCachedUnreadNotificationCount('u1', loader)).toBe(5);
    expect(loader).toHaveBeenCalledTimes(2);

    await invalidateUnreadNotificationCache('', '');
    expect(redis.del).not.toHaveBeenCalled();

    await invalidateUnreadNotificationCache('u1', 'u1');
    expect(redis.del).toHaveBeenCalledWith(['notif:unread:v1:u1']);

    // Corrupted cached value & Redis errors fall back safely.
    store.set('notif:unread:v1:u1', 'not-a-number');
    loader.mockResolvedValueOnce(2);
    expect(await getCachedUnreadNotificationCount('u1', loader)).toBe(2);

    mocks.getRedisClient.mockReturnValue({
      get: vi.fn().mockRejectedValue(new Error('get fail')),
      set: vi.fn().mockRejectedValue(new Error('set fail')),
      del: vi.fn().mockRejectedValue(new Error('del fail')),
    });
    loader.mockResolvedValueOnce(3);
    expect(await getCachedUnreadNotificationCount('u1', loader)).toBe(3);
    await invalidateUnreadNotificationCache('u1');
  });
});
