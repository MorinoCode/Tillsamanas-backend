import { createClient } from 'redis';

type RedisClient = ReturnType<typeof createClient>;

let client: RedisClient | null = null;

/**
 * Shared Redis connection used by the Socket.IO adapter and the rate limiter.
 * Redis is optional only when REDIS_URL is unset (single process, in-memory
 * rate limit store). When REDIS_URL is configured, a failed connect refuses to
 * boot instead of silently losing the shared rate-limit state.
 */
export async function initRedis(): Promise<RedisClient | null> {
  if (!process.env.REDIS_URL) return null;
  if (client) return client;

  const created = createClient({ url: process.env.REDIS_URL });
  created.on('error', (err) => console.error('[redis] error:', err.message));

  try {
    await created.connect();
    client = created;
    console.log('[redis] connected');
    return client;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[redis] connection failed; refusing to start without shared realtime/rate-limit state: ${message}`
    );
    try {
      await created.disconnect();
    } catch {
      // already closed
    }
    throw new Error(`Redis connection failed: ${message}`);
  }
}

export function getRedisClient(): RedisClient | null {
  return client;
}

export async function closeRedis(): Promise<void> {
  const current = client;
  client = null;
  if (!current) return;
  try {
    await current.quit();
  } catch {
    try {
      current.disconnect();
    } catch {
      // already closed
    }
  }
}
