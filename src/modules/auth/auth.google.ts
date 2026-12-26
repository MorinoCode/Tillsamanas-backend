import { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../db/prisma';
import { config } from '../../config';
import { COMMUNITY_GUIDELINES_VERSION as GUIDELINES_VERSION } from '../../services/guidelines';
import { createSession } from '../../services/sessions';
import { setRefreshCookie } from '../../services/refreshCookie';
import { lockLiveUser } from '../../services/userLocks';
import { serializeUser } from '../../utils/serializeUser';
import { issueAccessToken, languageOf, languageSchema } from './auth.shared';

const googleAuthSchema = z.object({
  idToken: z.string().trim().min(20).max(4096),
  acceptGuidelines: z.boolean().optional(),
  lang: languageSchema,
});

const VALID_GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

export interface VerifiedGoogleIdentity {
  sub: string;
  email: string;
  name: string;
  picture?: string;
}

export function getAllowedGoogleClientIds(): string[] {
  const raw = process.env.GOOGLE_CLIENT_IDS || process.env.GOOGLE_CLIENT_ID || '';
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

export async function verifyGoogleIdToken(
  idToken: string,
  expectedClientId: string | string[],
  fetchImpl: typeof fetch = fetch
): Promise<VerifiedGoogleIdentity | null> {
  const allowedClientIds = Array.isArray(expectedClientId)
    ? expectedClientId.filter(Boolean)
    : expectedClientId
      ? [expectedClientId]
      : [];
  if (allowedClientIds.length === 0) return null;

  let res: globalThis.Response;
  try {
    res = await fetchImpl(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
      {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      }
    );
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!payload) return null;
  if (typeof payload.aud !== 'string' || !allowedClientIds.includes(payload.aud)) return null;
  if (typeof payload.iss === 'string' && !VALID_GOOGLE_ISSUERS.has(payload.iss)) return null;
  if (payload.email_verified !== 'true' && payload.email_verified !== true) return null;
  if (typeof payload.sub !== 'string' || !payload.sub) return null;
  if (typeof payload.email !== 'string' || !payload.email) return null;

  return {
    sub: payload.sub,
    email: payload.email.trim().toLowerCase(),
    // Never fabricate a name from the email address; if Google didn't send a
    // real display name, onboarding will collect it from the member.
    name:
      typeof payload.name === 'string' && payload.name.trim().length >= 2
        ? payload.name.trim().slice(0, 80)
        : '',
    picture:
      typeof payload.picture === 'string' && /^https:\/\//.test(payload.picture)
        ? payload.picture.slice(0, 2000)
        : undefined,
  };
}

export const googleAuthHandlers = {
  /** POST /api/v1/auth/google */
  async googleLogin(req: Request, res: Response, next: NextFunction) {
    try {
      const allowedClientIds = getAllowedGoogleClientIds();
      if (allowedClientIds.length === 0) {
        return res.status(503).json({
          success: false,
          code: 'GOOGLE_AUTH_UNAVAILABLE',
          message: 'Google sign-in is not enabled on this server.',
        });
      }

      const parsed = googleAuthSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: parsed.error.issues[0]?.message || 'Invalid Google auth request.',
        });
      }

      const identity = await verifyGoogleIdToken(parsed.data.idToken, allowedClientIds);
      if (!identity) {
        return res.status(401).json({
          success: false,
          code: 'INVALID_GOOGLE_TOKEN',
          message: 'Google token verification failed.',
        });
      }

      const lang = languageOf(parsed.data.lang);
      // Look up by verified googleId first, then by normalized email so two
      // accounts can never collide or overwrite an existing googleId.
      let user = await prisma.user.findUnique({ where: { googleId: identity.sub } });
      if (!user) {
        user = await prisma.user.findFirst({
          where: { email: { equals: identity.email, mode: 'insensitive' } },
        });
        if (user && user.googleId && user.googleId !== identity.sub) {
          return res.status(409).json({
            success: false,
            code: 'GOOGLE_ACCOUNT_MISMATCH',
            message: 'This email is already linked to a different Google account.',
          });
        }
      }

      let isNewUser = false;
      if (user) {
        if (user.deletedAt) {
          return res.status(401).json({ success: false, message: 'Account not available' });
        }
        if (user.suspendedAt && (!user.suspendedUntil || user.suspendedUntil > new Date())) {
          return res.status(403).json({
            success: false,
            code: 'ACCOUNT_SUSPENDED',
            message: 'This account is suspended.',
          });
        }
        const patch: Record<string, unknown> = {};
        if (!user.googleId) patch.googleId = identity.sub;
        if (!user.isVerified) patch.isVerified = true;
        if ((!user.name || user.name.trim().length < 2) && identity.name) {
          patch.name = identity.name;
        }
        if (Object.keys(patch).length > 0) {
          user = await prisma.user.update({
            where: { id: user.id },
            data: patch,
          });
        }
      } else {
        isNewUser = true;
        const accepted = parsed.data.acceptGuidelines === true;
        const avatar = identity.picture || '/assets/images/avatar-placeholder.png';
        try {
          user = await prisma.user.create({
            data: {
              email: identity.email,
              googleId: identity.sub,
              name: identity.name,
              age: null,
              city: '',
              interests: '',
              isVerified: true,
              locale: lang,
              avatarUrl: avatar,
              photos: JSON.stringify([avatar]),
              guidelinesVersion: accepted ? GUIDELINES_VERSION : null,
              guidelinesAcceptedAt: accepted ? new Date() : null,
              onboardingCompletedAt: null,
            },
          });
        } catch (err: any) {
          if (err?.code === 'P2002') {
            return res.status(409).json({
              success: false,
              message: 'Account already exists. Please sign in again.',
            });
          }
          throw err;
        }
      }

      // Serialize session minting with concurrent account erasure.
      const alive = await prisma.$transaction(async (tx) => lockLiveUser(tx, user!.id));
      if (!alive) {
        return res.status(401).json({ success: false, message: 'Account not available' });
      }

      const session = await createSession(
        user.id,
        typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined
      );
      const token = await issueAccessToken(user, session.sessionId);

      if (config.authRefreshCookie) {
        setRefreshCookie(res, session.refreshToken, session.expiresAt);
      }

      return res.status(isNewUser ? 201 : 200).json({
        success: true,
        data: {
          token,
          ...(config.authRefreshCookie ? {} : { refreshToken: session.refreshToken }),
          refreshExpiresAt: session.expiresAt.toISOString(),
          isNewUser,
          user: serializeUser(user),
        },
      });
    } catch (err) {
      next(err);
    }
  },
};
