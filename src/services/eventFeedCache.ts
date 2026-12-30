import { getRedisClient } from '../db/redis';
import {
  getPublicCacheGeneration,
  onPublicCacheInvalidate,
} from '../middlewares/publicCache';

const FEED_PREFIX = 'events:feed:v1:';
const DETAIL_PREFIX = 'events:detail:v1:';
const L1_TTL_MS = 15_000;
const REDIS_FEED_TTL_SEC = 60;
const REDIS_DETAIL_TTL_SEC = 60;
const L1_MAX_ENTRIES = 300;

export interface CachedEventRow {
  id: string;
  title: string;
  persianTitle: string | null;
  category: string;
  startsAt: Date;
  endsAt: Date | null;
  city: string;
  venue: string;
  priceSEK: number;
  isFree: boolean;
  imageUrl: string;
  spotsLeft: number | null;
  description: string;
  createdAt: Date;
  updatedAt: Date;
  cancelledAt: Date | null;
  cancelledReason: string | null;
  hiddenAt: Date | null;
  isDemo: boolean;
  hostId: string;
  joinPolicy: 'OPEN' | 'APPROVAL' | 'INVITE_ONLY';
  publicArea: string;
  privateVenue: string | null;
  privateVenueHistory: string[];
  privateDetails: string | null;
  swishNumber: string | null;
  swishRecipient: string | null;
  latitude: number | null;
  longitude: number | null;
  host: {
    name: string;
    avatarUrl: string;
    isVerified: boolean;
    deletedAt: Date | null;
  };
  _count: {
    attendees: number;
  };
}

export interface EventFeedCacheParams {
  scope: 'upcoming' | 'past';
  city?: string;
  category?: string;
  when: 'today' | 'weekend' | null;
  free: boolean;
  q: string;
  cursor?: string;
  limit: number;
}

interface L1Entry<T> {
  expiresAt: number;
  value: T;
}

const l1Feed = new Map<string, L1Entry<CachedEventRow[]>>();
const l1Detail = new Map<string, L1Entry<CachedEventRow | null>>();
const inFlightFeed = new Map<string, Promise<CachedEventRow[]>>();
const inFlightDetail = new Map<string, Promise<CachedEventRow | null>>();

// Every event write already calls `invalidatePublicCache()`. Clearing L1 here
// keeps this replica instantly fresh while the shared Redis generation key
// invalidates all peer replicas with zero extra Redis round-trips.
onPublicCacheInvalidate(() => {
  l1Feed.clear();
  l1Detail.clear();
});

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toNullableDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  return toDate(value);
}

/** Rehydrates ISO timestamp strings restored from Redis JSON back into Date instances. */
export function hydrateCachedEventRow(raw: CachedEventRow): CachedEventRow {
  return {
    ...raw,
    startsAt: toDate(raw.startsAt),
    endsAt: toNullableDate(raw.endsAt),
    createdAt: toDate(raw.createdAt),
    updatedAt: toDate(raw.updatedAt),
    cancelledAt: toNullableDate(raw.cancelledAt),
    hiddenAt: toNullableDate(raw.hiddenAt),
    host: {
      ...raw.host,
      deletedAt: toNullableDate(raw.host.deletedAt),
    },
  };
}

/**
 * Canonical normalized cache key shared across both anonymous guests and
 * authenticated members (personal RSVP + block state are overlaid per viewer).
 */
export function buildEventFeedCacheKey(
  generation: number,
  params: EventFeedCacheParams
): string {
  const citySlug =
    params.city && params.city.toLowerCase() !== 'all'
      ? params.city.trim().toLowerCase()
      : 'all';
  const catSlug =
    params.category && params.category.toUpperCase() !== 'ALL'
      ? params.category.trim().toUpperCase()
      : 'ALL';
  const whenSlug = params.when ?? 'any';
  const qSlug = params.q.trim().toLowerCase();
  const cursorSlug = params.cursor ?? '';
  return `${FEED_PREFIX}g${generation}:s${params.scope}:c${citySlug}:k${catSlug}:w${whenSlug}:f${params.free ? 1 : 0}:l${params.limit}:q${encodeURIComponent(qSlug)}:cur${encodeURIComponent(cursorSlug)}`;
}

