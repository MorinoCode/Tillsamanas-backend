import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, resetPrisma } from '../controllers/support/prisma';

const redisState = vi.hoisted(() => ({
  client: null as null | {
    get: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
    incr: ReturnType<typeof vi.fn>;
  },
}));

vi.mock('../../src/db/redis', () => ({
  getRedisClient: () => redisState.client,
}));

vi.mock('../../src/db/prisma', async () => {
  const support = await import('../controllers/support/prisma');
  return { prisma: support.prismaMock };
});

import {
  buildNearbyBucketKey,
  citiesWithinRadius,
  compareNearbyCandidates,
  decodeNearbyCursor,
  encodeNearbyCursor,
  getBlockedIdsForViewer,
  getOrLoadNearbyBucket,
  haversineKm,
  invalidateNearbyCache,
  invalidateUserBlocksCache,
  isAfterNearbyCursor,
  resetNearbyCacheForTests,
  type NearbyCandidate,
} from '../../src/services/nearbyCache';
import { discoveryMethods } from '../../src/modules/users/users.discovery.controller';

function makeCandidate(overrides: Partial<NearbyCandidate> = {}): NearbyCandidate {
  return {
    id: 'u1',
    name: 'Sara',
    age: 28,
    isVerified: true,
    avatarUrl: '/a.png',
    photos: '[]',
    city: 'Stockholm',
    languages: 'FA,SV',
    bio: 'Hi',
    interests: 'Coffee',
    isHosting: false,
    distanceKm: 0,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeRes() {
  const headers: Record<string, string> = {};
  const res: any = { statusCode: 200, body: null, headers };
  res.setHeader = (k: string, v: string) => {
    headers[k.toLowerCase()] = v;
  };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  return res;
}

describe('nearbyCache service & discovery cursor/Redis engine', () => {
  const origNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    resetPrisma();
    resetNearbyCacheForTests();
    redisState.client = null;
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env.NODE_ENV = origNodeEnv;
  });

  it('computes haversine distances and Swedish city radius matches in pure JS', () => {
    expect(haversineKm(59.3293, 18.0686, 59.3293, 18.0686)).toBe(0);
    const aroundStockholm = citiesWithinRadius(59.3293, 18.0686, 50);
    expect(aroundStockholm.map((c) => c.name)).toContain('Stockholm');
    expect(aroundStockholm.map((c) => c.name)).toContain('Södertälje');
    expect(aroundStockholm[0].distanceKm).toBe(0);

    const onlyStockholm = citiesWithinRadius(59.3293, 18.0686, 50, 'stockholm');
    expect(onlyStockholm).toHaveLength(1);
    expect(onlyStockholm[0].name).toBe('Stockholm');

    const allCities = citiesWithinRadius(59.3293, 18.0686, 50, 'All');
    expect(allCities.length).toBeGreaterThanOrEqual(2);

    const none = citiesWithinRadius(0, 0, 50);
    expect(none).toEqual([]);

    // Midpoint between Stockholm and Uppsala exercises the equal-distance name tie-breaker
    const mid = citiesWithinRadius((59.3293 + 59.8586) / 2, (18.0686 + 17.6389) / 2, 100);
    expect(mid.map((c) => c.name)).toContain('Stockholm');
    expect(mid.map((c) => c.name)).toContain('Uppsala');
  });

  it('orders candidates fairly and handles cursor encode/decode/comparison across all branches', () => {
    const a = makeCandidate({ id: 'a', distanceKm: 0, isVerified: true, updatedAtMs: 200 });
    const b = makeCandidate({ id: 'b', distanceKm: 0, isVerified: true, updatedAtMs: 100 });
    const c = makeCandidate({ id: 'c', distanceKm: 0, isVerified: false, updatedAtMs: 300 });
    const d = makeCandidate({ id: 'd', distanceKm: 0, isVerified: false, updatedAtMs: 300 });
    const e = makeCandidate({ id: 'e', distanceKm: 29.4, isVerified: true, updatedAtMs: 500 });

    expect(compareNearbyCandidates(a, c)).toBeLessThan(0);
    expect(compareNearbyCandidates(c, a)).toBeGreaterThan(0);
    const sorted = [e, d, c, b, a].sort(compareNearbyCandidates);
    expect(sorted.map((x) => x.id)).toEqual(['a', 'b', 'c', 'd', 'e']);

    const curA = decodeNearbyCursor(encodeNearbyCursor(a))!;
    expect(curA).toEqual({ d: 0, v: 1, u: 200, i: 'a' });
    expect(isAfterNearbyCursor(a, curA)).toBe(false);
    expect(isAfterNearbyCursor(b, curA)).toBe(true);
    expect(isAfterNearbyCursor(c, curA)).toBe(true);
    expect(isAfterNearbyCursor(e, curA)).toBe(true);

    const curC = decodeNearbyCursor(encodeNearbyCursor(c))!;
    expect(curC.v).toBe(0);
    expect(isAfterNearbyCursor(d, curC)).toBe(true);
    expect(isAfterNearbyCursor(b, curC)).toBe(false);

    // Invalid cursor shapes
    expect(decodeNearbyCursor('')).toBeNull();
    expect(decodeNearbyCursor('x'.repeat(257))).toBeNull();
    expect(decodeNearbyCursor('not-valid-json!')).toBeNull();
    expect(
      decodeNearbyCursor(Buffer.from(JSON.stringify({ d: 'bad', v: 1, u: 1, i: 'x' })).toString('base64url'))
    ).toBeNull();
    expect(
      decodeNearbyCursor(Buffer.from(JSON.stringify({ d: 0, v: 2, u: 1, i: 'x' })).toString('base64url'))
    ).toBeNull();
  });

  it('uses L1 + Redis L2 bucket cache, single-flight coalescing, and generation invalidation', async () => {
    const store = new Map<string, string>();
    redisState.client = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return 'OK';
      }),
      del: vi.fn(async (keys: string[]) => {
        for (const k of keys) store.delete(k);
        return keys.length;
      }),
      incr: vi.fn(async (k: string) => {
        const next = Number(store.get(k) ?? '0') + 1;
        store.set(k, String(next));
        return next;
      }),
    };

    const params = {
      lat: 59.3293,
      lng: 18.0686,
      radiusKm: 50,
      cityFilter: '',
      goingOnly: false,
      viewerIsTestAccount: false,
    };

    // Single-flight: 2 concurrent callers trigger only 1 loader call
    let resolveLoader!: (items: NearbyCandidate[]) => void;
    const loader = vi.fn(
      () =>
        new Promise<NearbyCandidate[]>((resolve) => {
          resolveLoader = resolve;
        })
    );
    const p1 = getOrLoadNearbyBucket(params, loader);
    const p2 = getOrLoadNearbyBucket(params, loader);
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
    resolveLoader([makeCandidate({ id: 'u9' })]);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toHaveLength(1);
    expect(r2).toHaveLength(1);
    expect(redisState.client.set).toHaveBeenCalledTimes(1);

    // L1 hit skips loader and Redis
    const r3 = await getOrLoadNearbyBucket(params, loader);
    expect(r3[0].id).toBe('u9');
    expect(loader).toHaveBeenCalledTimes(1);

    // Clear L1 only -> L2 Redis hit repopulates L1 without calling loader
    const savedRedisEntries = new Map(store);
    resetNearbyCacheForTests();
    for (const [k, v] of savedRedisEntries) store.set(k, v);
    const r4 = await getOrLoadNearbyBucket(params, loader);
    expect(r4[0].id).toBe('u9');
    expect(loader).toHaveBeenCalledTimes(1);

    // Non-array JSON in Redis falls through cleanly to loader
    const key0 = buildNearbyBucketKey({ ...params, generation: 0 });
    resetNearbyCacheForTests();
    store.set(key0, JSON.stringify({ not: 'an-array' }));
    loader.mockResolvedValueOnce([makeCandidate({ id: 'u10' })]);
    const r5 = await getOrLoadNearbyBucket(params, loader);
    expect(r5[0].id).toBe('u10');

    // Invalidation increments Redis generation and forces fresh load
    await invalidateNearbyCache();
    expect(redisState.client.incr).toHaveBeenCalledWith('nearby:cache:generation');
    loader.mockResolvedValueOnce([makeCandidate({ id: 'u11' })]);
    const r6 = await getOrLoadNearbyBucket(params, loader);
    expect(r6[0].id).toBe('u11');

    // Redis errors during get/set/incr degrade gracefully without throwing
    // First test currentGeneration() catch while sharedInvalidationFailed is still false
    redisState.client.get.mockRejectedValueOnce(new Error('gen read down'));
    redisState.client.get.mockRejectedValueOnce(new Error('bucket read down'));
    loader.mockResolvedValueOnce([makeCandidate({ id: 'u11b' })]);
    const rGenFail = await getOrLoadNearbyBucket(
      { ...params, cityFilter: 'Stockholm', goingOnly: true, viewerIsTestAccount: true },
      loader
    );
    expect(rGenFail[0].id).toBe('u11b');

    // Expired L1 entry reloads cleanly when L2 is also evicted
    store.clear();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    loader.mockResolvedValueOnce([makeCandidate({ id: 'u11c' })]);
    const rExpired = await getOrLoadNearbyBucket(
      { ...params, cityFilter: 'Stockholm', goingOnly: true, viewerIsTestAccount: true },
      loader
    );
    expect(rExpired[0].id).toBe('u11c');
    nowSpy.mockRestore();

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    redisState.client.get.mockRejectedValue(new Error('redis down'));
    redisState.client.set.mockRejectedValue(new Error('redis down'));
    redisState.client.incr.mockRejectedValue(new Error('redis down'));
    await invalidateNearbyCache();
    expect(errSpy).toHaveBeenCalled();
    loader.mockResolvedValueOnce([makeCandidate({ id: 'u12' })]);
    const r7 = await getOrLoadNearbyBucket(params, loader);
    expect(r7[0].id).toBe('u12');
    errSpy.mockRestore();

    // Non-test mode without Redis still uses L1 cache & evicts cleanly at capacity
    process.env.NODE_ENV = 'production';
    redisState.client = null;
    await invalidateNearbyCache();
    resetNearbyCacheForTests();
    for (let i = 0; i < 201; i += 1) {
      await getOrLoadNearbyBucket(
        { ...params, radiusKm: 10 + i },
        async () => [makeCandidate({ id: `u-${i}` })]
      );
    }
    // Fill L1 to exact L1_MAX_ENTRIES (200) so the next Redis L2 hit triggers L1 eviction
    resetNearbyCacheForTests();
    for (let i = 0; i < 200; i += 1) {
      await getOrLoadNearbyBucket(
        { ...params, radiusKm: 10 + i },
        async () => [makeCandidate({ id: `u-${i}` })]
      );
    }
    // Also exercise L1 eviction on Redis L2 hit path
    redisState.client = {
      get: vi.fn(async (k: string) =>
        k === 'nearby:cache:generation' ? 'bad-number' : JSON.stringify([makeCandidate({ id: 'u-redis' })])
      ),
      set: vi.fn(async () => 'OK'),
      del: vi.fn(async () => 1),
      incr: vi.fn(async () => 1),
    };
    const r8 = await getOrLoadNearbyBucket({ ...params, radiusKm: 499 }, loader);
    expect(r8[0].id).toBe('u-redis');
  });

  it('caches and invalidates per-viewer block sets in Redis with graceful fallback', async () => {
    const store = new Map<string, string>();
    redisState.client = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return 'OK';
      }),
      del: vi.fn(async (keys: string[]) => {
        for (const k of keys) store.delete(k);
        return keys.length;
      }),
      incr: vi.fn(async () => 1),
    };

    prismaMock.block.findMany.mockResolvedValueOnce([
      { blockerId: 'u1', blockedId: 'u2' },
      { blockerId: 'u3', blockedId: 'u1' },
    ]);
    const set1 = await getBlockedIdsForViewer('u1');
    expect([...set1].sort()).toEqual(['u2', 'u3']);
    expect(redisState.client.set).toHaveBeenCalledTimes(1);

    // Second call hits Redis cache without Prisma
    const set2 = await getBlockedIdsForViewer('u1');
    expect([...set2].sort()).toEqual(['u2', 'u3']);
    expect(prismaMock.block.findMany).toHaveBeenCalledTimes(1);

    // Invalidation clears cache (and skips empty list cleanly)
    await invalidateUserBlocksCache();
    await invalidateUserBlocksCache('u1', 'u2');
    expect(redisState.client.del).toHaveBeenCalledWith(['blocks:v1:u1', 'blocks:v1:u2']);

    // Corrupt JSON / Redis failure falls back to Postgres safely
    store.set('blocks:v1:u1', '{"bad":true}');
    prismaMock.block.findMany.mockResolvedValueOnce([]);
    expect((await getBlockedIdsForViewer('u1')).size).toBe(0);

    redisState.client.get.mockRejectedValueOnce(new Error('down'));
    redisState.client.set.mockRejectedValueOnce(new Error('down'));
    redisState.client.del.mockRejectedValueOnce(new Error('down'));
    prismaMock.block.findMany.mockResolvedValueOnce([]);
    expect((await getBlockedIdsForViewer('u1')).size).toBe(0);
    await invalidateUserBlocksCache('u1');

    // No Redis client -> no-op invalidation
    redisState.client = null;
    await invalidateUserBlocksCache('u1');
  });

  it('handles invalid cursor 400, out-of-Sweden empty city short-circuit, and cursor page 2 in getNearby', async () => {
    const resInvalid = makeRes();
    await discoveryMethods.getNearby(
      { user: { id: 'u1' }, query: { cursor: '!!!bad!!!' } } as any,
      resInvalid,
      vi.fn()
    );
    expect(resInvalid.statusCode).toBe(400);

    // Origin in Antarctica -> 0 Swedish cities within 50km -> short-circuits with 0 user.findMany queries
    prismaMock.user.findUnique.mockResolvedValueOnce({
      latitude: -80,
      longitude: 0,
      email: 'u1@example.com',
    });
    prismaMock.block.findMany.mockResolvedValueOnce([]);
    const resEmpty = makeRes();
    await discoveryMethods.getNearby(
      { user: { id: 'u1' }, query: {} } as any,
      resEmpty,
      vi.fn()
    );
    expect(resEmpty.statusCode).toBe(200);
    expect(resEmpty.body.data).toEqual([]);
    expect(prismaMock.user.findMany).not.toHaveBeenCalled();

    // Keyset cursor pagination across 2 pages
    const pageCandidates = [
      {
        id: 'u2',
        name: 'A',
        age: 29,
        isVerified: true,
        avatarUrl: '/a.png',
        photos: '[]',
        city: 'Stockholm',
        languages: 'FA',
        bio: '',
        interests: 'fika',
        isHosting: false,
        updatedAt: new Date('2026-12-29T12:00:00Z'),
      },
      {
        id: 'u3',
        name: 'B',
        age: 28,
        isVerified: false,
        avatarUrl: '/b.png',
        photos: '[]',
        city: 'UnknownCityFallback',
        languages: 'SV',
        bio: '',
        interests: 'fika',
        isHosting: false,
        updatedAt: 'not-a-date' as unknown as Date,
      },
    ];
    prismaMock.user.findUnique.mockResolvedValue({
      latitude: 59.3293,
      longitude: 18.0686,
      email: 'u1@example.com',
    });
    prismaMock.block.findMany.mockResolvedValue([]);
    prismaMock.user.findMany.mockResolvedValue(pageCandidates);
    prismaMock.eventAttendee.groupBy.mockResolvedValue([]);

    const page1 = makeRes();
    await discoveryMethods.getNearby(
      { user: { id: 'u1' }, query: { limit: '1' } } as any,
      page1,
      vi.fn()
    );
    expect(page1.body.hasMore).toBe(true);
    expect(page1.body.data.map((u: any) => u.id)).toEqual(['u2']);

    const page2 = makeRes();
    await discoveryMethods.getNearby(
      { user: { id: 'u1' }, query: { limit: '1', cursor: page1.body.nextCursor } } as any,
      page2,
      vi.fn()
    );
    expect(page2.body.hasMore).toBe(false);
    expect(page2.body.nextCursor).toBeNull();
    expect(page2.body.data.map((u: any) => u.id)).toEqual(['u3']);
  });
});
