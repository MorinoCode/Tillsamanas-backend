import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { prisma } from '../../db/prisma';
import { verifyToken } from '../../utils/jwt';
import { serializeUser } from '../../utils/serializeUser';
import { config } from '../../config';
import {
  createSession,
  revokeAllSessions,
  revokeSessionById,
  revokeSessionByRefresh,
  rotateSession,
} from '../../services/sessions';
import { touchKnownDevice } from '../../services/devices';
import { recordSecurityEvent } from '../../services/securityAudit';
import {
  recordAuthCsrfRejected,
  recordAuthTokenMismatch,
  recordAuthUnauthorized,
  recordRefreshOutcome,
} from '../../services/authMetrics';
import { kickEmailOutbox } from '../../services/emailOutbox';
import { lockUserRow } from '../../services/userLocks';
import type { AuthenticatedRequest } from '../../middlewares/auth';
import { isSuspended } from '../../middlewares/auth';
import {
  clearRefreshCookie,
  cookieRequestAllowed,
  refreshTokenFromCookie,
  refreshTokensMatch,
  setRefreshCookie,
} from '../../services/refreshCookie';
import {
  bodyRefreshSchema,
  closeSessionSockets,
  cookieRefreshSchema,
  issueAccessToken,
  loginSchema,
} from './auth.shared';

