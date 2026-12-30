import { Request, Response, NextFunction } from 'express';
import { verifyToken } from '../utils/jwt';
import { prisma } from '../db/prisma';
import { recordAuthUnauthorized } from '../services/authMetrics';
import { config } from '../config';
import { isProfileComplete } from '../services/profileCompleteness';
import {
  getCachedSessionSnapshot,
  invalidateSessionCache,
} from '../services/sessionCache';

const DAY_MS = 24 * 60 * 60 * 1000;
// Do not write on every request: one update per five active minutes keeps the
// "last active" label close enough while the idle cap remains exact.
const ACTIVITY_TOUCH_MS = 5 * 60 * 1000;

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email?: string;
    name?: string;
    city?: string;
    sessionId?: string;
  };
}

/**
 * JWT auth with a server-side session check. The signature proves who signed
 * the token; the Session row is what makes logout, logout-all and password
 * reset take effect immediately instead of leaving a valid access token alive
 * until it expires.
 */
export type SessionState = 'active' | 'onboarding' | 'suspended' | 'invalid';

export async function sessionState(decoded: {
  userId: string;
  sid?: string;
}): Promise<SessionState> {
  if (!decoded.sid) return 'invalid';
  const sid = decoded.sid;
  const session = await getCachedSessionSnapshot(sid, decoded.userId, () =>
    prisma.session.findUnique({
      where: { id: sid },
      select: {
        userId: true,
        revokedAt: true,
        lastUsedAt: true,
        idleExpiresAt: true,
        absoluteExpiresAt: true,
        expiresAt: true,
        user: {
          select: {
            deletedAt: true,
            suspendedAt: true,
            suspendedUntil: true,
            name: true,
            age: true,
            city: true,
            interests: true,
          },
        },
      },
    })
  );
  if (!session || session.userId !== decoded.userId) return 'invalid';
  if (session.user.deletedAt) return 'invalid';
  // Suspension is checked before revocation: suspending a member revokes their
  // sessions, so requiring an unrevoked session here would turn the public-feed
  // guest case back into a 401. requireAuth still rejects every suspended state.
  if (isSuspended(session.user)) return 'suspended';
  if (session.revokedAt) return 'invalid';
  const now = new Date();
  if (
    session.expiresAt.getTime() <= now.getTime() ||
    session.idleExpiresAt.getTime() <= now.getTime() ||
    session.absoluteExpiresAt.getTime() <= now.getTime()
  ) {
    return 'invalid';
  }

  // Activity extends only the idle cap. The absolute cap stays fixed, so a
  // refresh loop cannot keep a stolen session alive forever.
  const touchAfter = now.getTime() - ACTIVITY_TOUCH_MS;
  if (session.lastUsedAt.getTime() < touchAfter) {
    const idleExpiresAt = new Date(
      Math.min(
        now.getTime() + config.sessionIdleDays * DAY_MS,
        session.absoluteExpiresAt.getTime()
      )
    );
    await prisma.session.updateMany({
      where: {
        id: sid,
        revokedAt: null,
        lastUsedAt: { lt: new Date(touchAfter) },
        idleExpiresAt: { gt: now },
        absoluteExpiresAt: { gt: now },
      },
      data: { lastUsedAt: now, idleExpiresAt },
    });
    await invalidateSessionCache(sid);
  }
  return isProfileComplete(session.user) ? 'active' : 'onboarding';
}

/**
 * Validates many live socket sessions in ONE batched Postgres query instead of
 * N serial `sessionState()` lookups during periodic socket sweeps.
 */
