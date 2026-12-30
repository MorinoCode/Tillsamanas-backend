import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';
import { config } from '../config';
import { recordSecurityEvent } from './securityAudit';
import { alertOps } from './emailOutbox';
import { recordAuthReuseDetected } from './authMetrics';
import { disconnectSessionSockets, getSocketIO } from '../modules/chat/chat.gateway';
import {
  invalidateSessionCache,
  invalidateUserSessionsCache,
} from './sessionCache';

/**
 * Refresh sessions.
 *
 * The access token is a short-lived JWT; the refresh token is a deterministic,
 * signed value whose hash is stored here. Two properties follow from the
 * format:
 *
 * - Every token names its session and its generation. A token from an older
 *   generation is provably part of the rotation family, so reuse is detected
 *   even after many rotations, not only for the immediately previous token.
 * - A concurrent tab inside the grace window can be handed the *identical*
 *   current token by recomputing it, so two `Set-Cookie` headers can never
 *   disagree and leave the shared cookie stale. No live bearer token is stored
 *   at rest; only its SHA-256 hash.
 *
 * On the cookie path, a retired token outside the grace window revokes the
 * session (the whole family), writes a security event and alerts an operator.
 * With grace disabled, or on the body/native path, it is a quiet 401.
 * Passwords and reset flows revoke every session for the user.
 */

const TOKEN_VERSION = 't1';
// sessionId.generation.mac. The MAC is HMAC-SHA256, so a stolen database dump
// without the application key cannot mint or alter a token.
const TOKEN_PATTERN =
  /^t1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d{1,9})\.([0-9a-f]{64})$/;

