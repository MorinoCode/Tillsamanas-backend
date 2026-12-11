import { createClient } from 'redis';

type RedisClient = ReturnType<typeof createClient>;

let client: RedisClient | null = null;

/**
 * Shared Redis connection used by the Socket.IO adapter and the rate limiter.
 * Redis is optional: local development keeps working without it (single
 * process, in-memory rate limit store).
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
    console.error(
      '[redis] connection failed; continuing without shared realtime/rate-limit state'
    );
    try {
      await created.disconnect();
    } catch {
      // already closed
    }
    return null;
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
