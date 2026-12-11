import { Request, Response, NextFunction } from 'express';
import { verifyToken } from '../utils/jwt';
import { prisma } from '../db/prisma';
import { recordAuthUnauthorized } from '../services/authMetrics';
import { config } from '../config';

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
export type SessionState = 'active' | 'suspended' | 'invalid';

export async function sessionState(decoded: {
  userId: string;
  sid?: string;
}): Promise<SessionState> {
  if (!decoded.sid) return 'invalid';
  const session = await prisma.session.findUnique({
    where: { id: decoded.sid },
    select: {
      userId: true,
      revokedAt: true,
      lastUsedAt: true,
      idleExpiresAt: true,
      absoluteExpiresAt: true,
      expiresAt: true,
      user: { select: { deletedAt: true, suspendedAt: true, suspendedUntil: true } }
    }
  });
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
        id: decoded.sid,
        revokedAt: null,
        lastUsedAt: { lt: new Date(touchAfter) },
        idleExpiresAt: { gt: now },
        absoluteExpiresAt: { gt: now },
      },
      data: { lastUsedAt: now, idleExpiresAt },
    });
  }
  return 'active';
}

export async function hasActiveSession(decoded: {
  userId: string;
  sid?: string;
}): Promise<boolean> {
  return (await sessionState(decoded)) === 'active';
}

/** A suspension is active until explicitly lifted or its `suspendedUntil` passes. */
export function isSuspended(user: {
  suspendedAt: Date | null;
  suspendedUntil: Date | null;
}): boolean {
  if (!user.suspendedAt) return false;
  return !user.suspendedUntil || user.suspendedUntil.getTime() > Date.now();
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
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
  let active: boolean;
  try {
    active = await hasActiveSession(decoded);
  } catch (error) {
    return next(error);
  }
  if (!active) {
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

  next();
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
  if (state === 'suspended') {
    // A suspended member is still allowed to browse public routes as a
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
