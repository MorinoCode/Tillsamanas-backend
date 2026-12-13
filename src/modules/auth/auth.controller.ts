import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { prisma } from '../../db/prisma';
import { generateToken, verifyToken } from '../../utils/jwt';
import { serializeUser } from '../../utils/serializeUser';
import { config } from '../../config';
import {
  createSession,
  revokedSessionData,
  revokeAllSessions,
  revokeSessionById,
  revokeSessionByRefresh,
  rotateSession,
} from '../../services/sessions';
import { touchKnownDevice } from '../../services/devices';
import { confirmEmailChange } from '../../services/emailChange';
import { recordSecurityEvent } from '../../services/securityAudit';
import { consumeAuthToken, issueAuthToken } from '../../services/authTokens';
import { startMemberLogin } from '../../services/memberMfa';
import { hashAuthToken } from '../../services/authTokens';
import {
  recordAuthCsrfRejected,
  recordAuthTokenMismatch,
  recordAuthUnauthorized,
  recordRefreshOutcome,
} from '../../services/authMetrics';
import { enqueueEmail } from '../../services/emailOutbox';
import { emailVerificationEmail, passwordResetEmail } from '../../services/emailTemplates';
import { isLanguage, webPath, type Language } from '../../services/lang';
import { COMMUNITY_GUIDELINES_VERSION as GUIDELINES_VERSION } from '../../services/guidelines';
import { findCity } from '../../data/cities';
import type { AuthenticatedRequest } from '../../middlewares/auth';
import { isSuspended } from '../../middlewares/auth';
import { disconnectSessionSockets, getSocketIO } from '../chat/chat.gateway';
import {
  clearRefreshCookie,
  cookieRequestAllowed,
  refreshCapability,
  refreshTokenFromCookie,
  refreshTokensMatch,
  setRefreshCookie,
} from '../../services/refreshCookie';

const SALT_ROUNDS = 12;

// Emails are stored and compared lowercased. Otherwise "Ali@Example.com" and
// "ali@example.com" became two accounts, and the second could not sign in with
// the exact address it registered with.
const emailSchema = z
  .string()
  .trim()
  .email('Invalid email address')
  .transform((value) => value.toLowerCase());

const languageSchema = z.enum(['fa', 'sv', 'en']).optional();

const registerSchema = z.object({
  email: emailSchema,
  password: z.string().min(8, 'Password must be at least 8 characters'),
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
  // Asked at sign-up. The API used to invent 27 for every account.
  age: z.coerce.number().int().min(16, 'You must be at least 16').max(99),
  city: z.string().trim().min(1).max(80).optional(),
  acceptGuidelines: z.literal(true, {
    error: 'You must accept the community guidelines',
  }),
  bio: z.string().max(1000).optional(),
  interests: z.union([z.string(), z.array(z.string())]).optional(),
  languages: z.union([z.string(), z.array(z.string())]).optional(),
  avatarUrl: z.string().trim().min(1).max(2000).optional(),
  lang: languageSchema,
});

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required'),
  lang: languageSchema,
});

const forgotSchema = z.object({
  email: emailSchema,
  lang: languageSchema,
});

const resetSchema = z.object({
  token: z.string().trim().min(16).max(200),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

const tokenSchema = z.object({
  token: z.string().trim().min(16).max(200),
});

const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Current password is required').max(200),
    newPassword: z.string().min(8, 'Password must be at least 8 characters').max(200),
  })
  .refine((value) => value.currentPassword !== value.newPassword, {
    path: ['newPassword'],
    message: 'New password must be different from the current password',
  });

// Cookie mode permits an empty body; the legacy schema keeps the exact
// validation and 400 response native clients already rely on.
const cookieRefreshSchema = z.object({
  refreshToken: z.string().trim().min(16).max(500).optional(),
  lang: languageSchema,
});
const bodyRefreshSchema = z.object({
  refreshToken: z.string().trim().min(16).max(500),
  lang: languageSchema,
});

function languageOf(value: unknown): Language {
  return isLanguage(value) ? value : 'en';
}

function authLink(lang: Language, path: string, token: string): string {
  return `${config.publicWebUrl}${webPath(lang, path)}?token=${encodeURIComponent(token)}`;
}

async function issueAccessToken(user: { id: string; email: string | null }, sessionId: string) {
  return generateToken({ userId: user.id, email: user.email ?? undefined, sid: sessionId });
}

/**
 * Sends the verification link. A mail outage must not fail registration: the
 * account exists, and the user can request the link again from the profile.
 */
