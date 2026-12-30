import { SWEDISH_CITIES } from '../data/cities';
import { getRedisClient } from '../db/redis';
import { prisma } from '../db/prisma';

const EARTH_RADIUS_KM = 6371;
const GENERATION_KEY = 'nearby:cache:generation';
const BUCKET_PREFIX = 'nearby:v1:';
const BLOCKS_PREFIX = 'blocks:v1:';
const L1_TTL_MS = 30_000;
const REDIS_BUCKET_TTL_SEC = 60;
const REDIS_BLOCKS_TTL_SEC = 300;
const L1_MAX_ENTRIES = 200;

export const NEARBY_BUCKET_CANDIDATE_LIMIT = 250;

export interface CityDistance {
  name: string;
  distanceKm: number;
}

export interface NearbyCandidate {
  id: string;
  name: string;
  age: number | null;
  isVerified: boolean;
  avatarUrl: string;
  photos: string;
  city: string;
  languages: string;
  bio: string;
  interests: string;
  isHosting: boolean;
  distanceKm: number;
  updatedAtMs: number;
}

export interface NearbyCursor {
  d: number;
  v: 0 | 1;
  u: number;
  i: string;
}

interface L1Entry {
  expiresAt: number;
  items: NearbyCandidate[];
}

let localGeneration = 0;
let pendingInvalidations = 0;
let sharedInvalidationFailed = false;
const l1Buckets = new Map<string, L1Entry>();
const inFlightBuckets = new Map<string, Promise<NearbyCandidate[]>>();

/** Exact great-circle distance in km rounded to 0.1 km. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const cosVal =
    Math.sin(toRad(lat1)) * Math.sin(toRad(lat2)) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lng2 - lng1));
  const clamped = Math.min(1, Math.max(-1, cosVal));
  const raw = EARTH_RADIUS_KM * Math.acos(clamped);
  return Math.round(raw * 10) / 10;
}

/**
 * Resolves which controlled Swedish cities fall inside `radiusKm` of `(lat, lng)`
 * in pure JS (<0.01ms) so PostgreSQL never runs trig functions across the User table.
 */
export function citiesWithinRadius(
  lat: number,
  lng: number,
  radiusKm: number,
  cityFilter?: string
): CityDistance[] {
  const filterLower =
    cityFilter && cityFilter.toLowerCase() !== 'all' ? cityFilter.trim().toLowerCase() : '';
  const matches: CityDistance[] = [];
  for (const city of SWEDISH_CITIES) {
    if (filterLower && city.name.toLowerCase() !== filterLower) continue;
    const distanceKm = haversineKm(lat, lng, city.latitude, city.longitude);
    if (distanceKm <= radiusKm) {
      matches.push({ name: city.name, distanceKm });
    }
  }
  matches.sort((a, b) => a.distanceKm - b.distanceKm || a.name.localeCompare(b.name));
  return matches;
}

/** Stable fair ranking: closest city, verified first, recently active first, deterministic id. */
export function compareNearbyCandidates(a: NearbyCandidate, b: NearbyCandidate): number {
  if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
  if (a.isVerified !== b.isVerified) return a.isVerified ? -1 : 1;
  if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
  return a.id.localeCompare(b.id);
}

export function isAfterNearbyCursor(candidate: NearbyCandidate, cursor: NearbyCursor): boolean {
  if (candidate.distanceKm !== cursor.d) return candidate.distanceKm > cursor.d;
  const v = candidate.isVerified ? 1 : 0;
  if (v !== cursor.v) return v < cursor.v;
  if (candidate.updatedAtMs !== cursor.u) return candidate.updatedAtMs < cursor.u;
  return candidate.id > cursor.i;
}

