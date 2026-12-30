import { getRedisClient } from '../db/redis';

const SESSION_PREFIX = 'sess:v1:';
const USER_INV_PREFIX = 'sess:inv:v1:';
const L1_TTL_MS = 15_000;
const REDIS_SESSION_TTL_SEC = 30;
const REDIS_INV_TTL_SEC = 60;
const L1_MAX_ENTRIES = 2000;

export interface CachedSessionSnapshot {
  userId: string;
  revokedAt: Date | null;
  lastUsedAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  expiresAt: Date;
  user: {
    deletedAt: Date | null;
    suspendedAt: Date | null;
    suspendedUntil: Date | null;
    name: string;
    age: number | null;
    city: string;
    interests: string;
  };
}

interface StoredEnvelope {
  cachedAt: number;
  session: CachedSessionSnapshot;
}

interface L1SessionEntry {
  expiresAt: number;
  cachedAt: number;
  session: CachedSessionSnapshot;
}

const l1Sessions = new Map<string, L1SessionEntry>();
const localUserInvalidatedAt = new Map<string, number>();

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toNullableDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  return toDate(value);
}

export function hydrateSessionSnapshot(raw: CachedSessionSnapshot): CachedSessionSnapshot {
  return {
    userId: raw.userId,
    revokedAt: toNullableDate(raw.revokedAt),
    lastUsedAt: toDate(raw.lastUsedAt),
    idleExpiresAt: toDate(raw.idleExpiresAt),
    absoluteExpiresAt: toDate(raw.absoluteExpiresAt),
    expiresAt: toDate(raw.expiresAt),
    user: {
      deletedAt: toNullableDate(raw.user.deletedAt),
      suspendedAt: toNullableDate(raw.user.suspendedAt),
      suspendedUntil: toNullableDate(raw.user.suspendedUntil),
      name: raw.user.name,
      age: raw.user.age,
      city: raw.user.city,
      interests: raw.user.interests,
    },
  };
}

async function getUserInvalidatedAt(userId: string): Promise<number> {
  let latest = localUserInvalidatedAt.get(userId) ?? 0;
  const redis = getRedisClient();
  if (redis) {
    try {
      const raw = await redis.get(`${USER_INV_PREFIX}${userId}`);
      const parsed = raw ? Number(raw) : 0;
      if (Number.isFinite(parsed) && parsed > latest) {
        latest = parsed;
      }
    } catch {
      // Fall back to local invalidation timestamp on Redis failure.
    }
  }
  return latest;
}

function writeL1(sessionId: string, cachedAt: number, session: CachedSessionSnapshot): void {
  if (l1Sessions.size >= L1_MAX_ENTRIES) l1Sessions.clear();
  l1Sessions.set(sessionId, {
    expiresAt: Date.now() + L1_TTL_MS,
    cachedAt,
    session,
  });
}

/**
 * Short-TTL two-tier session cache (L1 Map + L2 Redis) backed by immediate
 * active invalidation on logout, password reset, suspension, erasure and
 * profile completion.
 */
export async function getCachedSessionSnapshot(
  sessionId: string,
  userId: string,
  loader: () => Promise<CachedSessionSnapshot | null>
): Promise<CachedSessionSnapshot | null> {
  const redis = getRedisClient();
  // In unit tests without a Redis client, bypass L1 caching so per-test mocks
  // never observe stale sessions from an earlier test case.
  if (process.env.NODE_ENV === 'test' && !redis) {
    return loader();
  }

  const invalidatedAt = await getUserInvalidatedAt(userId);
  const now = Date.now();
  const l1 = l1Sessions.get(sessionId);
  if (l1 && l1.expiresAt > now && l1.cachedAt > invalidatedAt) {
    return l1.session;
  }

  if (redis) {
    try {
      const raw = await redis.get(`${SESSION_PREFIX}${sessionId}`);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredEnvelope>;
        if (
          typeof parsed.cachedAt === 'number' &&
          parsed.cachedAt > invalidatedAt &&
          parsed.session
        ) {
          const hydrated = hydrateSessionSnapshot(parsed.session);
          writeL1(sessionId, parsed.cachedAt, hydrated);
          return hydrated;
        }
      }
    } catch {
      // Fall through to Postgres on Redis read/parse error.
    }
  }

  const fresh = await loader();
  if (!fresh) return null;

  const cachedAt = Date.now();
  writeL1(sessionId, cachedAt, fresh);
  if (redis) {
    try {
      const envelope: StoredEnvelope = { cachedAt, session: fresh };
      await redis.set(`${SESSION_PREFIX}${sessionId}`, JSON.stringify(envelope), {
        EX: REDIS_SESSION_TTL_SEC,
      });
    } catch {
      // Best-effort L2 write.
    }
  }
  return fresh;
}

/** Immediately evicts one revoked or touched session from L1 and Redis. */
export async function invalidateSessionCache(sessionId: string): Promise<void> {
  if (!sessionId) return;
  l1Sessions.delete(sessionId);
  const redis = getRedisClient();
  if (!redis) return;
  try {
    await redis.del(`${SESSION_PREFIX}${sessionId}`);
  } catch {
    // Best-effort invalidation.
  }
}

/**
 * Immediately invalidates every cached session belonging to `userId` across
 * all replicas (used on logout-all, password reset, suspension, erasure and
 * profile completion).
 */
export async function invalidateUserSessionsCache(userId: string): Promise<void> {
  if (!userId) return;
  const now = Date.now();
  localUserInvalidatedAt.set(userId, now);
  for (const [sid, entry] of l1Sessions) {
    if (entry.session.userId === userId) l1Sessions.delete(sid);
  }
  const redis = getRedisClient();
  if (!redis) return;
  try {
    await redis.set(`${USER_INV_PREFIX}${userId}`, String(now), { EX: REDIS_INV_TTL_SEC });
  } catch {
    // Best-effort invalidation.
  }
}

export function resetSessionCacheForTests(): void {
  l1Sessions.clear();
  localUserInvalidatedAt.clear();
}
