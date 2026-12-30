import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { prisma } from '../../db/prisma';
import { revokedSessionData } from '../../services/sessions';
import { confirmEmailChange } from '../../services/emailChange';
import { recordSecurityEvent } from '../../services/securityAudit';
import { consumeAuthToken, hashAuthToken } from '../../services/authTokens';
import type { AuthenticatedRequest } from '../../middlewares/auth';
import { clearRefreshCookie } from '../../services/refreshCookie';
import { invalidateUserSessionsCache } from '../../services/sessionCache';
import {
  SALT_ROUNDS,
  changePasswordSchema,
  closeSessionSockets,
  forgotSchema,
  languageOf,
  resetSchema,
  sendPasswordReset,
  sendVerification,
  tokenSchema,
} from './auth.shared';

export const recoveryHandlers = {
  /**
   * Always answers 200: whether an address has an account is not public.
   */
  async forgotPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, lang } = forgotSchema.parse(req.body);
      const user = await prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' }, deletedAt: null },
        select: { id: true, email: true },
      });

      if (user) {
        try {
          await sendPasswordReset(user, languageOf(lang));
        } catch (err) {
          console.error('[auth] password reset email failed:', err);
        }
      }

      return res.status(200).json({
        success: true,
        message: 'If that address has an account, a reset link is on its way.',
      });
    } catch (err) {
      next(err);
    }
  },

  async resetPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { token, password } = resetSchema.parse(req.body);
      const tokenHash = hashAuthToken(token);
      const preview = await prisma.authToken.findUnique({
        where: { tokenHash },
        select: { userId: true },
      });
      if (!preview) {
        return res.status(400).json({
          success: false,
          message: 'This reset link is invalid or has expired. Request a new one.',
        });
      }
      const userId = preview.userId;
      const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

      // A reset means the old sessions and any pending email-change links are
      // suspect. Take the per-user lock first, lock the User row before
      // touching token rows (the same order issueAuthTokenWithCooldown uses,
      // so a reset and a forgot-password mail cannot deadlock), then re-check
      // the account and conditionally claim the token in the same transaction
      // that updates the password.
      const reset = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))::text`;
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
        const owner = await tx.user.findUnique({
          where: { id: userId },
          select: { id: true, deletedAt: true },
        });
        if (!owner || owner.deletedAt) return false;
        const now = new Date();
        const claimed = await tx.authToken.updateMany({
          where: {
            tokenHash,
            type: 'PASSWORD_RESET',
            userId,
            usedAt: null,
            expiresAt: { gt: now },
          },
          data: { usedAt: now },
        });
        if (claimed.count === 0) return false;
        await tx.user.update({
          where: { id: userId },
          data: { password: passwordHash, calendarTokenVersion: { increment: 1 } },
        });
        await tx.session.updateMany({
          where: { userId, revokedAt: null },
          data: revokedSessionData(),
        });
        await tx.pushSubscription.deleteMany({ where: { userId } });
        await tx.emailChangeRequest.deleteMany({ where: { userId } });
        return true;
      });
      if (!reset) {
        return res.status(400).json({
          success: false,
          message: 'This reset link is invalid or has expired. Request a new one.',
        });
      }

      await invalidateUserSessionsCache(userId);
      // Every session was revoked; close their live sockets so nothing keeps
      // streaming private room events to the reset account's old devices.
      await closeSessionSockets(userId, {});
      clearRefreshCookie(res);
      return res.status(200).json({
        success: true,
        message: 'Password updated. Sign in with the new password.',
      });
    } catch (err) {
      next(err);
    }
  },

  async verifyEmail(req: Request, res: Response, next: NextFunction) {
    try {
      const { token } = tokenSchema.parse(req.body);
      const claimed = await consumeAuthToken(token, 'EMAIL_VERIFY');
      if (!claimed) {
        return res.status(400).json({
          success: false,
          message: 'This verification link is invalid or has expired.',
        });
      }
      const owner = await prisma.user.findUnique({
        where: { id: claimed.userId },
        select: { id: true, deletedAt: true },
      });
      if (!owner || owner.deletedAt) {
        return res.status(400).json({
          success: false,
          message: 'This verification link is invalid or has expired.',
        });
      }

      await prisma.user.update({
        where: { id: claimed.userId },
        data: { isVerified: true },
      });

      return res.status(200).json({
        success: true,
        message: 'Email verified.',
      });
    } catch (err) {
      next(err);
    }
  },

  async resendVerification(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: req.user!.id },
        select: { id: true, email: true, isVerified: true },
      });
      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      if (user.isVerified) {
        return res.status(200).json({ success: true, alreadyVerified: true });
      }

      const sent = await sendVerification(user, languageOf(req.body?.lang));
      return res.status(200).json({ success: true, sent });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Changes the password and revokes every other session in one transaction.
   * The access token that made the request belongs to the kept session, so the
   * caller stays signed in while every other device gets 401 immediately.
   */
  async changePassword(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);
      const user = await prisma.user.findUnique({
        where: { id: req.user!.id },
        select: { id: true, password: true },
      });
      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      const passwordOk = await bcrypt.compare(currentPassword, user.password ?? '');
      if (!passwordOk) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_CURRENT_PASSWORD',
          message: 'Current password is incorrect',
        });
      }

      const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
      const keepSessionId = req.user!.sessionId;
      const revoked = await prisma.$transaction(async (tx) => {
        // Serialize with requestEmailChange on the same per-user lock, so an
        // email-change request cannot commit after this rotation's cleanup.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${user.id}))::text`;
        const locked = (await tx.$queryRaw`SELECT "deletedAt", "password" FROM "User" WHERE id = ${user.id}`) as Array<{
          deletedAt: Date | null;
          password: string | null;
        }>;
        // An erasure that won the lock must not receive a new password hash on
        // its tombstone.
        if (!locked.length || locked[0].deletedAt) return 'gone' as const;
        // A reset or another rotation that committed after this request
        // verified the old password must win over this stale change.
        if (locked[0].password !== user.password) return 'stale' as const;
        await tx.user.update({
          where: { id: user.id },
          data: { password: passwordHash, calendarTokenVersion: { increment: 1 } },
        });
        const result = await tx.session.updateMany({
          where: {
            userId: user.id,
            revokedAt: null,
            ...(keepSessionId ? { id: { not: keepSessionId } } : {}),
          },
          data: revokedSessionData(),
        });
        await tx.pushSubscription.deleteMany({ where: { userId: user.id } });
        // Rotating the password must also invalidate any pending two-sided
        // email change: its links were issued under the old credential state.
        await tx.emailChangeRequest.deleteMany({ where: { userId: user.id } });
        // Reset links minted under the old password must stop working.
        await tx.authToken.updateMany({
          where: { userId: user.id, type: 'PASSWORD_RESET', usedAt: null },
          data: { usedAt: new Date() },
        });
        return result.count;
      });
      if (revoked === 'gone') {
        return res.status(404).json({ success: false, message: 'User not found' });
      }
      if (revoked === 'stale') {
        return res.status(401).json({
          success: false,
          code: 'PASSWORD_CHANGED',
          message: 'Your password changed. Sign in again.',
        });
      }

      await invalidateUserSessionsCache(user.id);
      // Other sessions were revoked in the transaction; close their sockets
      // while keeping the caller's own socket connected.
      await closeSessionSockets(user.id, { keepSessionId });

      await recordSecurityEvent({
        userId: user.id,
        event: 'PASSWORD_CHANGED',
        sessionId: req.user!.sessionId,
        ip: req.ip,
        userAgent: req.get('user-agent'),
        metadata: { revokedOtherSessions: revoked },
      });

      return res.status(200).json({
        success: true,
        message: 'Password changed. Other devices were signed out.',
        data: { revokedOtherSessions: revoked },
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Public because the link is opened in a browser that may not have an access
   * token. The token itself is the capability; a successful change revokes all
   * sessions, so the member signs in again with the new address.
   */
  async confirmEmailChange(req: Request, res: Response, next: NextFunction) {
    try {
      const { token } = tokenSchema.parse(req.body);
      const result = await confirmEmailChange({
        token,
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      if (result.outcome === 'invalid') {
        return res.status(400).json({
          success: false,
          message: 'This email-change link is invalid or has expired.',
        });
      }
      if (result.outcome === 'conflict') {
        return res.status(400).json({
          success: false,
          message: 'This change could not be completed. Request a new link.',
        });
      }
      if (result.outcome === 'pending') {
        return res.status(200).json({
          success: true,
          data: { pending: true },
          message: 'Confirmation recorded. Confirm the other address to finish.',
        });
      }
      clearRefreshCookie(res);
      return res.status(200).json({
        success: true,
        data: { changed: true, sessionsRevoked: result.revoked ?? 0 },
        message: 'Email changed. Sign in again with the new address.',
      });
    } catch (err) {
      next(err);
    }
  },
};
