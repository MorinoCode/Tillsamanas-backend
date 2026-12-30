import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getRedisClient: vi.fn(),
  sessionFindMany: vi.fn(),
}));

vi.mock('../../src/db/redis', () => ({
  getRedisClient: mocks.getRedisClient,
}));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    session: {
      findMany: mocks.sessionFindMany,
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

import {
  getCachedSessionSnapshot,
  hydrateSessionSnapshot,
  invalidateSessionCache,
  invalidateUserSessionsCache,
  resetSessionCacheForTests,
  type CachedSessionSnapshot,
} from '../../src/services/sessionCache';
import { batchCheckActiveSessions } from '../../src/middlewares/auth';

function makeSnapshot(overrides: Partial<CachedSessionSnapshot> = {}): CachedSessionSnapshot {
  const now = Date.now();
  return {
    userId: 'u1',
    revokedAt: null,
    lastUsedAt: new Date(now),
    idleExpiresAt: new Date(now + 3600_000),
    absoluteExpiresAt: new Date(now + 86_400_000),
    expiresAt: new Date(now + 3600_000),
    user: {
      deletedAt: null,
      suspendedAt: null,
      suspendedUntil: null,
      name: 'Aria',
      age: 28,
      city: 'Stockholm',
      interests: 'fika,music',
    },
    ...overrides,
  };
}

describe('sessionCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSessionCacheForTests();
    mocks.getRedisClient.mockReturnValue(null);
  });

  it('hydrates Date and nullable Date fields restored from Redis JSON', () => {
    const raw = JSON.parse(
      JSON.stringify(
        makeSnapshot({
          revokedAt: new Date('2027-01-01T00:00:00.000Z'),
          user: {
            deletedAt: new Date('2027-01-02T00:00:00.000Z'),
            suspendedAt: new Date('2027-01-03T00:00:00.000Z'),
            suspendedUntil: new Date('2027-01-04T00:00:00.000Z'),
            name: 'Aria',
            age: 28,
            city: 'Stockholm',
            interests: 'fika',
          },
        })
      )
    ) as CachedSessionSnapshot;
    const hydrated = hydrateSessionSnapshot(raw);
    expect(hydrated.revokedAt).toBeInstanceOf(Date);
    expect(hydrated.lastUsedAt).toBeInstanceOf(Date);
    expect(hydrated.user.deletedAt).toBeInstanceOf(Date);
    expect(hydrated.user.suspendedAt).toBeInstanceOf(Date);
    expect(hydrated.user.suspendedUntil).toBeInstanceOf(Date);

    const direct = hydrateSessionSnapshot(makeSnapshot());
    expect(direct.revokedAt).toBeNull();
    expect(direct.user.deletedAt).toBeNull();
  });

  it('bypasses L1 in test mode when Redis is absent and caches across L1 + Redis when configured', async () => {
    const loader = vi.fn().mockResolvedValue(makeSnapshot());
    await getCachedSessionSnapshot('s1', 'u1', loader);
    await getCachedSessionSnapshot('s1', 'u1', loader);
    expect(loader).toHaveBeenCalledTimes(2);

    const store = new Map<string, string>();
    const redis = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
        return 'OK';
      }),
      del: vi.fn(async (k: string) => {
        store.delete(k);
        return 1;
      }),
    };
    mocks.getRedisClient.mockReturnValue(redis);
    loader.mockClear();

    // Miss -> writes L1 + Redis.
    const first = await getCachedSessionSnapshot('s1', 'u1', loader);
    expect(first?.userId).toBe('u1');
    expect(loader).toHaveBeenCalledTimes(1);

    // L1 hit.
    const second = await getCachedSessionSnapshot('s1', 'u1', loader);
    expect(second?.userId).toBe('u1');
    expect(loader).toHaveBeenCalledTimes(1);

    // Clear L1 -> L2 Redis hit with hydrated Dates.
    resetSessionCacheForTests();
    const third = await getCachedSessionSnapshot('s1', 'u1', loader);
    expect(third?.expiresAt).toBeInstanceOf(Date);
    expect(loader).toHaveBeenCalledTimes(1);

    // Invalidate one session -> next load misses.
    await invalidateSessionCache('s1');
    await invalidateSessionCache('');
    await getCachedSessionSnapshot('s1', 'u1', loader);
    expect(loader).toHaveBeenCalledTimes(2);

    // Also add a second user's L1 entry so user invalidation leaves other users untouched.
    await getCachedSessionSnapshot('s-other', 'u2', async () => makeSnapshot({ userId: 'u2' }));

    // Invalidate all sessions for u1 -> forces reload even if Redis still holds old entry.
    await invalidateUserSessionsCache('u1');
    await invalidateUserSessionsCache('');
    await getCachedSessionSnapshot('s1', 'u1', loader);
    expect(loader).toHaveBeenCalledTimes(3);

    // Null loader result is never cached.
    const nullLoader = vi.fn().mockResolvedValue(null);
    expect(await getCachedSessionSnapshot('s-missing', 'u1', nullLoader)).toBeNull();
    expect(await getCachedSessionSnapshot('s-missing', 'u1', nullLoader)).toBeNull();
    expect(nullLoader).toHaveBeenCalledTimes(2);
  });

  it('handles Redis failures, corrupted payloads, and L1 max-entries eviction cleanly', async () => {
    const brokenRedis = {
      get: vi
        .fn()
        .mockRejectedValueOnce(new Error('inv read fail'))
        .mockRejectedValueOnce(new Error('sess read fail'))
        .mockResolvedValueOnce(String(Date.now() + 10_000)) // newer remote invalidation
        .mockResolvedValueOnce(JSON.stringify({ cachedAt: 1, session: makeSnapshot() })),
      set: vi.fn().mockRejectedValue(new Error('write fail')),
      del: vi.fn().mockRejectedValue(new Error('del fail')),
    };
    mocks.getRedisClient.mockReturnValue(brokenRedis);

    const loader = vi.fn().mockResolvedValue(makeSnapshot());
    expect((await getCachedSessionSnapshot('s-err', 'u1', loader))?.userId).toBe('u1');
    expect((await getCachedSessionSnapshot('s-stale', 'u1', loader))?.userId).toBe('u1');
    await invalidateSessionCache('s-err');
    await invalidateUserSessionsCache('u1');
    expect(loader).toHaveBeenCalledTimes(2);

    // Exercise L1-only eviction when Redis is absent in production mode.
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    mocks.getRedisClient.mockReturnValue(null);
    resetSessionCacheForTests();
    try {
      for (let i = 0; i <= 2000; i += 1) {
        await getCachedSessionSnapshot(`sid-${i}`, 'u-prod', async () => makeSnapshot());
      }
      await invalidateSessionCache('sid-2000');
      await invalidateUserSessionsCache('u-prod');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});

describe('batchCheckActiveSessions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('validates many socket sessions in one batched query and filters invalid/expired states', async () => {
    expect(await batchCheckActiveSessions([])).toEqual(new Set());
    expect(mocks.sessionFindMany).not.toHaveBeenCalled();

    const now = Date.now();
    const valid = {
      id: 's-ok',
      userId: 'u1',
      revokedAt: null,
      idleExpiresAt: new Date(now + 60_000),
      absoluteExpiresAt: new Date(now + 60_000),
      expiresAt: new Date(now + 60_000),
      user: { deletedAt: null, suspendedAt: null, suspendedUntil: null },
    };
    mocks.sessionFindMany.mockResolvedValueOnce([
      valid,
      { ...valid, id: 's-wrong-user', userId: 'other' },
      { ...valid, id: 's-deleted', user: { deletedAt: new Date(), suspendedAt: null, suspendedUntil: null } },
      { ...valid, id: 's-suspended', user: { deletedAt: null, suspendedAt: new Date(), suspendedUntil: null } },
      { ...valid, id: 's-revoked', revokedAt: new Date() },
      { ...valid, id: 's-exp', expiresAt: new Date(now - 1000) },
      { ...valid, id: 's-idle', idleExpiresAt: new Date(now - 1000) },
      { ...valid, id: 's-abs', absoluteExpiresAt: new Date(now - 1000) },
    ]);

    const active = await batchCheckActiveSessions([
      { userId: 'u1', sid: 's-ok' },
      { userId: 'u1', sid: 's-missing' },
      { userId: 'u1', sid: 's-wrong-user' },
      { userId: 'u1', sid: 's-deleted' },
      { userId: 'u1', sid: 's-suspended' },
      { userId: 'u1', sid: 's-revoked' },
      { userId: 'u1', sid: 's-exp' },
      { userId: 'u1', sid: 's-idle' },
      { userId: 'u1', sid: 's-abs' },
    ]);

    expect(mocks.sessionFindMany).toHaveBeenCalledTimes(1);
    expect([...active]).toEqual(['s-ok']);
  });
});
