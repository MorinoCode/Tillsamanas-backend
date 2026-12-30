import type { RequestHandler } from 'express';
import { getRedisClient } from '../db/redis';

interface CacheEntry {
  expiresAt: number;
  body: unknown;
}

const MAX_ENTRIES = 300;

// Bumped by event mutations. The generation is part of the key, so every
// instance-local entry written before the change is unreachable immediately;
// no caller has to know which query strings were cached.
let cacheGeneration = 0;
let pendingInvalidations = 0;
let sharedInvalidationFailed = false;
const GENERATION_KEY = 'public:cache:generation';
const invalidationListeners = new Set<() => void>();

/**
 * Registers a synchronous L1 eviction hook invoked whenever
 * `invalidatePublicCache()` fires, so domain caches share the same atomic
 * Redis generation counter with zero extra Redis round-trips.
 */
export function onPublicCacheInvalidate(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

export async function invalidatePublicCache(): Promise<void> {
  cacheGeneration += 1;
  for (const listener of invalidationListeners) {
    listener();
  }
  pendingInvalidations += 1;
  const redis = getRedisClient();
  try {
    if (redis) {
      // The in-process generation only protects this replica. With two API
      // replicas behind the load balancer, a shared counter is what makes a
      // write on one instance unreachable on the other immediately.
      await redis.incr(GENERATION_KEY);
    }
  } catch (err) {
    // If the shared counter cannot be advanced, this replica must not go back
    // to the stale shared generation after the pending window closes.
    sharedInvalidationFailed = true;
    console.error('[cache] could not publish cache invalidation:', (err as Error).message);
  } finally {
    pendingInvalidations -= 1;
  }
}

export async function getPublicCacheGeneration(): Promise<number> {
  // While a write is publishing its invalidation, keep this replica on the
  // local generation so its own next request cannot read the pre-write key.
  if (pendingInvalidations > 0) return cacheGeneration;
  const redis = getRedisClient();
  if (!redis) return cacheGeneration;
  if (sharedInvalidationFailed) return cacheGeneration;
  try {
    const value = await redis.get(GENERATION_KEY);
    const parsed = value ? Number(value) : 0;
    // The shared counter is authoritative whenever Redis is configured. A
    // process-local counter that ran ahead would make another replica's key
    // look newer than the shared invalidation and serve stale public data.
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return cacheGeneration;
  }
}

/**
 * Tiny in-process TTL cache for public GET endpoints.
 *
 * Authenticated requests are never cached (the payload contains per-viewer
 * state such as `isGoing`), and they are explicitly marked private so a CDN in
 * front of the API cannot serve them to someone else.
 */
export function publicCache(ttlMs: number, maxAgeSeconds: number): RequestHandler {
  const entries = new Map<string, CacheEntry>();
  const cacheControl = `public, max-age=${maxAgeSeconds}, stale-while-revalidate=${
    maxAgeSeconds * 2
  }`;

  return async (req, res, next) => {
    if (req.method !== 'GET' || req.headers.authorization) {
      res.setHeader('Cache-Control', 'private, no-store');
      return next();
    }

    const key = `${await getPublicCacheGeneration()}:${req.originalUrl}`;
    const hit = entries.get(key);

    if (hit && hit.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', cacheControl);
      return res.status(200).json(hit.body);
    }

    res.setHeader('Cache-Control', cacheControl);

    const sendJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (res.statusCode === 200) {
        if (entries.size >= MAX_ENTRIES) entries.clear();
        entries.set(key, { expiresAt: Date.now() + ttlMs, body });
      } else {
        // "public, max-age=15" on a 400/404/500 would let any shared cache
        // remember the failure and replay it to every visitor.
        res.setHeader('Cache-Control', 'private, no-store');
      }
      return sendJson(body);
    }) as typeof res.json;

    next();
  };
}
