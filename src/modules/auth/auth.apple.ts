import crypto from 'node:crypto';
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

const appleAuthSchema = z.object({
  idToken: z.string().trim().min(20).max(8192),
  /** Apple only shares the user's name on the very first authorization. */
  name: z.string().trim().max(80).optional(),
  acceptGuidelines: z.boolean().optional(),
  lang: languageSchema,
});

const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';
const JWKS_TTL_MS = 60 * 60 * 1000;

interface AppleJwk {
  kty: string;
  kid: string;
  use?: string;
  alg?: string;
  n: string;
  e: string;
}

let cachedJwks: { keys: AppleJwk[]; fetchedAt: number } | null = null;

export function clearAppleJwksCache(): void {
  cachedJwks = null;
}

export function getAllowedAppleClientIds(): string[] {
  const raw = process.env.APPLE_CLIENT_IDS || process.env.APPLE_CLIENT_ID || '';
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

async function loadAppleJwks(
  fetchImpl: typeof fetch,
  forceRefresh = false
): Promise<AppleJwk[] | null> {
  if (!forceRefresh && cachedJwks && Date.now() - cachedJwks.fetchedAt < JWKS_TTL_MS) {
    return cachedJwks.keys;
  }
  try {
    const res = await fetchImpl(APPLE_JWKS_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { keys?: unknown } | null;
    if (!body || !Array.isArray(body.keys)) return null;
    const keys = body.keys.filter(
      (k): k is AppleJwk =>
        Boolean(k) &&
        typeof k === 'object' &&
        typeof (k as AppleJwk).kid === 'string' &&
        (k as AppleJwk).kty === 'RSA' &&
        typeof (k as AppleJwk).n === 'string' &&
        typeof (k as AppleJwk).e === 'string'
    );
    cachedJwks = { keys, fetchedAt: Date.now() };
    return keys;
  } catch {
    return null;
  }
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface VerifiedAppleIdentity {
  sub: string;
  email: string | null;
  emailVerified: boolean;
}

/**
 * Cryptographically verifies an Apple Sign-In identityToken (RS256) against
 * Apple's published JWKS keys and checks iss, aud, and exp.
 */
export async function verifyAppleIdToken(
  idToken: string,
  allowedClientIds: string[],
  fetchImpl: typeof fetch = fetch,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<VerifiedAppleIdentity | null> {
  if (!allowedClientIds.length) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  const [headerSeg, payloadSeg, sigSeg] = parts;
  if (!headerSeg || !payloadSeg || !sigSeg) return null;

  const header = decodeBase64UrlJson(headerSeg);
  const payload = decodeBase64UrlJson(payloadSeg);
  if (!header || !payload) return null;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) return null;

  if (payload.iss !== APPLE_ISSUER) return null;
  if (typeof payload.aud !== 'string' || !allowedClientIds.includes(payload.aud)) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds - 30) return null;
  if (typeof payload.sub !== 'string' || !payload.sub.trim()) return null;

  let keys = await loadAppleJwks(fetchImpl, false);
  let jwk = keys?.find((k) => k.kid === header.kid);
  if (!jwk) {
    // Handle Apple key rotation by refreshing JWKS once on unknown kid.
    keys = await loadAppleJwks(fetchImpl, true);
    jwk = keys?.find((k) => k.kid === header.kid);
  }
  if (!jwk) return null;

  try {
    const publicKey = crypto.createPublicKey({
      key: jwk as unknown as crypto.JsonWebKey,
      format: 'jwk',
    });
    const verified = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${headerSeg}.${payloadSeg}`, 'utf8'),
      publicKey,
      Buffer.from(sigSeg, 'base64url')
    );
    if (!verified) return null;
  } catch {
    return null;
  }

  const email =
    typeof payload.email === 'string' && payload.email.trim().includes('@')
      ? payload.email.trim().toLowerCase()
      : null;
  const emailVerified =
    payload.email_verified === true || payload.email_verified === 'true';

  return {
    sub: payload.sub.trim(),
    email,
    emailVerified,
  };
}

export const appleAuthHandlers = {
  /** POST /api/v1/auth/apple */
  async appleLogin(req: Request, res: Response, next: NextFunction) {
    try {
      const allowedClientIds = getAllowedAppleClientIds();
      if (allowedClientIds.length === 0) {
        return res.status(503).json({
          success: false,
          code: 'APPLE_AUTH_UNAVAILABLE',
          message: 'Sign in with Apple is not enabled on this server.',
        });
      }

      const parsed = appleAuthSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: parsed.error.issues[0]?.message || 'Invalid Apple auth request.',
        });
      }

      const identity = await verifyAppleIdToken(parsed.data.idToken, allowedClientIds);
      if (!identity) {
        return res.status(401).json({
          success: false,
          code: 'INVALID_APPLE_TOKEN',
          message: 'Apple token verification failed.',
        });
      }

      const lang = languageOf(parsed.data.lang);
      const suppliedName =
        typeof parsed.data.name === 'string' && parsed.data.name.trim().length >= 2
          ? parsed.data.name.trim().slice(0, 80)
          : '';

      let user = await prisma.user.findUnique({ where: { appleId: identity.sub } });
      if (!user && identity.email && identity.emailVerified) {
        user = await prisma.user.findFirst({
          where: { email: { equals: identity.email, mode: 'insensitive' } },
        });
        if (user && user.appleId && user.appleId !== identity.sub) {
          return res.status(409).json({
            success: false,
            code: 'APPLE_ACCOUNT_MISMATCH',
            message: 'This email is already linked to a different Apple account.',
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
        if (!user.appleId) patch.appleId = identity.sub;
        if (identity.emailVerified && !user.isVerified) patch.isVerified = true;
        if ((!user.name || user.name.trim().length < 2) && suppliedName) {
          patch.name = suppliedName;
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
        try {
          user = await prisma.user.create({
            data: {
              email: identity.email,
              appleId: identity.sub,
              // Honest empty string when Apple did not supply a name so
              // onboarding prompts the member to enter their real name.
              name: suppliedName,
              age: null,
              city: '',
              interests: '',
              isVerified: identity.emailVerified,
              locale: lang,
              avatarUrl: '/assets/images/avatar-placeholder.png',
              photos: JSON.stringify(['/assets/images/avatar-placeholder.png']),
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
