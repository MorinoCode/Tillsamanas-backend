import { getRedisClient } from '../db/redis';
import {
  getPublicCacheGeneration,
  onPublicCacheInvalidate,
} from '../middlewares/publicCache';

const PUBLIC_PREFIX = 'pub:v1:';
const ANALYTICS_PREFIX = 'analytics:v1:';
const NOTIF_UNREAD_PREFIX = 'notif:unread:v1:';
const L1_MAX_ENTRIES = 200;
const ANALYTICS_L1_TTL_MS = 60_000;
const ANALYTICS_REDIS_TTL_SEC = 300;
const NOTIF_UNREAD_REDIS_TTL_SEC = 60;

interface L1Entry<T> {
  expiresAt: number;
  value: T;
}

const l1Public = new Map<string, L1Entry<unknown>>();
const inFlightPublic = new Map<string, Promise<unknown>>();
const l1Analytics = new Map<string, L1Entry<unknown>>();
const inFlightAnalytics = new Map<string, Promise<unknown>>();

onPublicCacheInvalidate(() => {
  l1Public.clear();
});

function setL1<T>(store: Map<string, L1Entry<T>>, key: string, ttlMs: number, value: T): void {
  if (store.size >= L1_MAX_ENTRIES) store.clear();
  store.set(key, { expiresAt: Date.now() + ttlMs, value });
}

/**
 * Shared two-tier cache (L1 Map + L2 Redis) with single-flight coalescing
 * bound to `getPublicCacheGeneration()`. Used by public/shared resources
 * (`home-cards`, `home-members`, `calendar.ics`) for BOTH guests and members.
 */
export async function getOrLoadPublicContent<T>(
  scope: string,
  subKey: string,
  options: { l1TtlMs: number; redisTtlSec: number },
  loader: () => Promise<T>
): Promise<T> {
  const redis = getRedisClient();
  if (process.env.NODE_ENV === 'test' && !redis) {
    return loader();
  }

  const generation = await getPublicCacheGeneration();
  const key = `${PUBLIC_PREFIX}g${generation}:${scope}:${encodeURIComponent(subKey)}`;

  const l1 = l1Public.get(key) as L1Entry<T> | undefined;
  if (l1 && l1.expiresAt > Date.now()) {
    return l1.value;
  }

  const existingFlight = inFlightPublic.get(key) as Promise<T> | undefined;
  if (existingFlight) {
    return existingFlight;
  }

  const flight = (async () => {
    if (redis) {
      try {
        const cached = await redis.get(key);
        if (cached) {
          const parsed = JSON.parse(cached) as { v: T };
          if (parsed && 'v' in parsed) {
            setL1(l1Public, key, options.l1TtlMs, parsed.v);
            return parsed.v;
          }
        }
      } catch {
        // Fall through to loader on Redis read/parse failure.
      }
    }

    const fresh = await loader();
    setL1(l1Public, key, options.l1TtlMs, fresh);

    if (redis) {
      try {
        await redis.set(key, JSON.stringify({ v: fresh }), { EX: options.redisTtlSec });
      } catch {
        // Best-effort L2 write.
      }
    }
    return fresh;
  })();

  inFlightPublic.set(key, flight);
  try {
    return await flight;
  } finally {
    inFlightPublic.delete(key);
  }
}

/**
 * Two-tier cache (L1 60s + Redis 5m) with single-flight coalescing for heavy
 * moderation analytics aggregations. Supports explicit `?refresh=1` bypass.
 */
export async function getOrLoadAnalytics<T>(
  subKey: string,
  bypass: boolean,
  loader: () => Promise<T>
): Promise<T> {
  const redis = getRedisClient();
  if (process.env.NODE_ENV === 'test' && !redis) {
    return loader();
  }

  const key = `${ANALYTICS_PREFIX}${subKey}`;
  if (!bypass) {
    const l1 = l1Analytics.get(key) as L1Entry<T> | undefined;
    if (l1 && l1.expiresAt > Date.now()) {
      return l1.value;
    }

    const existingFlight = inFlightAnalytics.get(key) as Promise<T> | undefined;
    if (existingFlight) {
      return existingFlight;
    }
  }

  const flight = (async () => {
    if (!bypass && redis) {
      try {
        const cached = await redis.get(key);
        if (cached) {
          const parsed = JSON.parse(cached) as { v: T };
          if (parsed && 'v' in parsed) {
            setL1(l1Analytics, key, ANALYTICS_L1_TTL_MS, parsed.v);
            return parsed.v;
          }
        }
      } catch {
        // Fall through to Postgres on Redis failure.
      }
    }

    const fresh = await loader();
    setL1(l1Analytics, key, ANALYTICS_L1_TTL_MS, fresh);

    if (redis) {
      try {
        await redis.set(key, JSON.stringify({ v: fresh }), { EX: ANALYTICS_REDIS_TTL_SEC });
      } catch {
        // Best-effort L2 write.
      }
    }
    return fresh;
  })();

  inFlightAnalytics.set(key, flight);
  try {
    return await flight;
  } finally {
    inFlightAnalytics.delete(key);
  }
}

/** Short-TTL Redis cache for per-user unread notification badge count. */
export async function getCachedUnreadNotificationCount(
  userId: string,
  loader: () => Promise<number>
): Promise<number> {
  const redis = getRedisClient();
  const key = `${NOTIF_UNREAD_PREFIX}${userId}`;
  if (redis) {
    try {
      const cached = await redis.get(key);
      if (cached !== null) {
        const parsed = Number(cached);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
      }
    } catch {
      // Fall through to Postgres.
    }
  }

  const count = await loader();
  if (redis) {
    try {
      await redis.set(key, String(count), { EX: NOTIF_UNREAD_REDIS_TTL_SEC });
    } catch {
      // Best-effort write.
    }
  }
  return count;
}

export async function invalidateUnreadNotificationCache(...userIds: string[]): Promise<void> {
  const redis = getRedisClient();
  if (!redis) return;
  const unique = [...new Set(userIds.filter(Boolean))];
  if (unique.length === 0) return;
  try {
    await redis.del(unique.map((id) => `${NOTIF_UNREAD_PREFIX}${id}`));
  } catch {
    // Best-effort invalidation.
  }
}

export function resetPublicContentCacheForTests(): void {
  l1Public.clear();
  inFlightPublic.clear();
  l1Analytics.clear();
  inFlightAnalytics.clear();
}
