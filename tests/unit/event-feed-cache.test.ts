import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getRedisClient: vi.fn(),
}));

vi.mock('../../src/db/redis', () => ({
  getRedisClient: mocks.getRedisClient,
}));

import {
  invalidatePublicCache,
  onPublicCacheInvalidate,
} from '../../src/middlewares/publicCache';
import {
  buildEventDetailCacheKey,
  buildEventFeedCacheKey,
  getOrLoadEventDetail,
  getOrLoadEventFeedPage,
  hydrateCachedEventRow,
  resetEventCacheForTests,
  type CachedEventRow,
} from '../../src/services/eventFeedCache';

function makeRow(overrides: Partial<CachedEventRow> = {}): CachedEventRow {
  const now = new Date('2027-01-10T12:00:00.000Z');
  return {
    id: 'e1',
    title: 'Stockholm Fika',
    persianTitle: 'فیکا استکهلم',
    category: 'CAFE',
    startsAt: now,
    endsAt: new Date('2027-01-10T14:00:00.000Z'),
    city: 'Stockholm',
    venue: 'Södermalm',
    priceSEK: 0,
    isFree: true,
    imageUrl: '/fika.png',
    spotsLeft: 10,
    description: 'Come for coffee',
    createdAt: now,
    updatedAt: now,
    cancelledAt: null,
    cancelledReason: null,
    hiddenAt: null,
    isDemo: false,
    hostId: 'host-1',
    joinPolicy: 'OPEN',
    publicArea: 'Södermalm',
    privateVenue: null,
    privateVenueHistory: [],
    privateDetails: null,
    swishNumber: null,
    swishRecipient: null,
    latitude: 59.33,
    longitude: 18.06,
    host: {
      name: 'Host',
      avatarUrl: '/h.png',
      isVerified: true,
      deletedAt: null,
    },
    _count: { attendees: 2 },
    ...overrides,
  };
}

