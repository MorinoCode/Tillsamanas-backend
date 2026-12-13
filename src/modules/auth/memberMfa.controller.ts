import type { Response, NextFunction } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { prisma } from '../../db/prisma';
import { config } from '../../config';
import type { AuthenticatedRequest } from '../../middlewares/auth';
import { isSuspended } from '../../middlewares/auth';
import { generateToken } from '../../utils/jwt';
import { serializeUser } from '../../utils/serializeUser';
import { createSession, revokeOtherSessions } from '../../services/sessions';
import { touchKnownDevice } from '../../services/devices';
import { recordSecurityEvent } from '../../services/securityAudit';
import { setRefreshCookie } from '../../services/refreshCookie';
import {
  MEMBER_MFA_MAX_PASSKEYS,
  confirmMemberTotpEnrollment,
  consumeMemberMfaChallenge,
  disableMemberMfa,
  findUsableMemberMfaChallenge,
  finishMemberPasskeyLogin,
  finishPasskeyRegistration,
  loadMemberMfaState,
  recordMemberMfaChallengeFailure,
  startMemberLogin,
  startMemberTotpEnrollment,
  startPasskeyRegistration,
  verifyMemberSecondFactor,
} from '../../services/memberMfa';

/**
 * Member MFA: login second-factor verification and authenticated enrollment.
 *
 * The login route is public but password-gated: a challenge exists only after a
 * correct password. No session or refresh cookie is created until a factor is
 * verified and the single-use challenge is consumed.
 */

const challengeIdSchema = z.string().trim().min(1).max(100);

const verifySchema = z.object({
  challengeId: challengeIdSchema,
  code: z.string().trim().min(6).max(32),
});

const passkeyLoginSchema = z.object({
  challengeId: challengeIdSchema,
  response: z.custom<AuthenticationResponseJSON>((value) => typeof value === 'object' && value !== null),
});

const passkeyRegisterSchema = z.object({
  challengeId: challengeIdSchema,
  response: z.custom<RegistrationResponseJSON>((value) => typeof value === 'object' && value !== null),
  name: z.string().trim().max(60).optional(),
});

const disableSchema = z.object({
  password: z.string().min(1, 'Password is required').max(200),
  code: z.string().trim().max(32).optional(),
});

function auditContext(req: AuthenticatedRequest) {
  return {
    sessionId: req.user?.sessionId,
    ip: req.ip,
    userAgent: req.get('user-agent'),
  };
}

function invalidChallenge(res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(401).json({
    success: false,
    code: 'MFA_CHALLENGE_INVALID',
    message: 'Sign-in challenge expired or already used. Sign in again.',
  });
}

/**
 * The one successful exit from a second-factor check. Session creation happens
 * here, after the factor is verified, so no caller can mint a session before it.
 */
async function completeMemberLogin(
  req: AuthenticatedRequest,
  res: Response,
  userId: string,
  method: 'totp' | 'recovery' | 'passkey'
) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.deletedAt || isSuspended(user)) {
    return res.status(401).json({
      success: false,
      code: 'MFA_CHALLENGE_INVALID',
      message: 'Sign-in challenge expired. Sign in again.',
    });
  }

  const session = await createSession(user.id, req.get('user-agent') ?? undefined);
  const accessToken = await generateToken({
    userId: user.id,
    email: user.email ?? undefined,
    sid: session.sessionId,
  });
  setRefreshCookie(res, session.refreshToken, session.expiresAt);
  try {
    await touchKnownDevice(user, req, { alertOnNew: true });
  } catch (err) {
    console.error('[security] MFA login device could not be recorded:', (err as Error).message);
  }

  await recordSecurityEvent({
    userId: user.id,
    event: 'MFA_LOGIN_SUCCEEDED',
    sessionId: session.sessionId,
    ip: req.ip,
    userAgent: req.get('user-agent'),
    metadata: { method },
  });
  if (method === 'recovery') {
    await recordSecurityEvent({
      userId: user.id,
      event: 'RECOVERY_CODE_USED',
      sessionId: session.sessionId,
      ip: req.ip,
      userAgent: req.get('user-agent'),
    });
  }

  res.setHeader('Cache-Control', 'no-store');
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
}