function hashRefresh(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function tokenKey(): Buffer {
  // A dedicated derivation keeps refresh tokens independent from JWT signing.
  return createHash('sha256').update(`${config.jwtSecret}:refresh-token-v1`).digest();
}

function tokenMac(sessionId: string, generation: number): string {
  return createHmac('sha256', tokenKey())
    .update(`${TOKEN_VERSION}.${sessionId}.${generation}`)
    .digest('hex');
}

/** The stored form never contains the token itself, only its hash. */
export function issueRefreshToken(sessionId: string, generation: number): string {
  return `${TOKEN_VERSION}.${sessionId}.${generation}.${tokenMac(sessionId, generation)}`;
}

export type ParsedRefreshToken =
  | { kind: 'valid'; sessionId: string; generation: number }
  | { kind: 'legacy' }
  | { kind: 'invalid' };

/**
 * `valid` tokens name their session and generation and prove the MAC.
 * `legacy` values predate the format (random strings) and are located by hash.
 * `invalid` values have the deterministic shape but fail the MAC — for example
 * after a `JWT_SECRET` rotation. They must not fall back to the legacy path,
 * or an old-key token would still rotate and survive the key rotation.
 */
export function parseRefreshToken(raw: string): ParsedRefreshToken {
  const match = TOKEN_PATTERN.exec(raw);
  if (!match) return { kind: 'legacy' };
  const [, sessionId, generationRaw, mac] = match;
  const generation = Number(generationRaw);
  // Only the canonical decimal form is accepted: "01" must not alias "1", or
  // a client could self-revoke after grace by presenting its own token in
  // another encoding.
  if (generationRaw !== String(generation)) return { kind: 'invalid' };
  const expected = tokenMac(sessionId, generation);
  const supplied = Buffer.from(mac, 'hex');
  const computed = Buffer.from(expected, 'hex');
  return timingSafeEqual(supplied, computed)
    ? { kind: 'valid', sessionId, generation }
    : { kind: 'invalid' };
}

export interface IssuedSession {
  sessionId: string;
  refreshToken: string;
  expiresAt: Date;
}

/**
 * `rotated` and `replayed` both carry a usable token; `replayed` means another
 * request performed the rotation and this one is inside its grace window.
 * `reused` means a retired token was presented after the window: the family is
 * revoked and the request is rejected.
 */
export type RotationResult =
  | {
      outcome: 'rotated' | 'replayed';
      userId: string;
      sessionId: string;
      refreshToken: string;
      expiresAt: Date;
    }
  | { outcome: 'reused'; userId: string; sessionId: string };

const SESSION_FIELDS = {
  id: true,
  userId: true,
  tokenHash: true,
  tokenGeneration: true,
  replayTokenUntil: true,
  idleExpiresAt: true,
  absoluteExpiresAt: true,
  expiresAt: true,
  revokedAt: true,
} as const;

interface StoredSession {
  id: string;
  userId: string;
  tokenHash: string;
  tokenGeneration: number;
  replayTokenUntil: Date | null;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Absolute wins over every sliding window; idle never outlives it. */
function deadlines(now: Date, absoluteAt?: Date) {
  const absoluteExpiresAt =
    absoluteAt ?? new Date(now.getTime() + config.sessionAbsoluteDays * DAY_MS);
  return {
    absoluteExpiresAt,
    idleExpiresAt: new Date(
      Math.min(now.getTime() + config.sessionIdleDays * DAY_MS, absoluteExpiresAt.getTime())
    ),
    expiresAt: new Date(
      Math.min(now.getTime() + config.refreshTokenTtlDays * DAY_MS, absoluteExpiresAt.getTime())
    ),
  };
}

/**
 * The one definition of a revoked session row. Every revocation path uses it so
 * a future rotation field cannot be left behind in one of them.
 */
export function revokedSessionData(at: Date = new Date()) {
  return { revokedAt: at, previousTokenHash: null, replayTokenUntil: null };
}

function isLive(session: StoredSession | null, now: Date): session is StoredSession {
  return Boolean(
    session &&
      !session.revokedAt &&
      session.expiresAt.getTime() > now.getTime() &&
      session.idleExpiresAt.getTime() > now.getTime() &&
      session.absoluteExpiresAt.getTime() > now.getTime()
  );
}

/**
 * A parsed token is located by the session id it names, which is how a token
 * older than the previous rotation is still attributed to its family. Legacy
 * random tokens (and the transition row) fall back to the hash columns.
 */
function locate(
  tokenHash: string,
  parsed: ParsedRefreshToken
): Promise<StoredSession | null> {
  const matches: Prisma.SessionWhereInput[] = [
    { tokenHash },
    { previousTokenHash: tokenHash },
  ];
  if (parsed.kind === 'valid') matches.push({ id: parsed.sessionId });
  return prisma.session.findFirst({
    where: { OR: matches },
    select: SESSION_FIELDS,
  });
}

/**
 * The current token for a session, recomputed. Returns null if the application
 * key changed under an outstanding grace window: handing out a value whose
 * hash no longer matches would plant an unusable cookie.
 */
function currentToken(session: StoredSession): string | null {
  const token = issueRefreshToken(session.id, session.tokenGeneration);
  return hashRefresh(token) === session.tokenHash ? token : null;
}

function replayResult(session: StoredSession): RotationResult | null {
  const token = currentToken(session);
  if (!token) return null;
  return {
    outcome: 'replayed',
    userId: session.userId,
    sessionId: session.id,
    refreshToken: token,
    expiresAt: session.expiresAt,
  };
}

/**
 * A retired token outside grace is a replay. Revoke the session row (the whole
 * rotation family), record the event and page an operator. The alert is
 * fire-and-forget: a slow webhook must not delay the 401.
 */
async function revokeOnReuse(
  session: StoredSession,
  now: Date
): Promise<RotationResult> {
  const revoked = await prisma.session.updateMany({
    where: { id: session.id, revokedAt: null },
    data: revokedSessionData(now),
  });
  await invalidateSessionCache(session.id);
  // Only the request that actually revoked the family audits and alerts; a
  // second concurrent replay must not duplicate the event or page twice.
  if (revoked.count > 0) {
    recordAuthReuseDetected();
    await recordSecurityEvent({
      userId: session.userId,
      event: 'REFRESH_REUSE_DETECTED',
      sessionId: session.id,
      metadata: { reason: 'retired_token_replayed' },
    });
    const io = getSocketIO();
    if (io) await disconnectSessionSockets(io, session.userId, { onlySessionId: session.id });
    void alertOps(
      'Refresh token reuse detected',
      [
        'A retired refresh token was presented after the grace window.',
        'The session family was revoked; the member must sign in again.',
      ].join('\n')
    ).catch(() => undefined);
  }

  return { outcome: 'reused', userId: session.userId, sessionId: session.id };
}

export async function createSession(
  userId: string,
  userAgent?: string,
  tx?: Prisma.TransactionClient
): Promise<IssuedSession> {
  // The id is chosen here because the token commits to it before the row is
  // written. Prisma would otherwise generate it one statement too late.
  const sessionId = randomUUID();
  const refreshToken = issueRefreshToken(sessionId, 0);
  const { expiresAt, idleExpiresAt, absoluteExpiresAt } = deadlines(new Date());

  await (tx ?? prisma).session.create({
    data: {
      id: sessionId,
      userId,
      tokenHash: hashRefresh(refreshToken),
      tokenGeneration: 0,
      userAgent: userAgent?.slice(0, 200),
      idleExpiresAt,
      absoluteExpiresAt,
      expiresAt,
    },
    select: { id: true },
  });

  return { sessionId, refreshToken, expiresAt };
}

/**
 * Rotates the current token and records the grace window. The update is
 * conditional on the presented hash, so exactly one writer wins. Because the
 * next token is deterministic, a writer that loses can still learn the winning
 * token by recomputing it.
 */
async function rotateCurrent(
  session: StoredSession,
  presentedHash: string,
  now: Date,
  userAgent: string | undefined,
  graceMs: number
): Promise<RotationResult | null> {
  const nextGeneration = session.tokenGeneration + 1;
  const nextToken = issueRefreshToken(session.id, nextGeneration);
  const { expiresAt, idleExpiresAt } = deadlines(now, session.absoluteExpiresAt);
  const replayTokenUntil = graceMs > 0 ? new Date(now.getTime() + graceMs) : null;

  const rotated = await prisma.session.updateMany({
    where: {
      id: session.id,
      tokenHash: presentedHash,
      revokedAt: null,
      idleExpiresAt: { gt: now },
      absoluteExpiresAt: { gt: now },
      expiresAt: { gt: now },
    },
    data: {
      tokenHash: hashRefresh(nextToken),
      tokenGeneration: nextGeneration,
      previousTokenHash: presentedHash,
      replayTokenUntil,
      lastUsedAt: now,
      idleExpiresAt,
      expiresAt,
      userAgent: userAgent?.slice(0, 200),
    },
  });

  if (rotated.count > 0) {
    return {
      outcome: 'rotated',
      userId: session.userId,
      sessionId: session.id,
      refreshToken: nextToken,
      expiresAt,
    };
  }

  // Another request won the race between the read and the conditional update.
  // It issued exactly the same deterministic token; a concurrent tab inside
  // the grace window receives that value instead of failing.
  const after = await prisma.session.findFirst({
    where: { id: session.id },
    select: SESSION_FIELDS,
  });
  if (
    !isLive(after, now) ||
    graceMs === 0 ||
    after.tokenGeneration !== nextGeneration ||
    after.tokenHash !== hashRefresh(nextToken) ||
    after.replayTokenUntil === null ||
    after.replayTokenUntil.getTime() <= now.getTime()
  ) {
    return null;
  }
  return {
    outcome: 'replayed',
    userId: after.userId,
    sessionId: after.id,
    refreshToken: nextToken,
    expiresAt: after.expiresAt,
  };
}

/**
 * Verifies and rotates a refresh token. Returns null when the token is unknown,
 * revoked or expired — callers answer 401 and the client signs in again.
 *
 * `graceMs` is the transport policy chosen by the caller: the cookie path
 * passes the configured window (one shared jar, so a concurrent tab must be
 * idempotent), while the legacy body/native path passes 0 and keeps the
 * pre-grace contract (a used token is a quiet 401, never a second rotation and
 * never a revocation caused by a lost response).
 */
export async function rotateSession(
  refreshToken: string,
  userAgent?: string,
  graceMs = 0
): Promise<RotationResult | null> {
  const parsed = parseRefreshToken(refreshToken);
  // A deterministic-shaped token with a bad MAC is not legacy: it is invalid
  // (for example an old-key token after JWT_SECRET rotation). Fail closed.
  if (parsed.kind === 'invalid') return null;

  const tokenHash = hashRefresh(refreshToken);
  const now = new Date();
  const session = await locate(tokenHash, parsed);

  if (!isLive(session, now)) return null;

  if (parsed.kind === 'valid') {
    // A generation from the future cannot have been issued by this server.
    if (parsed.generation > session.tokenGeneration) return null;
    if (parsed.generation < session.tokenGeneration) {
      // Grace=0 is the incident rollback: strict single-use, no revocation and
      // no operator page for what is otherwise indistinguishable from a race.
      if (graceMs === 0) return null;
      const insideGrace =
        parsed.generation === session.tokenGeneration - 1 &&
        session.replayTokenUntil !== null &&
        session.replayTokenUntil.getTime() > now.getTime();
      return insideGrace ? replayResult(session) : revokeOnReuse(session, now);
    }
  }

  // The current token (derived, or a legacy random token on its first
  // rotation) is the only credential allowed to advance the generation.
  if (session.tokenHash === tokenHash) {
    return rotateCurrent(session, tokenHash, now, userAgent, graceMs);
  }

  if (graceMs === 0) return null;
  // A non-parsable token can only match the immediately previous hash left by
  // a legacy rotation. Inside grace it is a concurrent request, not a replay.
  if (
    session.replayTokenUntil !== null &&
    session.replayTokenUntil.getTime() > now.getTime()
  ) {
    return replayResult(session);
  }
  return revokeOnReuse(session, now);
}

export async function revokeSessionById(
  sessionId: string
): Promise<{ userId: string; sessionId: string } | null> {
  const session = await prisma.session.findFirst({
    where: { id: sessionId },
    select: { id: true, userId: true },
  });
  await prisma.session.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: revokedSessionData(),
  });
  await invalidateSessionCache(sessionId);
  return session ? { userId: session.userId, sessionId: session.id } : null;
}

