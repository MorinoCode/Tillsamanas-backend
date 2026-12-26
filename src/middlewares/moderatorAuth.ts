import { Request, Response, NextFunction } from 'express';
import { prisma } from '../db/prisma';
import { config } from '../config';
import { verifyModeratorToken } from '../utils/moderatorJwt';
import {
  getModeratorClientIp,
  isModeratorIpAllowed,
} from '../services/moderatorNetwork';
import {
  hasRecentReauth,
  markModeratorSessionDrift,
  validateModeratorSession,
  type ActiveModeratorSession,
} from '../services/moderatorSessions';
import { recordModeratorAuthEvent } from '../services/moderatorAudit';
import { alertModeratorSecurity } from '../services/moderatorAlerts';
import {
  clearModeratorCookie,
  moderatorAuthOriginAllowed,
  moderatorCookieRequestAllowed,
  moderatorTokenFromCookie,
} from '../services/moderatorCookie';

export interface ModeratorRequest extends Request {
  moderationIp?: string;
  moderator?: {
    id: string;
    email: string;
    name: string;
  };
  moderatorSession?: ActiveModeratorSession;
}

/**
 * The moderation router is not a public admin surface. In production the
 * allowlist is mandatory (config refuses to boot without it). The IP is read
 * through the trusted-proxy helper, never directly from a spoofable header.
 */
export function moderatorNetworkGuard(req: ModeratorRequest, res: Response, next: NextFunction) {
  const ip = getModeratorClientIp(req);
  req.moderationIp = ip;
  if (!isModeratorIpAllowed(ip)) {
    return res.status(403).json({ success: false, message: 'Moderation access denied' });
  }
  return next();
}

export function moderatorLoginOriginGuard(
  req: ModeratorRequest,
  res: Response,
  next: NextFunction
) {
  if (moderatorAuthOriginAllowed(req)) return next();
  return res.status(403).json({
    success: false,
    code: 'CSRF_REJECTED',
    message: 'Moderator request origin is not allowed',
  });
}

/**
 * Login CSRF guard for the member auth routes that can set a refresh cookie.
 * A request with no Origin is a native/API client; a browser Origin must be one
 * of the configured web origins, otherwise a cross-site form POST could bind
 * the victim's browser to the attacker's account.
 */
export function memberAuthOriginGuard(req: Request, res: Response, next: NextFunction) {
  const origin = req.headers.origin;
  if (!origin || config.corsOrigin.includes(origin)) return next();
  return res.status(403).json({
    success: false,
    code: 'CSRF_REJECTED',
    message: 'Request origin is not allowed',
  });
}

export async function requireModerator(
  req: ModeratorRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const ip = req.moderationIp || getModeratorClientIp(req);
    req.moderationIp = ip;
    if (!isModeratorIpAllowed(ip)) {
      return res.status(403).json({ success: false, message: 'Moderation access denied' });
    }

    const header = req.headers.authorization;
    const bearer = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    const cookieToken = moderatorTokenFromCookie(req);
    // A cookie is the console's transport. Any Authorization header keeps the
    // explicit bearer contract, including its malformed-header rejection.
    const fromCookie = !header && Boolean(cookieToken);
    const token = bearer || (!header ? cookieToken : null);
    if (!token) {
      return res.status(401).json({ success: false, message: 'Moderator token required' });
    }
    if (fromCookie && !moderatorCookieRequestAllowed(req)) {
      return res.status(403).json({
        success: false,
        code: 'CSRF_REJECTED',
        message: 'Moderator request origin is not allowed',
      });
    }
    const payload = verifyModeratorToken(token);
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 300) || null;
    const session = await validateModeratorSession(
      payload.sessionId,
      payload.moderatorId,
      ip,
      userAgent
    );
    if (!session) {
      if (fromCookie) clearModeratorCookie(res);
      return res.status(401).json({
        success: false,
        code: 'SESSION_REVOKED',
        message: 'Moderator session expired or revoked. Sign in again.',
      });
    }

    const moderator = await prisma.moderator.findUnique({
      where: { id: payload.moderatorId },
      select: { id: true, email: true, name: true, isActive: true },
    });
    if (!moderator?.isActive) {
      return res.status(401).json({ success: false, message: 'Moderator account is disabled' });
    }
    req.moderator = { id: moderator.id, email: moderator.email, name: moderator.name };
    req.moderatorSession = session;

    // A valid bearer token used from a different allowlisted address/device is
    // still a security event. Record it once (the session row is updated) and
    // alert on either kind of drift; do not hard-bind because operators can
    // roam between approved networks.
    if (session.drift) {
      const reason = session.drift.ip
        ? session.drift.userAgent
          ? 'session_ip_and_device_changed'
          : 'session_ip_changed'
        : 'session_device_changed';
      const audit = await recordModeratorAuthEvent({
        moderatorId: moderator.id,
        email: moderator.email,
        event: 'NEW_IP',
        sessionId: session.id,
        ip,
        userAgent,
        reason,
      });
      // Only advance the stored fingerprint after the audit row exists. If the
      // audit write fails, the next request retries the drift detection rather
      // than silently losing the evidence.
      if (audit) await markModeratorSessionDrift(session.id, ip, userAgent);
      await alertModeratorSecurity({
        kind: 'session_drift',
        moderatorId: moderator.id,
        email: moderator.email,
        ip,
        userAgent,
        dedupeVariant: session.drift.ip ? 'ip' : 'device',
      });
    }
    return next();
  } catch {
    if (!req.headers.authorization && moderatorTokenFromCookie(req)) {
      clearModeratorCookie(res);
    }
    return res.status(401).json({ success: false, message: 'Invalid or expired moderator token' });
  }
}

/**
 * High-risk moderation actions need an explicit password confirmation. A login
 * creates the session without setting reauthenticatedAt, so the first
 * destructive action must step up too.
 */
export function requireRecentReauth(
  req: ModeratorRequest,
  res: Response,
  next: NextFunction
) {
  if (!req.moderatorSession || !hasRecentReauth(req.moderatorSession)) {
    return res.status(403).json({
      success: false,
      code: 'REAUTH_REQUIRED',
      message: 'Confirm your password before this action.',
    });
  }
  return next();
}
