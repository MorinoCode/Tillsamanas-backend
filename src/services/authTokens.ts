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
  const now = new Date();

  // One live token per type: requesting a new link invalidates the old one, so
  // an inbox full of old links cannot be used after the fact. The advisory
  // lock serializes concurrent requests for the same user and type, so two
  // overlapping calls cannot both leave a live token behind.
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`auth-token:${userId}:${type}`}))::text`;
    await tx.authToken.updateMany({
      where: { userId, type, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    await tx.authToken.create({
      data: { userId, type, tokenHash: hashAuthToken(token), expiresAt },
    });
  });

  return { token, expiresAt };
}

/**
 * Mints a token unless this address already received one of the same kind
 * inside the cooldown window. The check and the mint share the advisory-lock
 * transaction, so parallel requests cannot both pass the check, send mail and
 * invalidate each other's link. Returns null when the cooldown is active.
 */
export async function issueAuthTokenWithCooldown(
  userId: string,
  type: AuthTokenType,
  cooldownMs: number,
  options: { expectedEmail?: string } = {}
): Promise<{ token: string; expiresAt: Date } | null> {
  const token = randomBytes(32).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TTL_MS[type]);
  const cooldownStart = new Date(now.getTime() - cooldownMs);

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`auth-token:${userId}:${type}`}))::text`;
    // A reset link is issued for one mailbox: lock the account row so an
    // erasure or an email change that already started must finish first, then
    // re-check that the account is still active and still owns that address.
    if (type === 'PASSWORD_RESET') {
      const rows = (await tx.$queryRaw`SELECT id, email, "deletedAt" FROM "User" WHERE id = ${userId} FOR UPDATE`) as Array<{
        id: string;
        email: string | null;
        deletedAt: Date | null;
      }>;
      const current = rows[0];
      if (!current || current.deletedAt) return null;
      const expected = options.expectedEmail?.trim().toLowerCase();
      if (expected !== undefined && (current.email ?? '').trim().toLowerCase() !== expected) {
        return null;
      }
    }
    const recent = await tx.authToken.findFirst({
      where: { userId, type, createdAt: { gt: cooldownStart } },
      select: { id: true },
    });
    if (recent) return null;
    await tx.authToken.updateMany({
      where: { userId, type, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    await tx.authToken.create({
      data: { userId, type, tokenHash: hashAuthToken(token), expiresAt },
    });
    return { token, expiresAt };
  });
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
