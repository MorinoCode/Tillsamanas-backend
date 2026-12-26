import { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';
import { config } from '../config';

const IDLE_MS = config.moderatorSessionIdleMinutes * 60 * 1000;
const ABSOLUTE_MS = config.moderatorSessionAbsoluteHours * 60 * 60 * 1000;
const REAUTH_MS = config.moderatorReauthMinutes * 60 * 1000;

export interface CreatedModeratorSession {
  id: string;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export async function createModeratorSession(
  input: {
    moderatorId: string;
    ip: string | null;
    userAgent: string | null;
  },
  tx?: Prisma.TransactionClient
): Promise<CreatedModeratorSession> {
  const now = Date.now();
  const idleExpiresAt = new Date(now + IDLE_MS);
  const absoluteExpiresAt = new Date(now + ABSOLUTE_MS);
  const db = tx ?? prisma;
  const session = await db.moderatorSession.create({
    data: {
      moderatorId: input.moderatorId,
      ip: input.ip,
      userAgent: input.userAgent?.slice(0, 300) || null,
      idleExpiresAt,
      absoluteExpiresAt,
      // Login establishes a session, not permission to destroy data. High-risk
      // actions must call /auth/reauth even immediately after login, so the
      // step-up is explicit and testable.
      reauthenticatedAt: null,
    },
    select: { id: true, idleExpiresAt: true, absoluteExpiresAt: true },
  });
  return session;
}

export interface ActiveModeratorSession {
  id: string;
  moderatorId: string;
  reauthenticatedAt: Date | null;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  /** Present when this request came from a different recorded client. */
  drift: { ip: boolean; userAgent: boolean } | null;
}

/** Check revocation and both TTLs, then refresh the idle deadline. */
export async function validateModeratorSession(
  sessionId: string,
  moderatorId: string,
  currentIp?: string | null,
  currentUserAgent?: string | null
): Promise<ActiveModeratorSession | null> {
  const now = new Date();
  const session = await prisma.moderatorSession.findUnique({
    where: { id: sessionId },
    select: {
      id: true,
      moderatorId: true,
      ip: true,
      userAgent: true,
      reauthenticatedAt: true,
      idleExpiresAt: true,
      absoluteExpiresAt: true,
      revokedAt: true,
      moderator: { select: { isActive: true } },
    },
  });
  if (
    !session ||
    session.moderatorId !== moderatorId ||
    session.revokedAt ||
    !session.moderator.isActive ||
    session.idleExpiresAt.getTime() <= now.getTime() ||
    session.absoluteExpiresAt.getTime() <= now.getTime()
  ) {
    return null;
  }

  const nextIdle = new Date(
    Math.min(now.getTime() + IDLE_MS, session.absoluteExpiresAt.getTime())
  );
  const ipDrift = Boolean(
    currentIp && session.ip && session.ip !== currentIp
  );
  const userAgentDrift = Boolean(
    currentUserAgent && session.userAgent && session.userAgent !== currentUserAgent
  );
  const refreshed = await prisma.moderatorSession.updateMany({
    where: { id: session.id, revokedAt: null },
    data: { lastSeenAt: now, idleExpiresAt: nextIdle },
  });
  // A revoke that commits between the read and the conditional refresh makes
  // this update match no row; the request must not proceed on a dead session.
  if (refreshed.count !== 1) return null;

  return {
    id: session.id,
    moderatorId: session.moderatorId,
    reauthenticatedAt: session.reauthenticatedAt,
    idleExpiresAt: nextIdle,
    absoluteExpiresAt: session.absoluteExpiresAt,
    drift: ipDrift || userAgentDrift ? { ip: ipDrift, userAgent: userAgentDrift } : null,
  };
}

export async function markModeratorSessionDrift(
  sessionId: string,
  ip: string | null,
  userAgent: string | null
): Promise<void> {
  await prisma.moderatorSession.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: {
      ...(ip ? { ip } : {}),
      ...(userAgent ? { userAgent } : {}),
    },
  });
}

export function hasRecentReauth(session: ActiveModeratorSession, now = Date.now()): boolean {
  return Boolean(
    session.reauthenticatedAt &&
      now - session.reauthenticatedAt.getTime() <= REAUTH_MS &&
      session.reauthenticatedAt.getTime() <= now
  );
}

export async function markSessionReauthenticated(sessionId: string): Promise<Date> {
  const reauthenticatedAt = new Date();
  await prisma.moderatorSession.update({
    where: { id: sessionId },
    data: { reauthenticatedAt },
  });
  return reauthenticatedAt;
}

export async function pruneModeratorSessions(now = Date.now()): Promise<number> {
  const cutoff = new Date(now - 30 * 24 * 60 * 60 * 1000);
  const result = await prisma.moderatorSession.deleteMany({
    where: {
      OR: [
        { absoluteExpiresAt: { lt: cutoff } },
        { revokedAt: { lt: cutoff } },
      ],
    },
  });
  return result.count;
}

export async function revokeModeratorSession(
  sessionId: string,
  moderatorId: string,
  reason = 'self_revoked'
): Promise<boolean> {
  const result = await prisma.moderatorSession.updateMany({
    where: { id: sessionId, moderatorId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
  return result.count > 0;
}

export async function listModeratorSessions(moderatorId: string, currentId: string) {
  const rows = await prisma.moderatorSession.findMany({
    where: { moderatorId },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: {
      id: true,
      ip: true,
      userAgent: true,
      createdAt: true,
      lastSeenAt: true,
      idleExpiresAt: true,
      absoluteExpiresAt: true,
      reauthenticatedAt: true,
      revokedAt: true,
      revokedReason: true,
    },
  });
  return rows.map((row) => ({ ...row, current: row.id === currentId }));
}

export async function revokeOtherModeratorSessions(
  moderatorId: string,
  currentId: string
): Promise<number> {
  const result = await prisma.moderatorSession.updateMany({
    where: { moderatorId, id: { not: currentId }, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: 'revoked_all' },
  });
  return result.count;
}