export function buildEventDetailCacheKey(generation: number, eventId: string): string {
  return `${DETAIL_PREFIX}g${generation}:${encodeURIComponent(eventId)}`;
}

function setL1<T>(store: Map<string, L1Entry<T>>, key: string, value: T): void {
  if (store.size >= L1_MAX_ENTRIES) store.clear();
  store.set(key, { expiresAt: Date.now() + L1_TTL_MS, value });
}

/**
 * Two-tier shared event feed cache (L1 Map + L2 Redis) with single-flight
 * coalescing so a hot feed expiry never stampedes PostgreSQL.
 */
export async function getOrLoadEventFeedPage(
  params: EventFeedCacheParams,
  loader: () => Promise<CachedEventRow[]>
): Promise<CachedEventRow[]> {
  const redis = getRedisClient();
  // In unit tests without a Redis client, bypass L1 caching so per-test mocks
  // never observe stale results from an earlier test case.
  if (process.env.NODE_ENV === 'test' && !redis) {
    return loader();
  }

  const generation = await getPublicCacheGeneration();
  const key = buildEventFeedCacheKey(generation, params);

  const l1 = l1Feed.get(key);
  if (l1 && l1.expiresAt > Date.now()) {
    return l1.value;
  }

  const existingFlight = inFlightFeed.get(key);
  if (existingFlight) {
    return existingFlight;
  }

  const flight = (async () => {
    if (redis) {
      try {
        const cached = await redis.get(key);
        if (cached) {
          const parsed = JSON.parse(cached) as CachedEventRow[];
          if (Array.isArray(parsed)) {
            const hydrated = parsed.map(hydrateCachedEventRow);
            setL1(l1Feed, key, hydrated);
            return hydrated;
          }
        }
      } catch {
        // Fall through to Postgres on Redis read/parse failure.
      }
    }

    const rows = await loader();
    setL1(l1Feed, key, rows);

    if (redis) {
      try {
        await redis.set(key, JSON.stringify(rows), { EX: REDIS_FEED_TTL_SEC });
      } catch {
        // Best-effort L2 write.
      }
    }
    return rows;
  })();

  inFlightFeed.set(key, flight);
  try {
    return await flight;
  } finally {
    inFlightFeed.delete(key);
  }
}

/**
 * Two-tier shared base event detail cache (L1 Map + L2 Redis) with
 * single-flight coalescing. Never stores per-viewer RSVP or host attendee rows.
 */
export async function getOrLoadEventDetail(
  eventId: string,
  loader: () => Promise<CachedEventRow | null>
): Promise<CachedEventRow | null> {
  const redis = getRedisClient();
  if (process.env.NODE_ENV === 'test' && !redis) {
    return loader();
  }

  const generation = await getPublicCacheGeneration();
  const key = buildEventDetailCacheKey(generation, eventId);

  const l1 = l1Detail.get(key);
  if (l1 && l1.expiresAt > Date.now()) {
    return l1.value;
  }

  const existingFlight = inFlightDetail.get(key);
  if (existingFlight) {
    return existingFlight;
  }

  const flight = (async () => {
    if (redis) {
      try {
        const cached = await redis.get(key);
        if (cached) {
          const parsed = JSON.parse(cached) as { found: boolean; row: CachedEventRow | null };
          if (parsed && typeof parsed.found === 'boolean') {
            const hydrated = parsed.row ? hydrateCachedEventRow(parsed.row) : null;
            setL1(l1Detail, key, hydrated);
            return hydrated;
          }
        }
      } catch {
        // Fall through to Postgres on Redis read/parse failure.
      }
    }

    const row = await loader();
    setL1(l1Detail, key, row);

    if (redis) {
      try {
        await redis.set(
          key,
          JSON.stringify({ found: row !== null, row }),
          { EX: REDIS_DETAIL_TTL_SEC }
        );
      } catch {
        // Best-effort L2 write.
      }
    }
    return row;
  })();

  inFlightDetail.set(key, flight);
  try {
    return await flight;
  } finally {
    inFlightDetail.delete(key);
  }
}

export function resetEventCacheForTests(): void {
  l1Feed.clear();
  l1Detail.clear();
  inFlightFeed.clear();
  inFlightDetail.clear();
}