/**
 * Revokes the family for the presented credential. A parsed token is
 * authenticated by its MAC, so even an old generation from the same session
 * can end it; a legacy (or old-key invalid) token falls back to its hash
 * columns, which is always safe for logout because the hash must match a row.
 * Returns the revoked session's owner so callers can close its live sockets.
 */
export async function revokeSessionByRefresh(
  refreshToken: string
): Promise<{ userId: string; sessionId: string } | null> {
  const parsed = parseRefreshToken(refreshToken);
  const tokenHash = hashRefresh(refreshToken);
  const where: Prisma.SessionWhereInput =
    parsed.kind === 'valid'
      ? { id: parsed.sessionId, revokedAt: null }
      : {
          OR: [{ tokenHash }, { previousTokenHash: tokenHash }],
          revokedAt: null,
        };
  const session = await prisma.session.findFirst({
    where,
    select: { id: true, userId: true },
  });
  await prisma.session.updateMany({ where, data: revokedSessionData() });
  if (session) await invalidateSessionCache(session.id);
  return session ? { userId: session.userId, sessionId: session.id } : null;
}

/**
 * A signed-out device must not keep showing the member's notifications. The
 * subscriptions carry no session id, so all go; a browser that is still signed
 * in registers its own again the next time the app loads.
 */