export const sessionHandlers = {
  async login(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, password } = loginSchema.parse(req.body);

      const user = await prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
      });
      if (!user || user.deletedAt) {
        recordAuthUnauthorized();
        return res.status(401).json({
          success: false,
          message: 'Invalid email or password',
        });
      }

      const isValid = await bcrypt.compare(password, user.password ?? '');
      if (!isValid) {
        recordAuthUnauthorized();
        return res.status(401).json({
          success: false,
          message: 'Invalid email or password',
        });
      }

      // Check the password first: a suspended-account response for any
      // password would confirm that the address exists.
      if (isSuspended(user)) {
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_SUSPENDED',
          message: 'This account is suspended. Contact the safety team if you believe this is a mistake.',
        });
      }

      // Password verified — issue session directly (MFA removed).

      // Serialize completion with account erasure: the erasure transaction
      // takes the same per-user advisory lock before deleting devices and
      // queued mail, so either this login finishes first (and erasure cleans it
      // up) or it sees deletedAt and creates no session, device row or email
      // after deletion. A `FOR UPDATE` row lock here would block the foreign
      // key check of the security-event insert until the transaction times out.
      const session = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${user.id}))::text AS locked`;
        const locked = (await tx.$queryRaw`SELECT id, "deletedAt", "password" FROM "User" WHERE id = ${user.id}`) as Array<{
          id: string;
          deletedAt: Date | null;
          password: string | null;
        }>;
        if (!locked.length || locked[0].deletedAt) return null;
        // The bcrypt check ran before the lock; a reset or password change
        // under the same lock must win over this in-flight login.
        if (locked[0].password !== user.password) return null;
        const issued = await createSession(
          user.id,
          req.get('user-agent') ?? undefined,
          tx
        );
        // The session exists first; a notification failure is logged but must
        // never turn a successful password login into an error.
        try {
          await touchKnownDevice(user, req, { alertOnNew: true, tx });
        } catch (err) {
          console.error('[security] login device could not be recorded:', (err as Error).message);
        }
        return issued;
      });
      if (!session) {
        recordAuthUnauthorized();
        return res.status(401).json({
          success: false,
          message: 'Invalid email or password',
        });
      }
      // A new-device alert was written through the login transaction; its row
      // only becomes visible at commit, so start the immediate drain now.
      kickEmailOutbox();
      const accessToken = await issueAccessToken(user, session.sessionId);
      setRefreshCookie(res, session.refreshToken, session.expiresAt);

      return res.status(200).json({
        success: true,
        message: 'Login successful',
        data: {
          token: accessToken,
          ...(config.authRefreshCookie ? {} : { refreshToken: session.refreshToken }),
          refreshExpiresAt: session.expiresAt.toISOString(),
          user: serializeUser(user),
        },
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Rotates the refresh token. The old token stops working immediately, so a
   * leaked refresh token cannot be replayed after the legitimate client uses it.
   */
  async refresh(req: Request, res: Response, next: NextFunction) {
    try {
      // In cookie mode the body is optional because the cookie carries the
      // credential. Flag-off keeps the legacy required-body schema.
      const parsed = (config.authRefreshCookie ? cookieRefreshSchema : bodyRefreshSchema).parse(
        req.body
      );
      const cookieToken = refreshTokenFromCookie(req);
      const bodyToken = parsed.refreshToken ?? '';
      const cookiePath = Boolean(config.authRefreshCookie && cookieToken);

      if (cookiePath) {
        if (!cookieRequestAllowed(req)) {
          recordAuthCsrfRejected();
          recordRefreshOutcome('rejected');
          return res.status(403).json({
            success: false,
            code: 'CSRF_REJECTED',
            message: 'Request origin is not allowed',
          });
        }
        if (bodyToken && !refreshTokensMatch(cookieToken!, bodyToken)) {
          recordAuthTokenMismatch();
          recordAuthUnauthorized();
          recordRefreshOutcome('rejected');
          return res.status(401).json({
            success: false,
            code: 'REFRESH_TOKEN_MISMATCH',
            message: 'Refresh credentials do not match',
          });
        }
      }

      const refreshToken = cookieToken || bodyToken;
      if (!refreshToken) {
        // In cookie mode, a guest tab booting without a refresh cookie probes
        // /auth/refresh once with an empty body. That is normal unauthenticated
        // traffic, not an auth failure or token-rejection incident. In body
        // mode the schema already rejects a missing token with 400.
        return res.status(401).json({
          success: false,
          code: 'NO_SESSION',
          message: 'Session expired. Sign in again.',
        });
      }

      // Grace exists for the one shared browser cookie. The body token belongs
      // to a single native client, whose contract must not change.
      const rotated = await rotateSession(
        refreshToken,
        req.get('user-agent') ?? undefined,
        cookiePath ? config.refreshRotationGraceSeconds * 1000 : 0
      );
      // `reused` means an old token arrived after the grace window; the service
      // already revoked the family, so the browser must lose the cookie too.
      // A concurrent request inside grace is a 200 with the winner's token.
      if (!rotated || rotated.outcome === 'reused') {
        recordRefreshOutcome(rotated?.outcome === 'reused' ? 'reuse' : 'rejected');
        recordAuthUnauthorized();
        if (cookiePath) clearRefreshCookie(res);
        return res.status(401).json({ success: false, message: 'Session expired. Sign in again.' });
      }

      const user = await prisma.user.findUnique({ where: { id: rotated.userId } });
      if (!user || user.deletedAt || isSuspended(user)) {
        await revokeSessionById(rotated.sessionId);
        await closeSessionSockets(rotated.userId, { onlySessionId: rotated.sessionId });
        recordRefreshOutcome('rejected');
        recordAuthUnauthorized();
        if (cookiePath) clearRefreshCookie(res);
        return res.status(401).json({ success: false, message: 'Session expired. Sign in again.' });
      }

      recordRefreshOutcome(rotated.outcome);
      if (cookiePath) setRefreshCookie(res, rotated.refreshToken, rotated.expiresAt);

      return res.status(200).json({
        success: true,
        data: {
          token: await issueAccessToken(user, rotated.sessionId),
          // A cookie-path response must never hand JavaScript the new refresh
          // token. The native body path keeps its existing shape.
          ...(cookiePath ? {} : { refreshToken: rotated.refreshToken }),
          refreshExpiresAt: rotated.expiresAt.toISOString(),
          user: serializeUser(user),
        },
      });
    } catch (err) {
      next(err);
    }
  },

  async logout(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const cookieToken = refreshTokenFromCookie(req);
      const bodyToken =
        typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : '';

      if (config.authRefreshCookie && cookieToken) {
        if (!cookieRequestAllowed(req)) {
          recordAuthCsrfRejected();
          return res.status(403).json({
            success: false,
            code: 'CSRF_REJECTED',
            message: 'Request origin is not allowed',
          });
        }
        if (bodyToken && !refreshTokensMatch(cookieToken, bodyToken)) {
          recordAuthTokenMismatch();
          recordAuthUnauthorized();
          return res.status(401).json({
            success: false,
            code: 'REFRESH_TOKEN_MISMATCH',
            message: 'Refresh credentials do not match',
          });
        }
      }

      // The route is intentionally open to an expired access token so logout
      // still works. If a valid bearer is present, revoke its session too; the
      // refresh token alone is not always sent (for example after a reload).
      let sessionId = req.user?.sessionId;
      if (!sessionId) {
        const header = req.headers.authorization;
        if (header?.startsWith('Bearer ')) {
          try {
            sessionId = verifyToken(header.slice('Bearer '.length).trim()).sid;
          } catch {
            // Expired or invalid bearer: the refresh token below is the fallback.
          }
        }
      }
      const revokedSessions = new Map<string, { userId: string; sessionId: string }>();
      if (sessionId) {
        const revoked = await revokeSessionById(sessionId);
        const ownerId = revoked?.userId ?? req.user?.id;
        if (ownerId) revokedSessions.set(`${ownerId}:${sessionId}`, { userId: ownerId, sessionId });
      }
      const refreshToken = cookieToken || bodyToken;
      if (refreshToken) {
        const revoked = await revokeSessionByRefresh(refreshToken);
        if (revoked) revokedSessions.set(`${revoked.userId}:${revoked.sessionId}`, revoked);
      }
      // The revoked session may still hold an open socket; close it so room
      // events stop immediately. A single logout only closes that session.
      for (const target of revokedSessions.values()) {
        await closeSessionSockets(target.userId, { onlySessionId: target.sessionId });
      }
      // Idempotent: even an already-expired cookie is removed from the browser.
      clearRefreshCookie(res);

      return res.status(200).json({ success: true, message: 'Signed out' });
    } catch (err) {
      next(err);
    }
  },

  async logoutAll(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const revoked = await prisma.$transaction(async (tx) => {
        await lockUserRow(tx, req.user!.id);
        await tx.user.update({
          where: { id: req.user!.id },
          data: { calendarTokenVersion: { increment: 1 } },
        });
        return revokeAllSessions(req.user!.id, tx);
      });
      clearRefreshCookie(res);
      // A revoked access token is rejected on its next request, but an already
      // open socket would keep receiving room events. Close every socket in the
      // family, including this device, because logout-all includes the caller.
      await closeSessionSockets(req.user!.id, {});
      await recordSecurityEvent({
        userId: req.user!.id,
        event: 'SESSIONS_REVOKED',
        sessionId: req.user!.sessionId,
        ip: req.ip,
        userAgent: req.get('user-agent'),
        metadata: { revoked, scope: 'all' },
      });
      return res.status(200).json({
        success: true,
        message: 'Signed out on all devices',
        data: { revoked, current: true },
      });
    } catch (err) {
      next(err);
    }
  },
};