export async function batchCheckActiveSessions(
  sessions: Array<{ userId: string; sid: string }>
): Promise<Set<string>> {
  const uniqueSids = [...new Set(sessions.map((s) => s.sid).filter(Boolean))];
  if (uniqueSids.length === 0) return new Set();

  const rows = await prisma.session.findMany({
    where: { id: { in: uniqueSids } },
    select: {
      id: true,
      userId: true,
      revokedAt: true,
      idleExpiresAt: true,
      absoluteExpiresAt: true,
      expiresAt: true,
      user: {
        select: {
          deletedAt: true,
          suspendedAt: true,
          suspendedUntil: true,
        },
      },
    },
  });

  const byId = new Map(rows.map((row) => [row.id, row]));
  const nowMs = Date.now();
  const active = new Set<string>();

  for (const { userId, sid } of sessions) {
    const row = byId.get(sid);
    if (!row || row.userId !== userId) continue;
    if (row.user.deletedAt || isSuspended(row.user) || row.revokedAt) continue;
    if (
      row.expiresAt.getTime() <= nowMs ||
      row.idleExpiresAt.getTime() <= nowMs ||
      row.absoluteExpiresAt.getTime() <= nowMs
    ) {
      continue;
    }
    active.add(sid);
  }
  return active;
}

/** The session itself is live; a member who is still onboarding has one too. */
export async function hasActiveSession(decoded: {
  userId: string;
  sid?: string;
}): Promise<boolean> {
  const state = await sessionState(decoded);
  return state === 'active' || state === 'onboarding';
}

/** A suspension is active until explicitly lifted or its `suspendedUntil` passes. */
export function isSuspended(user: {
  suspendedAt: Date | null;
  suspendedUntil: Date | null;
}): boolean {
  if (!user.suspendedAt) return false;
  return !user.suspendedUntil || user.suspendedUntil.getTime() > Date.now();
}

async function authenticate(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
  allowOnboarding: boolean
) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    recordAuthUnauthorized();
    return res.status(401).json({
      success: false,
      message: 'Authentication token required (Bearer <token>)'
    });
  }

  const token = authHeader.slice('Bearer '.length).trim();
  let decoded;
  try {
    decoded = verifyToken(token);
  } catch {
    recordAuthUnauthorized();
    return res.status(401).json({
      success: false,
      message: 'Invalid or expired authentication token'
    });
  }

  // A database outage is not a rejected credential. Passing it to the error
  // handler keeps clients from clearing a valid session on a 5xx.
  let state: SessionState;
  try {
    state = await sessionState(decoded);
  } catch (error) {
    return next(error);
  }
  if (state === 'suspended' || state === 'invalid') {
    recordAuthUnauthorized();
    return res.status(401).json({
      success: false,
      message: 'Invalid or expired authentication token'
    });
  }

  if (state === 'onboarding' && !allowOnboarding) {
    return res.status(403).json({
      success: false,
      code: 'ONBOARDING_REQUIRED',
      message: 'Complete your profile (name, age, city and interests) first'
    });
  }

  req.user = {
    id: decoded.userId,
    email: decoded.email,
    sessionId: decoded.sid
  };

  next();
}

/**
 * Member routes. Sign-up collects no name or age, so the 16-99 rule is only
 * proven once onboarding is done; until then the account cannot take part.
 */
export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  return authenticate(req, res, next, false);
}

/**
 * Account routes a member needs before or without onboarding: their own
 * profile, sessions, export, deletion and the profile photo upload.
 */
export function requireAccount(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  return authenticate(req, res, next, true);
}

export async function optionalAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return next();

  const token = authHeader.slice('Bearer '.length).trim();
  let decoded;
  try {
    decoded = verifyToken(token);
  } catch {
    recordAuthUnauthorized();
    return res.status(401).json({
      success: false,
      message: 'Invalid or expired authentication token'
    });
  }
  let state: Awaited<ReturnType<typeof sessionState>>;
  try {
    state = await sessionState(decoded);
  } catch (error) {
    return next(error);
  }
  if (state === 'suspended' || state === 'onboarding') {
    // A suspended member, or one who has not finished onboarding, is still allowed to browse public routes as a
    // guest. requireAuth above keeps rejecting the same token everywhere
    // membership or writes are required.
    return next();
  }
  if (state !== 'active') {
    recordAuthUnauthorized();
    return res.status(401).json({
      success: false,
      message: 'Invalid or expired authentication token'
    });
  }
  req.user = {
    id: decoded.userId,
    email: decoded.email,
    sessionId: decoded.sid
  };
  return next();
}