export function encodeNearbyCursor(candidate: NearbyCandidate): string {
  const payload: NearbyCursor = {
    d: candidate.distanceKm,
    v: candidate.isVerified ? 1 : 0,
    u: candidate.updatedAtMs,
    i: candidate.id,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeNearbyCursor(raw: string): NearbyCursor | null {
  if (!raw || raw.length > 256) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<NearbyCursor>;
    if (
      typeof parsed.d !== 'number' ||
      !Number.isFinite(parsed.d) ||
      (parsed.v !== 0 && parsed.v !== 1) ||
      typeof parsed.u !== 'number' ||
      !Number.isFinite(parsed.u) ||
      typeof parsed.i !== 'string' ||
      !parsed.i
    ) {
      return null;
    }
    return { d: parsed.d, v: parsed.v, u: parsed.u, i: parsed.i };
  } catch {
    return null;
  }
}

export async function invalidateNearbyCache(): Promise<void> {
  localGeneration += 1;
  l1Buckets.clear();
  pendingInvalidations += 1;
  const redis = getRedisClient();
  try {
    if (redis) {
      await redis.incr(GENERATION_KEY);
    }
  } catch (err) {
    sharedInvalidationFailed = true;
    console.error('[nearby-cache] could not publish invalidation:', (err as Error).message);
  } finally {
    pendingInvalidations -= 1;
  }
}

async function currentGeneration(): Promise<number> {
  if (pendingInvalidations > 0 || sharedInvalidationFailed) return localGeneration;
  const redis = getRedisClient();
  if (!redis) return localGeneration;
  try {
    const value = await redis.get(GENERATION_KEY);
    const parsed = value ? Number(value) : 0;
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return localGeneration;
  }
}

export function buildNearbyBucketKey(params: {
  generation: number;
  lat: number;
  lng: number;
  radiusKm: number;
  cityFilter: string;
  goingOnly: boolean;
  viewerIsTestAccount: boolean;
}): string {
  const citySlug = (params.cityFilter || 'all').toLowerCase();
  return `${BUCKET_PREFIX}g${params.generation}:o${params.lat.toFixed(2)},${params.lng.toFixed(2)}:r${params.radiusKm}:c${citySlug}:go${params.goingOnly ? 1 : 0}:t${params.viewerIsTestAccount ? 1 : 0}`;
}

/**
 * Two-tier shared bucket cache (L1 Map + L2 Redis) with single-flight request
 * coalescing so a hot city expiry never causes a thundering herd on Postgres.
 */
export async function getOrLoadNearbyBucket(
  params: {
    lat: number;
    lng: number;
    radiusKm: number;
    cityFilter: string;
    goingOnly: boolean;
    viewerIsTestAccount: boolean;
  },
  loader: () => Promise<NearbyCandidate[]>
): Promise<NearbyCandidate[]> {
  // In unit tests without a Redis client, bypass L1 caching so per-test mocks
  // never observe stale results from an earlier test case.
  const redis = getRedisClient();
  if (process.env.NODE_ENV === 'test' && !redis) {
    return loader();
  }

  const generation = await currentGeneration();
  const key = buildNearbyBucketKey({ ...params, generation });

  const now = Date.now();
  const l1 = l1Buckets.get(key);
  if (l1 && l1.expiresAt > now) {
    return l1.items;
  }

  const existingFlight = inFlightBuckets.get(key);
  if (existingFlight) {
    return existingFlight;
  }

  const flight = (async () => {
    if (redis) {
      try {
        const cached = await redis.get(key);
        if (cached) {
          const parsed = JSON.parse(cached) as NearbyCandidate[];
          if (Array.isArray(parsed)) {
            if (l1Buckets.size >= L1_MAX_ENTRIES) l1Buckets.clear();
            l1Buckets.set(key, { expiresAt: Date.now() + L1_TTL_MS, items: parsed });
            return parsed;
          }
        }
      } catch {
        // Fall through to loader on Redis read/parse failure.
      }
    }

    const items = await loader();
    if (l1Buckets.size >= L1_MAX_ENTRIES) l1Buckets.clear();
    l1Buckets.set(key, { expiresAt: Date.now() + L1_TTL_MS, items });

    if (redis) {
      try {
        await redis.set(key, JSON.stringify(items), { EX: REDIS_BUCKET_TTL_SEC });
      } catch {
        // Best-effort L2 write.
      }
    }
    return items;
  })();

  inFlightBuckets.set(key, flight);
  try {
    return await flight;
  } finally {
    inFlightBuckets.delete(key);
  }
}

/**
 * Loads the viewer's mutual blocked user IDs with a short-TTL Redis cache
 * invalidated immediately on block/unblock.
 */
export async function getBlockedIdsForViewer(userId: string): Promise<Set<string>> {
  const redis = getRedisClient();
  const key = `${BLOCKS_PREFIX}${userId}`;
  if (redis) {
    try {
      const cached = await redis.get(key);
      if (cached) {
        const parsed = JSON.parse(cached) as string[];
        if (Array.isArray(parsed)) return new Set(parsed);
      }
    } catch {
      // Fall through to Postgres.
    }
  }

  const rows = await prisma.block.findMany({
    where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
    select: { blockerId: true, blockedId: true },
  });
  const ids = Array.from(
    new Set(rows.map((row) => (row.blockerId === userId ? row.blockedId : row.blockerId)))
  );

  if (redis) {
    try {
      await redis.set(key, JSON.stringify(ids), { EX: REDIS_BLOCKS_TTL_SEC });
    } catch {
      // Best-effort cache write.
    }
  }
  return new Set(ids);
}

export async function invalidateUserBlocksCache(...userIds: string[]): Promise<void> {
  const redis = getRedisClient();
  if (!redis) return;
  const unique = [...new Set(userIds.filter(Boolean))];
  if (unique.length === 0) return;
  try {
    await redis.del(unique.map((id) => `${BLOCKS_PREFIX}${id}`));
  } catch {
    // Best-effort invalidation.
  }
}

export function resetNearbyCacheForTests(): void {
  localGeneration = 0;
  pendingInvalidations = 0;
  sharedInvalidationFailed = false;
  l1Buckets.clear();
  inFlightBuckets.clear();
}