async function sendVerification(user: { id: string; email: string | null }, lang: Language) {
  if (!user.email) return false;
  try {
    const { token } = await issueAuthToken(user.id, 'EMAIL_VERIFY');
    const template = emailVerificationEmail(lang, authLink(lang, '/auth/verify', token));
    await enqueueEmail({
      to: user.email,
      subject: template.subject,
      text: template.text,
      kind: 'auth_verify',
      dedupeKey: `auth-verify:${user.id}:${hashAuthToken(token)}`,
    });
    return true;
  } catch (err) {
    console.error('[auth] verification email could not be queued:', err);
    return false;
  }
}

async function sendPasswordReset(user: { id: string; email: string | null }, lang: Language) {
  if (!user.email) return;
  const { token } = await issueAuthToken(user.id, 'PASSWORD_RESET');
  const template = passwordResetEmail(lang, authLink(lang, '/auth/reset', token));
  await enqueueEmail({
    to: user.email,
    subject: template.subject,
    text: template.text,
    kind: 'auth_reset',
    dedupeKey: `auth-reset:${user.id}:${hashAuthToken(token)}`,
  });
}

export const AuthController = {
  /**
   * The single runtime source of truth for the refresh transport. The website
   * reads this before deciding whether credentials live in a cookie or in the
   * response body; it never needs a paired build-time flag.
   */
  capabilities(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, data: refreshCapability(req.get('origin')) });
  },

  async register(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, password, name, age, city, bio, interests, languages, avatarUrl, lang } =
        registerSchema.parse(req.body);

      const selectedCity = city ? findCity(city) : null;
      if (city && !selectedCity) {
        return res.status(400).json({
          success: false,
          message: 'Choose a city from the list',
        });
      }

      // Case-insensitive so rows created before normalization are recognised
      // rather than duplicated.
      const existing = await prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
        select: { id: true },
      });
      if (existing) {
        return res.status(409).json({
          success: false,
          message: 'An account with this email already exists',
        });
      }

      const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
      const interestsStr = Array.isArray(interests) ? interests.join(',') : interests || '';
      const languagesStr = Array.isArray(languages) ? languages.join(',') : languages || 'FA,SV,EN';
      // A local, neutral placeholder. Never another person's face.
      const finalAvatar = avatarUrl || '/assets/images/avatar-placeholder.png';

      const user = await prisma.user
        .create({
          data: {
            email,
            password: passwordHash,
            name,
            age,
            // Unknown is honest: never place a new member in Stockholm by
            // default just because the schema used to have that default.
            city: selectedCity?.name ?? '',
            latitude: selectedCity?.latitude ?? null,
            longitude: selectedCity?.longitude ?? null,
            locale: languageOf(lang),
            guidelinesVersion: GUIDELINES_VERSION,
            guidelinesAcceptedAt: new Date(),
            avatarUrl: finalAvatar,
            photos: JSON.stringify([finalAvatar]),
            // Empty is honest: the member fills these in on their profile.
            bio: bio || '',
            interests: interestsStr,
            languages: languagesStr,
          },
        })
        .catch((err: any) => {
          if (err?.code === 'P2002') return null;
          throw err;
        });

      if (!user) {
        return res.status(409).json({
          success: false,
          message: 'An account with this email already exists',
        });
      }

      const session = await createSession(user.id, req.get('user-agent') ?? undefined);
      const accessToken = await issueAccessToken(user, session.sessionId);
      setRefreshCookie(res, session.refreshToken, session.expiresAt);
      // Seed the registration device without a "new device" alert: the person
      // who just created the account is already at the keyboard.
      try {
        await touchKnownDevice(user, req, { alertOnNew: false });
      } catch (err) {
        console.error('[security] registration device could not be recorded:', (err as Error).message);
      }
      // Enqueue before responding. Provider delivery stays asynchronous and
      // retried by the outbox, but the durable row must exist before the
      // registration response can be lost with the process.
      const verificationSent = await sendVerification(user, languageOf(lang));

      return res.status(201).json({
        success: true,
        message: 'Account created successfully',
        data: {
          token: accessToken,
          // Cookie mode never returns the long-lived credential in JSON.
          ...(config.authRefreshCookie ? {} : { refreshToken: session.refreshToken }),
          refreshExpiresAt: session.expiresAt.toISOString(),
          isNewUser: true,
          emailVerificationSent: verificationSent,
          user: serializeUser(user),
        },
      });
    } catch (err) {
      next(err);
    }
  },

  /** Records a fresh acceptance when the public guidelines version changes. */
  async acceptGuidelines(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { version } = z.object({ version: z.string().trim().min(1) }).parse(req.body);
      if (version !== GUIDELINES_VERSION) {
        return res.status(409).json({
          success: false,
          code: 'GUIDELINES_OUTDATED',
          message: 'The community guidelines changed. Reload and read the current version.',
          currentVersion: GUIDELINES_VERSION,
        });
      }

      const user = await prisma.user.update({
        where: { id: req.user!.id },
        data: {
          guidelinesVersion: GUIDELINES_VERSION,
          guidelinesAcceptedAt: new Date(),
        },
      });

      return res.status(200).json({
        success: true,
        message: 'Guidelines accepted',
        data: serializeUser(user),
      });
    } catch (err) {
      next(err);
    }
  },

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

      // A confirmed factor stops here. The challenge exists only after this
      // password check; no session, token or refresh cookie is created until
      // one factor is verified and the single-use challenge is consumed.
      const startedMfa = await startMemberLogin(user.id);
      if (startedMfa) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({
          success: true,
          message: 'Second factor required',
          data: {
            mfaRequired: true,
            challengeId: startedMfa.challengeId,
            expiresAt: startedMfa.expiresAt.toISOString(),
            methods: startedMfa.methods,
            ...(startedMfa.passkey ? { passkey: startedMfa.passkey } : {}),
          },
        });
      }

      const session = await createSession(user.id, req.get('user-agent') ?? undefined);
      const accessToken = await issueAccessToken(user, session.sessionId);
      setRefreshCookie(res, session.refreshToken, session.expiresAt);
      // The session exists first; a notification failure is logged but must
      // never turn a successful password login into an error.
      try {
        await touchKnownDevice(user, req, { alertOnNew: true });
      } catch (err) {
        console.error('[security] login device could not be recorded:', (err as Error).message);
      }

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
   * Always answers 200: whether an address has an account is not public.
   */
  async forgotPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, lang } = forgotSchema.parse(req.body);
      const user = await prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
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
      const claimed = await consumeAuthToken(token, 'PASSWORD_RESET');
      if (!claimed) {
        return res.status(400).json({
          success: false,
          message: 'This reset link is invalid or has expired. Request a new one.',
        });
      }

      // A reset means the old sessions and any pending email-change links are
      // suspect. Do all three writes atomically so a link cannot survive the
      // reset after the password has already changed.
      await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: claimed.userId },
          data: { password: await bcrypt.hash(password, SALT_ROUNDS) },
        });
        await tx.session.updateMany({
          where: { userId: claimed.userId, revokedAt: null },
          data: revokedSessionData(),
        });
        await tx.emailChangeRequest.deleteMany({ where: { userId: claimed.userId } });
      });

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
        recordAuthUnauthorized();
        recordRefreshOutcome('rejected');
        return res.status(401).json({ success: false, message: 'Session expired. Sign in again.' });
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
      if (sessionId) await revokeSessionById(sessionId);
      const refreshToken = cookieToken || bodyToken;
      if (refreshToken) await revokeSessionByRefresh(refreshToken);
      // Idempotent: even an already-expired cookie is removed from the browser.
      clearRefreshCookie(res);

      return res.status(200).json({ success: true, message: 'Signed out' });
    } catch (err) {
      next(err);
    }
  },

  async logoutAll(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const revoked = await revokeAllSessions(req.user!.id);
      clearRefreshCookie(res);
      // A revoked access token is rejected on its next request, but an already
      // open socket would keep receiving room events. Close every socket in the
      // family, including this device, because logout-all includes the caller.
      const io = getSocketIO();
      if (io) await disconnectSessionSockets(io, req.user!.id, {});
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
        return res
          .status(400)
          .json({
            success: false,
            code: 'INVALID_CURRENT_PASSWORD',
            message: 'Current password is incorrect',
          });
      }

      const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
      const keepSessionId = req.user!.sessionId;
      const revoked = await prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: user.id }, data: { password: passwordHash } });
        const result = await tx.session.updateMany({
          where: {
            userId: user.id,
            revokedAt: null,
            ...(keepSessionId ? { id: { not: keepSessionId } } : {}),
          },
          data: revokedSessionData(),
        });
        // Rotating the password must also invalidate any pending two-sided
        // email change: its links were issued under the old credential state.
        await tx.emailChangeRequest.deleteMany({ where: { userId: user.id } });
        return result.count;
      });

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
