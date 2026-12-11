import { Prisma, ModeratorAuthEventType } from '@prisma/client';
import { prisma } from '../db/prisma';
import { config } from '../config';

const RETENTION_MS = config.moderatorAuthEventRetentionDays * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

/**
 * Auth evidence is append-only during its retention window. An explicit
 * `expiresAt` makes the window visible in every row; rows written before the
 * column existed fall back to their createdAt during pruning.
 */
export async function pruneModeratorAuthEvents(now = Date.now(), force = false): Promise<number> {
  if (!force && now - lastPruneAt < PRUNE_INTERVAL_MS) return 0;
  lastPruneAt = now;
  const cutoff = new Date(now - RETENTION_MS);
  const result = await prisma.moderatorAuthEvent.deleteMany({
    where: {
      OR: [{ expiresAt: { lt: new Date(now) } }, { expiresAt: null, createdAt: { lt: cutoff } }],
    },
  });
  return result.count;
}

export async function recordModeratorAuthEvent(input: {
  moderatorId: string | null;
  email: string;
  event: ModeratorAuthEventType;
  sessionId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  reason?: string | null;
  metadata?: Prisma.InputJsonValue;
}): Promise<{ id: string } | null> {
  try {
    const row = await prisma.moderatorAuthEvent.create({
      data: {
        moderatorId: input.moderatorId,
        email: input.email,
        event: input.event,
        sessionId: input.sessionId || null,
        ip: input.ip || null,
        userAgent: input.userAgent || null,
        reason: input.reason || null,
        metadata: input.metadata,
        expiresAt: new Date(Date.now() + RETENTION_MS),
      },
      select: { id: true },
    });
    void pruneModeratorAuthEvents().catch((error) => {
      console.error('[moderation] auth-event retention prune failed:', (error as Error).message);
    });
    return row;
  } catch (error) {
    // A failed audit write must never turn an authentication response into a
    // 500 or become an account oracle.
    console.error('[moderation] auth event could not be recorded:', (error as Error).message);
    return null;
  }
}

export async function listModeratorAuthEvents(limit: number) {
  const cutoff = new Date(Date.now() - RETENTION_MS);
  return prisma.moderatorAuthEvent.findMany({
    where: {
      OR: [{ expiresAt: { gt: new Date() } }, { expiresAt: null, createdAt: { gte: cutoff } }],
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
    include: { moderator: { select: { name: true, email: true } } },
  });
}