export const MemberMfaController = {
  /** Authenticated: what this account has enrolled, never the secret itself. */
  async status(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const state = await loadMemberMfaState(req.user!.id);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({ success: true, data: state });
    } catch (err) {
      next(err);
    }
  },

  /** Start (or restart) TOTP enrollment. Shown once, never logged. */
  async startTotp(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: req.user!.id },
        select: { id: true, email: true, name: true },
      });
      if (!user || !user.email) {
        return res.status(400).json({
          success: false,
          code: 'EMAIL_REQUIRED',
          message: 'Add an email address before enabling an authenticator app.',
        });
      }
      const state = await loadMemberMfaState(user.id);
      if (state.totp.confirmed) {
        return res.status(409).json({
          success: false,
          code: 'MFA_ALREADY_ENABLED',
          message: 'An authenticator app is already confirmed. Disable MFA first to replace it.',
        });
      }
      const enrollment = await startMemberTotpEnrollment(user.id, user.email);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({
        success: true,
        message: 'Scan the QR code, then confirm a code to finish.',
        data: enrollment,
      });
    } catch (err) {
      next(err);
    }
  },

  /** Confirm the pending TOTP secret with a live code. */
  async confirmTotp(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { code } = z.object({ code: z.string().trim().min(6).max(32) }).parse(req.body);
      const result = await confirmMemberTotpEnrollment(req.user!.id, code);
      if (result === 'missing') {
        return res.status(409).json({
          success: false,
          code: 'MFA_ENROLLMENT_NOT_STARTED',
          message: 'Start authenticator setup first.',
        });
      }
      if (result === 'invalid') {
        await recordSecurityEvent({
          userId: req.user!.id,
          event: 'MFA_FAILED',
          ...auditContext(req),
          metadata: { stage: 'enrollment' },
        });
        return res.status(400).json({
          success: false,
          code: 'MFA_INVALID',
          message: 'That code is not valid. Check the clock on your device and try again.',
        });
      }

      const state = await loadMemberMfaState(req.user!.id);
      await recordSecurityEvent({
        userId: req.user!.id,
        event: 'MFA_ENABLED',
        ...auditContext(req),
        metadata: { method: 'totp' },
      });
      return res.status(200).json({
        success: true,
        message: 'Authenticator confirmed.',
        data: state,
      });
    } catch (err) {
      next(err);
    }
  },

  /** Registration options for a new passkey, bound to one server-side challenge. */
  async passkeyOptions(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: req.user!.id },
        select: { id: true, email: true, name: true },
      });
      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }
      const state = await loadMemberMfaState(user.id);
      // A passkey is an alternative second factor for an account that already
      // has TOTP. Without this invariant a passkey-only account could be
      // reduced to password-only by anyone holding the password.
      if (!state.totp.confirmed) {
        return res.status(409).json({
          success: false,
          code: 'TOTP_REQUIRED',
          message: 'Confirm an authenticator app before adding a passkey.',
        });
      }
      if (state.passkeys.length >= MEMBER_MFA_MAX_PASSKEYS) {
        return res.status(409).json({
          success: false,
          code: 'PASSKEY_LIMIT_REACHED',
          message: `An account can hold at most ${MEMBER_MFA_MAX_PASSKEYS} passkeys.`,
        });
      }
      const registration = await startPasskeyRegistration(user);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, data: registration });
    } catch (err) {
      next(err);
    }
  },

  /** Verify the attestation and store the credential. */
  async registerPasskey(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const parsed = passkeyRegisterSchema.parse(req.body);
      const result = await finishPasskeyRegistration({
        userId: req.user!.id,
        challengeId: parsed.challengeId,
        response: parsed.response,
        name: parsed.name || 'Passkey',
      });
      if (result.status === 'failed') {
        await recordSecurityEvent({
          userId: req.user!.id,
          event: 'MFA_FAILED',
          ...auditContext(req),
          metadata: { stage: 'passkey_registration' },
        });
        return res.status(400).json({
          success: false,
          code: 'PASSKEY_REJECTED',
          message: 'That passkey could not be registered. Try again.',
        });
      }
      const state = await loadMemberMfaState(req.user!.id);
      await recordSecurityEvent({
        userId: req.user!.id,
        event: 'PASSKEY_ADDED',
        ...auditContext(req),
        metadata: { credentialId: result.credentialId },
      });
      return res.status(200).json({
        success: true,
        message: 'Passkey added.',
        data: state,
      });
    } catch (err) {
      next(err);
    }
  },

  /** Verify a TOTP or single-use recovery code and only then create a session. */
  async verifyTotpLogin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { challengeId, code } = verifySchema.parse(req.body);
      const challenge = await findUsableMemberMfaChallenge(challengeId, 'LOGIN');
      if (!challenge) return invalidChallenge(res);

      const mfa = await prisma.memberMfa.findUnique({
        where: { userId: challenge.userId },
        select: {
          userId: true,
          totpSecretEnc: true,
          recoveryCodeHashes: true,
          lastTotpStep: true,
          totpConfirmedAt: true,
        },
      });
      const method = mfa?.totpConfirmedAt
        ? await verifyMemberSecondFactor(mfa, code)
        : null;
      if (!method) {
        await recordMemberMfaChallengeFailure(challenge.id);
        await recordSecurityEvent({
          userId: challenge.userId,
          event: 'MFA_FAILED',
          ip: req.ip,
          userAgent: req.get('user-agent'),
          metadata: { method: 'totp' },
        });
        res.setHeader('Cache-Control', 'no-store');
        return res.status(401).json({
          success: false,
          code: 'MFA_INVALID',
          message: 'Invalid authenticator or recovery code.',
        });
      }

      if (!(await consumeMemberMfaChallenge(challenge.id, 'LOGIN'))) {
        return invalidChallenge(res);
      }
      return completeMemberLogin(req, res, challenge.userId, method);
    } catch (err) {
      next(err);
    }
  },

  /** Verify a passkey assertion and only then create a session. */
  async verifyPasskeyLogin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { challengeId, response } = passkeyLoginSchema.parse(req.body);
      const result = await finishMemberPasskeyLogin({ challengeId, response });
      if (result.status === 'challenge_invalid') return invalidChallenge(res);
      if (result.status === 'failed') {
        await recordSecurityEvent({
          userId: result.userId,
          event: 'MFA_FAILED',
          ip: req.ip,
          userAgent: req.get('user-agent'),
          metadata: { method: 'passkey' },
        });
        res.setHeader('Cache-Control', 'no-store');
        return res.status(401).json({
          success: false,
          code: 'MFA_INVALID',
          message: 'That passkey could not be verified.',
        });
      }

      const challenge = await findUsableMemberMfaChallenge(challengeId, 'LOGIN');
      if (!challenge || !(await consumeMemberMfaChallenge(challenge.id, 'LOGIN'))) {
        return invalidChallenge(res);
      }
      return completeMemberLogin(req, res, challenge.userId, 'passkey');
    } catch (err) {
      next(err);
    }
  },

  /**
   * Turn the factor off. The password is always required; a confirmed TOTP also
   * needs a live TOTP/recovery code, so a stolen session alone cannot remove it.
   */
  async disable(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const parsed = disableSchema.parse(req.body);
      const user = await prisma.user.findUnique({
        where: { id: req.user!.id },
        select: { id: true, password: true, deletedAt: true, suspendedAt: true, suspendedUntil: true },
      });
      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }
      const passwordOk = await bcrypt.compare(parsed.password, user.password ?? '');
      if (!passwordOk) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_PASSWORD',
          message: 'Password is incorrect.',
        });
      }

      const mfa = await prisma.memberMfa.findUnique({
        where: { userId: user.id },
        select: {
          userId: true,
          totpSecretEnc: true,
          recoveryCodeHashes: true,
          lastTotpStep: true,
          totpConfirmedAt: true,
        },
      });
      // Passkeys are only issued to TOTP-confirmed accounts, but a legacy or
      // manually written passkey row must not reduce the account to a password.
      const passkeyCount = await prisma.webAuthnCredential.count({
        where: { userId: user.id },
      });
      if (mfa?.totpConfirmedAt || passkeyCount > 0) {
        const method =
          parsed.code && mfa
            ? await verifyMemberSecondFactor(mfa, parsed.code)
            : null;
        if (!method) {
          await recordSecurityEvent({
            userId: user.id,
            event: 'MFA_FAILED',
            ...auditContext(req),
            metadata: { stage: 'disable' },
          });
          return res.status(401).json({
            success: false,
            code: 'MFA_INVALID',
            message: 'Enter a current authenticator or recovery code to disable MFA.',
          });
        }
      }

      await disableMemberMfa(user.id);
      const revoked = await revokeOtherSessions(user.id, req.user!.sessionId);
      await recordSecurityEvent({
        userId: user.id,
        event: 'MFA_DISABLED',
        ...auditContext(req),
        metadata: { revokedOtherSessions: revoked },
      });
      return res.status(200).json({
        success: true,
        message: 'Two-factor authentication is off.',
        data: { enabled: false, revokedOtherSessions: revoked },
      });
    } catch (err) {
      next(err);
    }
  },
};
