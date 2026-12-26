import { Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { prisma } from '../../db/prisma';
import { config } from '../../config';
import { ModeratorRequest } from '../../middlewares/moderatorAuth';
import { generateModeratorToken } from '../../utils/moderatorJwt';
import {
  createModeratorSession,
  listModeratorSessions,
  markSessionReauthenticated,
  revokeModeratorSession,
  revokeOtherModeratorSessions,
} from '../../services/moderatorSessions';
import {
  listModeratorAuthEvents,
  recordModeratorAuthEvent,
} from '../../services/moderatorAudit';
import { alertModeratorSecurity } from '../../services/moderatorAlerts';
import {
  clearModeratorCookie,
  moderatorCookieRequestAllowed,
  setModeratorCookie,
} from '../../services/moderatorCookie';
import { loginSchema, reauthSchema } from './moderation.shared';

/** Sign-in, re-authentication and console sessions. */
export const authMethods = {
  async login(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = loginSchema.parse(req.body);
      const userAgent = String(req.headers['user-agent'] || '').slice(0, 300) || null;
      const ip = req.moderationIp || null;
      const recordAuth = async (
        event: Parameters<typeof recordModeratorAuthEvent>[0]['event'],
        moderatorId: string | null,
        reason: string | null,
        metadata?: Prisma.InputJsonValue
      ) =>
        recordModeratorAuthEvent({
          moderatorId,
          email: body.email,
          event,
          ip,
          userAgent,
          reason,
          metadata,
        });

      const moderator = await prisma.moderator.findUnique({
        where: { email: body.email },
      });
      // Same response for unknown email, disabled account and bad password: no
      // account oracle. The audit row still records the real reason internally.
      const valid = moderator
        ? await bcrypt.compare(body.password, moderator.passwordHash)
        : false;
      if (!moderator || !moderator.isActive || !valid) {
        const reason = !moderator ? 'unknown_email' : !moderator.isActive ? 'disabled' : 'bad_password';
        await recordAuth('LOGIN_FAILED', moderator?.id ?? null, reason);
        if (moderator && reason === 'bad_password') {
          await alertModeratorSecurity({
            kind: 'failed_login',
            moderatorId: moderator.id,
            email: moderator.email,
            ip,
            userAgent,
          });
        }
        return res.status(401).json({ success: false, message: 'Invalid moderator credentials' });
      }

      // Re-check passwordHash inside the row lock so credential rotation
      // cannot race with session issuance.
      const completion = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Moderator" WHERE id = ${moderator.id} FOR UPDATE`;
        const current = await tx.moderator.findUnique({
          where: { id: moderator.id },
          select: { passwordHash: true, isActive: true },
        });
        if (!current || !current.isActive || current.passwordHash !== moderator.passwordHash) {
          return null;
        }
        const alreadySeenIp = await tx.moderatorSession.findFirst({
          where: { moderatorId: moderator.id, ip },
          select: { id: true },
        });
        const session = await createModeratorSession(
          { moderatorId: moderator.id, ip, userAgent },
          tx
        );
        await tx.moderator.update({
          where: { id: moderator.id },
          data: { lastLoginAt: new Date() },
        });
        return { alreadySeenIp, session };
      });

      if (!completion) {
        await recordAuth('LOGIN_FAILED', moderator.id, 'credential_changed');
        await alertModeratorSecurity({
          kind: 'failed_login',
          moderatorId: moderator.id,
          email: moderator.email,
          ip,
          userAgent,
        });
        return res.status(401).json({ success: false, message: 'Invalid moderator credentials' });
      }

      const { alreadySeenIp, session } = completion;
      await recordModeratorAuthEvent({
        moderatorId: moderator.id,
        email: moderator.email,
        event: 'LOGIN_SUCCEEDED',
        sessionId: session.id,
        ip,
        userAgent,
      });
      if (!alreadySeenIp) {
        await recordModeratorAuthEvent({
          moderatorId: moderator.id,
          email: moderator.email,
          event: 'NEW_IP',
          sessionId: session.id,
          ip,
          userAgent,
        });
        await alertModeratorSecurity({
          kind: 'new_ip',
          moderatorId: moderator.id,
          email: moderator.email,
          ip,
          userAgent,
        });
      }

      res.setHeader('Cache-Control', 'no-store');
      const token = generateModeratorToken(moderator.id, session.id);
      setModeratorCookie(res, token, session.absoluteExpiresAt);
      const browserConsole = moderatorCookieRequestAllowed(req);
      return res.status(200).json({
        success: true,
        data: {
          ...(browserConsole ? {} : { token }),
          moderator: { id: moderator.id, name: moderator.name, email: moderator.email },
          session: {
            id: session.id,
            idleExpiresAt: session.idleExpiresAt.toISOString(),
            absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
          },
        },
      });
    } catch (err) {
      next(err);
    }
  },

  /** Fresh password confirmation for a high-risk moderation mutation. */
  async reauth(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = reauthSchema.parse(req.body);
      const moderator = await prisma.moderator.findUnique({
        where: { id: req.moderator!.id },
        select: {
          id: true,
          email: true,
          passwordHash: true,
          isActive: true,
        },
      });
      if (!moderator || !moderator.isActive) {
        return res.status(401).json({ success: false, message: 'Moderator account unavailable' });
      }
      const passwordOk = await bcrypt.compare(body.password, moderator.passwordHash);
      if (!passwordOk) {
        await recordModeratorAuthEvent({
          moderatorId: moderator.id,
          email: moderator.email,
          event: 'REAUTH_FAILED',
          sessionId: req.moderatorSession!.id,
          ip: req.moderationIp || null,
          userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
          reason: 'bad_password',
        });
        await alertModeratorSecurity({
          kind: 'failed_login',
          moderatorId: moderator.id,
          email: moderator.email,
          ip: req.moderationIp || null,
          userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
        });
        return res.status(401).json({ success: false, message: 'Re-authentication failed.' });
      }
      const reauthenticatedAt = await markSessionReauthenticated(req.moderatorSession!.id);
      await recordModeratorAuthEvent({
        moderatorId: moderator.id,
        email: moderator.email,
        event: 'REAUTH_SUCCEEDED',
        sessionId: req.moderatorSession!.id,
        ip: req.moderationIp || null,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
        reason: 'password',
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({
        success: true,
        data: {
          reauthenticatedAt: reauthenticatedAt.toISOString(),
          validUntil: new Date(
            reauthenticatedAt.getTime() + config.moderatorReauthMinutes * 60 * 1000
          ).toISOString(),
        },
      });
    } catch (err) {
      next(err);
    }
  },

  async logout(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const session = req.moderatorSession!;
      await revokeModeratorSession(session.id, req.moderator!.id, 'logout');
      await recordModeratorAuthEvent({
        moderatorId: req.moderator!.id,
        email: req.moderator!.email,
        event: 'SESSION_REVOKED',
        sessionId: session.id,
        ip: req.moderationIp || null,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
        reason: 'logout',
      });
      clearModeratorCookie(res);
      return res.status(200).json({ success: true, message: 'Signed out' });
    } catch (err) {
      next(err);
    }
  },

  async sessions(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const rows = await listModeratorSessions(req.moderator!.id, req.moderatorSession!.id);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({ success: true, data: rows });
    } catch (err) {
      next(err);
    }
  },

  async revokeSession(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const sessionId = req.params.id;
      const revoked = await revokeModeratorSession(sessionId, req.moderator!.id, 'session_revoked');
      if (!revoked) {
        return res.status(404).json({ success: false, message: 'Session not found' });
      }
      await recordModeratorAuthEvent({
        moderatorId: req.moderator!.id,
        email: req.moderator!.email,
        event: 'SESSION_REVOKED',
        sessionId,
        ip: req.moderationIp || null,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
        reason: 'session_revoked',
      });
      if (sessionId === req.moderatorSession?.id) {
        clearModeratorCookie(res);
      }
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },

  async revokeOtherSessions(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const count = await revokeOtherModeratorSessions(
        req.moderator!.id,
        req.moderatorSession!.id
      );
      await recordModeratorAuthEvent({
        moderatorId: req.moderator!.id,
        email: req.moderator!.email,
        event: 'SESSION_REVOKED',
        sessionId: req.moderatorSession!.id,
        ip: req.moderationIp || null,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
        reason: 'revoked_other_sessions',
        metadata: { count },
      });
      return res.status(200).json({ success: true, data: { revoked: count } });
    } catch (err) {
      next(err);
    }
  },

  async me(req: ModeratorRequest, res: Response) {
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).json({
      success: true,
      data: {
        ...req.moderator,
        session: req.moderatorSession
          ? {
              id: req.moderatorSession.id,
              reauthenticatedAt: req.moderatorSession.reauthenticatedAt?.toISOString() ?? null,
              idleExpiresAt: req.moderatorSession.idleExpiresAt.toISOString(),
              absoluteExpiresAt: req.moderatorSession.absoluteExpiresAt.toISOString(),
            }
          : null,
      },
    });
  },

  async authEvents(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const limit = Math.min(Math.max(parseInt(String(req.query.limit || '100'), 10) || 100, 1), 200);
      const events = await listModeratorAuthEvents(limit);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({ success: true, count: events.length, data: events });
    } catch (err) {
      next(err);
    }
  },
};
