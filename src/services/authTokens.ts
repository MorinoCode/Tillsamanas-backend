import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '../db/prisma';
import type { AuthTokenType } from '@prisma/client';

/**
 * Auth tokens are single-use secrets that only ever reach the user by email.
 *
 * The database stores a SHA-256 hash, never the token itself: a database leak
 * cannot be replayed against the API. Consumption is a conditional UPDATE, so
 * two concurrent requests with the same link cannot both succeed.
 */

const TTL_MS: Record<AuthTokenType, number> = {
  PASSWORD_RESET: 30 * 60 * 1000,
  EMAIL_VERIFY: 24 * 60 * 60 * 1000,
};

export function hashAuthToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export async function issueAuthToken(
  userId: string,
  type: AuthTokenType
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + TTL_MS[type]);

  // One live token per type: requesting a new link invalidates the old one, so
  // an inbox full of old links cannot be used after the fact.
  await prisma.authToken.updateMany({
    where: { userId, type, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });

  await prisma.authToken.create({
    data: { userId, type, tokenHash: hashAuthToken(token), expiresAt },
  });

  return { token, expiresAt };
}

/**
 * Marks the token used and returns its owner, or null for expired/used/unknown
 * tokens. The update is conditional so the check and the write are atomic.
 */
export async function consumeAuthToken(
  rawToken: string,
  type: AuthTokenType
): Promise<{ userId: string } | null> {
  const tokenHash = hashAuthToken(rawToken);
  const claimed = await prisma.authToken.updateMany({
    where: {
      tokenHash,
      type,
      usedAt: null,
      expiresAt: { gt: new Date() },
    },
    data: { usedAt: new Date() },
  });

  if (claimed.count === 0) return null;

  const record = await prisma.authToken.findUnique({
    where: { tokenHash },
    select: { userId: true },
  });

  return record ? { userId: record.userId } : null;
}
