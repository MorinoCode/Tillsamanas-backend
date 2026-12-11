import { Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { prisma } from '../../db/prisma';
import { config } from '../../config';
import { ModeratorRequest } from '../../middlewares/moderatorAuth';
import {
  MFA_CHALLENGE_TTL_SECONDS,
  generateModeratorChallenge,
  generateModeratorToken,
  verifyModeratorChallenge,
} from '../../utils/moderatorJwt';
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
import {
  consumeModeratorMfaChallenge,
  createModeratorMfaChallenge,
  findUsableModeratorMfaChallenge,
  recordModeratorMfaChallengeFailure,
} from '../../services/moderatorMfaChallenges';
import { alertModeratorSecurity } from '../../services/moderatorAlerts';
import {
  clearModeratorCookie,
  moderatorCookieRequestAllowed,
  setModeratorCookie,
} from '../../services/moderatorCookie';
import { loginSchema, mfaSchema, reauthSchema, verifySecondFactor } from './moderation.shared';

/** Sign-in, second factor, re-authentication and console sessions. */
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

      if (!moderator.mfaEnabled || !moderator.totpSecretEnc) {
        await recordAuth('LOGIN_FAILED', moderator.id, 'mfa_not_enrolled');
        await alertModeratorSecurity({
          kind: 'failed_login',
          moderatorId: moderator.id,
          email: moderator.email,
          ip,
          userAgent,
        });
        return res.status(403).json({
          success: false,
          code: 'MFA_ENROLLMENT_REQUIRED',
          message: 'MFA is not enrolled for this moderator. Ask an operator to enroll an authenticator.',
        });
      }

      const challengeId = await createModeratorMfaChallenge(moderator.id);
      const challengeToken = generateModeratorChallenge(moderator.id, challengeId);
      await recordAuth('MFA_CHALLENGE_ISSUED', moderator.id, 'password_verified');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({
        success: true,
        data: {
          mfaRequired: true,
          challengeToken,
          expiresInSeconds: MFA_CHALLENGE_TTL_SECONDS,
        },
      });
    } catch (err) {
      next(err);
    }
  },

  async mfa(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = mfaSchema.parse(req.body);
      let challenge;
      try {
        challenge = verifyModeratorChallenge(body.challengeToken);
      } catch {
        return res.status(401).json({ success: false, message: 'Sign-in challenge expired. Sign in again.' });
      }

      const challengeRow = await findUsableModeratorMfaChallenge(
        challenge.challengeId,
        challenge.moderatorId
      );
      if (!challengeRow) {
        // The signed token can still identify the account even when its
        // server-side row was consumed/expired. Keep replay attempts in the
        // audit trail instead of returning an unaudited 401.
        const owner = await prisma.moderator.findUnique({
          where: { id: challenge.moderatorId },
          select: { id: true, email: true },
        });
        if (owner) {
          const ip = req.moderationIp || null;
          const userAgent = String(req.headers['user-agent'] || '').slice(0, 300) || null;
          await recordModeratorAuthEvent({
            moderatorId: owner.id,
            email: owner.email,
            event: 'MFA_FAILED',
            ip,
            userAgent,
            reason: 'challenge_invalid',
          });
          await alertModeratorSecurity({
            kind: 'mfa_failed',
            moderatorId: owner.id,
            email: owner.email,
            ip,
            userAgent,
          });
        }
        return res.status(401).json({
          success: false,
          code: 'MFA_CHALLENGE_INVALID',
          message: 'Sign-in challenge expired or already used. Sign in again.',
        });
      }

      const moderator = await prisma.moderator.findUnique({
        where: { id: challenge.moderatorId },
        select: {
          id: true,
          email: true,
          name: true,
          isActive: true,
          mfaEnabled: true,
          totpSecretEnc: true,
          recoveryCodeHashes: true,
          lastTotpStep: true,
        },
      });
      if (!moderator || !moderator.isActive || !moderator.mfaEnabled) {
        return res.status(401).json({ success: false, message: 'Moderator account unavailable' });
      }
      const ip = req.moderationIp || null;
      const userAgent = String(req.headers['user-agent'] || '').slice(0, 300) || null;
      const method = await verifySecondFactor(moderator, body.code);
      if (!method) {
        await recordModeratorMfaChallengeFailure(challengeRow.id);
        await recordModeratorAuthEvent({
          moderatorId: moderator.id,
          email: moderator.email,
          event: 'MFA_FAILED',
          ip,
          userAgent,
          reason: 'bad_code',
        });
        await alertModeratorSecurity({
          kind: 'mfa_failed',
          moderatorId: moderator.id,
          email: moderator.email,
          ip,
          userAgent,
        });
        return res.status(401).json({ success: false, code: 'MFA_INVALID', message: 'Invalid authenticator or recovery code.' });
      }

      // Consume before creating a session. A concurrent replay can verify the
      // same code but cannot consume the same challenge twice.
      const consumed = await consumeModeratorMfaChallenge(challengeRow.id);
      if (!consumed) {
        await recordModeratorAuthEvent({
          moderatorId: moderator.id,
          email: moderator.email,
          event: 'MFA_FAILED',
          ip,
          userAgent,
          reason: 'challenge_replayed',
        });
        return res.status(401).json({
          success: false,
          code: 'MFA_CHALLENGE_INVALID',
          message: 'Sign-in challenge expired or already used. Sign in again.',
        });
      }

      const alreadySeenIp = await prisma.moderatorSession.findFirst({
        where: { moderatorId: moderator.id, ip },
        select: { id: true },
      });
      const session = await createModeratorSession({ moderatorId: moderator.id, ip, userAgent });
      await prisma.moderator.update({
        where: { id: moderator.id },
        data: { lastLoginAt: new Date() },
      });
      await recordModeratorAuthEvent({
        moderatorId: moderator.id,
        email: moderator.email,
        event: 'MFA_SUCCEEDED',
        sessionId: session.id,
        ip,
        userAgent,
        reason: method,
      });
      await recordModeratorAuthEvent({
        moderatorId: moderator.id,
        email: moderator.email,
        event: 'LOGIN_SUCCEEDED',
        sessionId: session.id,
        ip,
        userAgent,
      });
      if (method === 'recovery') {
        await recordModeratorAuthEvent({
          moderatorId: moderator.id,
          email: moderator.email,
          event: 'RECOVERY_CODE_USED',
          sessionId: session.id,
          ip,
          userAgent,
        });
        await alertModeratorSecurity({
          kind: 'recovery_code_used',
          moderatorId: moderator.id,
          email: moderator.email,
          ip,
          userAgent,
        });
      }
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
      // The console reads this HttpOnly cookie; the token in the body remains
      // for explicit non-browser clients that use the bearer contract.
      setModeratorCookie(res, token, session.absoluteExpiresAt);
      // A browser console must never receive the token in JSON; the HttpOnly
      // cookie is its only transport. Bearer clients do not send the fetch
      // marker, so they keep the explicit token contract.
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

  /** Fresh password + second factor for a high-risk moderation mutation. */
  async reauth(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = reauthSchema.parse(req.body);
      const moderator = await prisma.moderator.findUnique({
        where: { id: req.moderator!.id },
        select: {
          id: true,
          email: true,
          passwordHash: true,
          totpSecretEnc: true,
          recoveryCodeHashes: true,
          lastTotpStep: true,
          isActive: true,
          mfaEnabled: true,
        },
      });
      if (!moderator || !moderator.isActive || !moderator.mfaEnabled) {
        return res.status(401).json({ success: false, message: 'Moderator account unavailable' });
      }
      const passwordOk = await bcrypt.compare(body.password, moderator.passwordHash);
      const method = passwordOk
        ? await verifySecondFactor(moderator, body.code, { allowCurrentStep: true })
        : null;
      if (!passwordOk || !method) {
        await recordModeratorAuthEvent({
          moderatorId: moderator.id,
          email: moderator.email,
          event: 'REAUTH_FAILED',
          sessionId: req.moderatorSession!.id,
          ip: req.moderationIp || null,
          userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
          reason: passwordOk ? 'bad_code' : 'bad_password',
        });
        await alertModeratorSecurity({
          kind: 'mfa_failed',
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
        reason: method,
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