export async function dropPushSubscriptions(
  userId: string,
  tx?: Prisma.TransactionClient
): Promise<void> {
  await (tx ?? prisma).pushSubscription.deleteMany({ where: { userId } });
}

export async function revokeAllSessions(
  userId: string,
  tx?: Prisma.TransactionClient
): Promise<number> {
  const result = await (tx ?? prisma).session.updateMany({
    where: { userId, revokedAt: null },
    data: revokedSessionData(),
  });
  await dropPushSubscriptions(userId, tx);
  await invalidateUserSessionsCache(userId);
  return result.count;
}

/** Active sessions for the member's own security page, current flagged. */
export async function listSessions(userId: string, currentSessionId?: string) {
  const rows = await prisma.session.findMany({
    where: {
      userId,
      revokedAt: null,
      idleExpiresAt: { gt: new Date() },
      absoluteExpiresAt: { gt: new Date() },
      expiresAt: { gt: new Date() },
    },
    select: {
      id: true,
      createdAt: true,
      lastUsedAt: true,
      userAgent: true,
    },
    orderBy: [{ lastUsedAt: 'desc' }, { createdAt: 'desc' }],
  });
  return rows.map((row) => ({
    ...row,
    current: row.id === currentSessionId,
  }));
}

/**
 * Revokes every active session except the caller's. Returns the count so the
 * password and email-change flows can report what happened without a second
 * query. The conditional `id: { not }` keeps the current token working.
 */
export async function revokeOtherSessions(
  userId: string,
  keepSessionId: string | undefined,
  tx?: Prisma.TransactionClient
): Promise<number> {
  const result = await (tx ?? prisma).session.updateMany({
    where: {
      userId,
      revokedAt: null,
      ...(keepSessionId ? { id: { not: keepSessionId } } : {}),
    },
    data: revokedSessionData(),
  });
  await dropPushSubscriptions(userId, tx);
  await invalidateUserSessionsCache(userId);
  return result.count;
}

/** Ownership is part of the predicate, so another member's id cannot revoke it. */
export async function revokeUserSession(
  userId: string,
  sessionId: string
): Promise<boolean> {
  const result = await prisma.session.updateMany({
    where: { id: sessionId, userId, revokedAt: null },
    data: revokedSessionData(),
  });
  if (result.count > 0) {
    await dropPushSubscriptions(userId);
    await invalidateSessionCache(sessionId);
  }
  return result.count > 0;
}
