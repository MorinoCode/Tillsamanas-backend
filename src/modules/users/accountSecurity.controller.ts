import type { Response, NextFunction } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { prisma } from '../../db/prisma';
import type { AuthenticatedRequest } from '../../middlewares/auth';
import {
  listSessions,
  revokeOtherSessions,
  revokeUserSession,
} from '../../services/sessions';
import { requestEmailChange } from '../../services/emailChange';
import { recordSecurityEvent } from '../../services/securityAudit';
import { clearRefreshCookie } from '../../services/refreshCookie';
import { disconnectSessionSockets, getSocketIO } from '../chat/chat.gateway';
import { isLanguage, type Language } from '../../services/lang';
import { lockUserRow } from '../../services/userLocks';

const emailChangeSchema = z.object({
  newEmail: z.string().trim().email('Invalid email address').transform((value) => value.toLowerCase()),
  currentPassword: z.string().min(1, 'Current password is required').max(200),
  lang: z.enum(['fa', 'sv', 'en']).optional(),
});

function auditContext(req: AuthenticatedRequest) {
  return {
    sessionId: req.user?.sessionId,
    ip: req.ip,
    userAgent: req.get('user-agent'),
  };
}

export const AccountSecurityController = {
  async listSessions(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const sessions = await listSessions(req.user!.id, req.user!.sessionId);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({ success: true, data: sessions });
    } catch (err) {
      next(err);
    }
  },

  async revokeSession(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const sessionId = req.params.id;
      const revoked = await revokeUserSession(req.user!.id, sessionId);
      if (!revoked) {
        // Another member's session id and an unknown id look identical.
        return res.status(404).json({ success: false, message: 'Session not found' });
      }
      await recordSecurityEvent({
        userId: req.user!.id,
        event: 'SESSION_REVOKED',
        ...auditContext(req),
        metadata: { revokedSessionId: sessionId },
      });
      const current = sessionId === req.user!.sessionId;
      // The HttpOnly cookie can only be cleared by this response. Without this
      // the current device would keep a dead refresh credential until reload.
      if (current) clearRefreshCookie(res);
      const io = getSocketIO();
      if (io) {
        await disconnectSessionSockets(io, req.user!.id, { onlySessionId: sessionId });
      }
      return res.status(200).json({
        success: true,
        data: { revoked: 1, current },
      });
    } catch (err) {
      next(err);
    }
  },

  async revokeOtherSessions(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const revoked = await prisma.$transaction(async (tx) => {
        await lockUserRow(tx, req.user!.id);
        return revokeOtherSessions(req.user!.id, req.user!.sessionId, tx);
      });
      const io = getSocketIO();
      if (io) {
        await disconnectSessionSockets(io, req.user!.id, {
          keepSessionId: req.user!.sessionId,
        });
      }
      await recordSecurityEvent({
        userId: req.user!.id,
        event: 'SESSIONS_REVOKED',
        ...auditContext(req),
        metadata: { revoked },
      });
      return res.status(200).json({ success: true, data: { revoked } });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Always answers the same 200 shape after the current password is verified.
   * Whether the new address is free, already the member's, or owned by someone
   * else is not observable; only the owner of both inboxes can complete it.
   */
  async requestEmailChange(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const parsed = emailChangeSchema.parse(req.body);
      const user = await prisma.user.findUnique({
        where: { id: req.user!.id },
        select: { id: true, email: true, password: true, locale: true },
      });
      if (!user || !user.email) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      const passwordHash = user.password ?? '';
      const passwordOk = await bcrypt.compare(parsed.currentPassword, passwordHash);
      if (!passwordOk) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_CURRENT_PASSWORD',
          message: 'Current password is incorrect',
        });
      }

      const lang: Language = isLanguage(parsed.lang)
        ? parsed.lang
        : isLanguage(user.locale)
          ? user.locale
          : 'en';
      await requestEmailChange({
        userId: user.id,
        oldEmail: user.email,
        newEmail: parsed.newEmail,
        verifiedPasswordHash: passwordHash,
        lang,
        locale: user.locale,
        ...auditContext(req),
      });

      return res.status(200).json({
        success: true,
        message: 'If the address can be changed, confirmation links have been sent.',
      });
    } catch (err) {
      next(err);
    }
  },
};