describe('eventFeedCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetEventCacheForTests();
    mocks.getRedisClient.mockReturnValue(null);
  });

  it('normalizes canonical feed and detail cache keys', () => {
    expect(
      buildEventFeedCacheKey(3, {
        scope: 'upcoming',
        city: 'All',
        category: 'all',
        when: null,
        free: false,
        q: '  Fika  ',
        limit: 24,
      })
    ).toBe('events:feed:v1:g3:supcoming:call:kALL:wany:f0:l24:qfika:cur');

    expect(
      buildEventFeedCacheKey(3, {
        scope: 'past',
        city: 'Stockholm',
        category: 'culture',
        when: 'weekend',
        free: true,
        q: '',
        cursor: '2027-01-10T12:00:00.000Z|e1',
        limit: 50,
      })
    ).toBe(
      'events:feed:v1:g3:spast:cstockholm:kCULTURE:wweekend:f1:l50:q:cur2027-01-10T12%3A00%3A00.000Z%7Ce1'
    );

    expect(buildEventDetailCacheKey(4, 'ev/1')).toBe('events:detail:v1:g4:ev%2F1');
  });

  it('hydrates ISO timestamp strings restored from Redis JSON back into Date instances', () => {
    const raw = JSON.parse(
      JSON.stringify(
        makeRow({
          cancelledAt: new Date('2027-01-09T10:00:00.000Z'),
          hiddenAt: new Date('2027-01-09T11:00:00.000Z'),
          host: {
            name: 'Host',
            avatarUrl: '/h.png',
            isVerified: true,
            deletedAt: new Date('2027-01-08T00:00:00.000Z'),
          },
        })
      )
    ) as CachedEventRow;

    const hydrated = hydrateCachedEventRow(raw);
    expect(hydrated.startsAt).toBeInstanceOf(Date);
    expect(hydrated.endsAt).toBeInstanceOf(Date);
    expect(hydrated.createdAt).toBeInstanceOf(Date);
    expect(hydrated.updatedAt).toBeInstanceOf(Date);
    expect(hydrated.cancelledAt).toBeInstanceOf(Date);
    expect(hydrated.hiddenAt).toBeInstanceOf(Date);
    expect(hydrated.host.deletedAt).toBeInstanceOf(Date);

    // Passing existing Date instances and null timestamps preserves them cleanly.
    const direct = hydrateCachedEventRow(makeRow({ endsAt: null }));
    expect(direct.startsAt).toBeInstanceOf(Date);
    expect(direct.endsAt).toBeNull();
    expect(direct.cancelledAt).toBeNull();
    expect(direct.hiddenAt).toBeNull();
    expect(direct.host.deletedAt).toBeNull();
  });

  it('bypasses L1 in test mode when Redis is absent', async () => {
    const loader = vi.fn().mockResolvedValue([makeRow()]);
    const params = { scope: 'upcoming' as const, when: null, free: false, q: '', limit: 24 };

    await getOrLoadEventFeedPage(params, loader);
    await getOrLoadEventFeedPage(params, loader);
    expect(loader).toHaveBeenCalledTimes(2);

    const detailLoader = vi.fn().mockResolvedValue(makeRow());
    await getOrLoadEventDetail('e1', detailLoader);
    await getOrLoadEventDetail('e1', detailLoader);
    expect(detailLoader).toHaveBeenCalledTimes(2);
  });

  it('serves feed pages from L1, L2 Redis, coalesces single-flight calls, and invalidates via invalidatePublicCache', async () => {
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

    let resolveFirst!: (rows: CachedEventRow[]) => void;
    const loader = vi.fn(
      () =>
        new Promise<CachedEventRow[]>((resolve) => {
          resolveFirst = resolve;
        })
    );
    const params = { scope: 'upcoming' as const, city: 'Stockholm', when: null, free: false, q: '', limit: 24 };

    // Two concurrent requests coalesce into one DB load.
    const p1 = getOrLoadEventFeedPage(params, loader);
    const p2 = getOrLoadEventFeedPage(params, loader);
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
    resolveFirst([makeRow()]);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toHaveLength(1);
    expect(r2).toHaveLength(1);
    expect(redis.set).toHaveBeenCalledTimes(1);

    // Repeat request hits L1 without Redis or DB.
    const r3 = await getOrLoadEventFeedPage(params, loader);
    expect(r3[0].id).toBe('e1');
    expect(loader).toHaveBeenCalledTimes(1);

    // Clearing L1 hits Redis L2 and hydrates Date instances.
    resetEventCacheForTests();
    const r4 = await getOrLoadEventFeedPage(params, loader);
    expect(r4[0].startsAt).toBeInstanceOf(Date);
    expect(loader).toHaveBeenCalledTimes(1);

    // Shared invalidation clears L1 and bumps Redis generation so next read misses.
    await invalidatePublicCache();
    loader.mockResolvedValueOnce([makeRow({ id: 'e2' })]);
    const r5 = await getOrLoadEventFeedPage(params, loader);
    expect(r5[0].id).toBe('e2');
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('handles Redis read/parse/write failures, non-array payloads, and L1 eviction cleanly for feed cache', async () => {
    const redis = {
      get: vi
        .fn()
        .mockResolvedValueOnce('1') // gen
        .mockRejectedValueOnce(new Error('redis read fail'))
        .mockResolvedValueOnce('1') // gen
        .mockResolvedValueOnce(JSON.stringify({ notAnArray: true })),
      set: vi.fn().mockRejectedValue(new Error('redis write fail')),
    };
    mocks.getRedisClient.mockReturnValue(redis);

    const loader = vi.fn().mockResolvedValue([makeRow()]);
    const p1 = { scope: 'upcoming' as const, when: null, free: false, q: 'a', limit: 24 };
    const r1 = await getOrLoadEventFeedPage(p1, loader);
    expect(r1).toHaveLength(1);

    const p2 = { scope: 'upcoming' as const, when: null, free: false, q: 'b', limit: 24 };
    const r2 = await getOrLoadEventFeedPage(p2, loader);
    expect(r2).toHaveLength(1);
    expect(loader).toHaveBeenCalledTimes(2);

    // Trigger L1 max-entries eviction without Redis (temporarily non-test env).
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    mocks.getRedisClient.mockReturnValue(null);
    try {
      for (let i = 0; i <= 300; i += 1) {
        await getOrLoadEventFeedPage(
          { scope: 'upcoming', when: null, free: false, q: `q-${i}`, limit: 24 },
          async () => [makeRow({ id: `e-${i}` })]
        );
      }
      const reload = vi.fn().mockResolvedValue([makeRow({ id: 'reloaded' })]);
      const res = await getOrLoadEventFeedPage(
        { scope: 'upcoming', when: null, free: false, q: 'q-0', limit: 24 },
        reload
      );
      expect(res[0].id).toBe('reloaded');
      expect(reload).toHaveBeenCalledTimes(1);

      // Exercise detail L1 cache path without Redis in production mode as well.
      const detailLoader = vi.fn().mockResolvedValue(makeRow({ id: 'detail-l1' }));
      expect((await getOrLoadEventDetail('detail-l1', detailLoader))?.id).toBe('detail-l1');
      expect((await getOrLoadEventDetail('detail-l1', detailLoader))?.id).toBe('detail-l1');
      expect(detailLoader).toHaveBeenCalledTimes(1);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('caches event details (including null misses), coalesces single-flight, and handles Redis failures', async () => {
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

    let resolveDetail!: (row: CachedEventRow | null) => void;
    const loader = vi.fn(
      () =>
        new Promise<CachedEventRow | null>((resolve) => {
          resolveDetail = resolve;
        })
    );

    const p1 = getOrLoadEventDetail('e1', loader);
    const p2 = getOrLoadEventDetail('e1', loader);
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
    resolveDetail(makeRow());
    const [d1, d2] = await Promise.all([p1, p2]);
    expect(d1?.id).toBe('e1');
    expect(d2?.id).toBe('e1');

    // L1 hit.
    expect((await getOrLoadEventDetail('e1', loader))?.id).toBe('e1');
    expect(loader).toHaveBeenCalledTimes(1);

    // Redis L2 hit after clearing L1.
    resetEventCacheForTests();
    const d3 = await getOrLoadEventDetail('e1', loader);
    expect(d3?.startsAt).toBeInstanceOf(Date);
    expect(loader).toHaveBeenCalledTimes(1);

    // Null miss cached in Redis and restored as null.
    const missLoader = vi.fn().mockResolvedValue(null);
    expect(await getOrLoadEventDetail('missing', missLoader)).toBeNull();
    resetEventCacheForTests();
    expect(await getOrLoadEventDetail('missing', missLoader)).toBeNull();
    expect(missLoader).toHaveBeenCalledTimes(1);

    // Corrupted Redis payload + Redis error fall through cleanly.
    const brokenRedis = {
      get: vi
        .fn()
        .mockResolvedValueOnce('1')
        .mockResolvedValueOnce(JSON.stringify({ invalid: true }))
        .mockResolvedValueOnce('1')
        .mockRejectedValueOnce(new Error('boom')),
      set: vi.fn().mockRejectedValue(new Error('write boom')),
    };
    mocks.getRedisClient.mockReturnValue(brokenRedis);
    resetEventCacheForTests();
    const fallbackLoader = vi.fn().mockResolvedValue(makeRow({ id: 'fallback' }));
    expect((await getOrLoadEventDetail('e-bad', fallbackLoader))?.id).toBe('fallback');
    expect((await getOrLoadEventDetail('e-err', fallbackLoader))?.id).toBe('fallback');
    expect(fallbackLoader).toHaveBeenCalledTimes(2);
  });

  it('supports registering and unregistering public cache invalidation listeners', async () => {
    const spy = vi.fn();
    const unsubscribe = onPublicCacheInvalidate(spy);
    await invalidatePublicCache();
    expect(spy).toHaveBeenCalledTimes(1);
    unsubscribe();
    await invalidatePublicCache();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
