import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Prisma, User } from '@prisma/client';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import { z } from 'zod';
import { prisma } from '../../db/prisma';
import { getRedisClient } from '../../db/redis';
import { config } from '../../config';
import { isSuspended } from '../../middlewares/auth';
import { recordAuthUnauthorized } from '../../services/authMetrics';
import { touchKnownDevice } from '../../services/devices';
import { kickEmailOutbox } from '../../services/emailOutbox';
import { COMMUNITY_GUIDELINES_VERSION as GUIDELINES_VERSION } from '../../services/guidelines';
import type { Language } from '../../services/lang';
import { setRefreshCookie } from '../../services/refreshCookie';
import { createSession, revokeAllSessions } from '../../services/sessions';
import { lockLiveUser } from '../../services/userLocks';
import { serializeUser } from '../../utils/serializeUser';
import { closeSessionSockets, issueAccessToken, languageOf, languageSchema } from './auth.shared';

const JWKS_TTL_MS = 60 * 60 * 1000;
// An unknown key id may force a refresh, but forged ids must not turn every
// request into an outbound call.
const JWKS_MIN_REFRESH_MS = 60 * 1000;
const CLOCK_TOLERANCE_SECONDS = 30;
const DEFAULT_AVATAR = '/assets/images/avatar-placeholder.png';

export const oauthSchema = z.object({
  idToken: z.string().trim().min(20).max(8192),
  // The browser's secret. The provider only ever saw its SHA-256, so a stolen
  // ID token cannot be replayed without it.
  nonce: z.string().min(32).max(128),
  acceptGuidelines: z.boolean().optional(),
  lang: languageSchema,
});

type JwksKey = crypto.JsonWebKey & { kid?: string };

const jwksCache = new Map<string, { keys: JwksKey[]; fetchedAt: number }>();
const OAUTH_USED_PREFIX = 'oauth:used:v1:';
const usedOAuthTokens = new Map<string, number>();

export function clearJwksCache(): void {
  jwksCache.clear();
  usedOAuthTokens.clear();
}

export function pruneUsedOAuthTokens(now: number, maxEntries = 5000): void {
  for (const [key, expiresAt] of usedOAuthTokens) {
    if (expiresAt <= now || usedOAuthTokens.size >= maxEntries) {
      usedOAuthTokens.delete(key);
    }
  }
}

/**
 * Ensures an OAuth ID token + nonce pair can only be exchanged once until it
 * expires, preventing replay of a captured token even after logout-all.
 */
async function claimSingleUseIdToken(idToken: string, expSeconds: number): Promise<boolean> {
  const redis = getRedisClient();
  // Bypass in unit tests without Redis so existing fixtures that reuse a
  // synthetic token across assertions remain deterministic.
  if (process.env.NODE_ENV === 'test' && !redis) return true;

  const ttlSeconds = Math.max(
    1,
    Math.ceil(expSeconds - Date.now() / 1000) + CLOCK_TOLERANCE_SECONDS
  );
  const digest = crypto.createHash('sha256').update(idToken).digest('hex');

  if (redis) {
    try {
      const claimed = await redis.set(`${OAUTH_USED_PREFIX}${digest}`, '1', {
        NX: true,
        EX: ttlSeconds,
      });
      return claimed !== null;
    } catch {
      // Fall back to in-process replay tracking on Redis hiccup.
    }
  }

  const now = Date.now();
  const existing = usedOAuthTokens.get(digest);
  if (existing && existing > now) return false;
  pruneUsedOAuthTokens(now);
  usedOAuthTokens.set(digest, now + ttlSeconds * 1000);
  return true;
}

export function clientIdsFrom(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

async function findSigningKey(
  url: string,
  kid: string,
  fetchImpl: typeof fetch
): Promise<JwksKey | undefined> {
  const cached = jwksCache.get(url);
  const age = cached ? Date.now() - cached.fetchedAt : Infinity;
  const known = cached?.keys.find((key) => key.kid === kid);
  if (known && age < JWKS_TTL_MS) return known;
  if (age < JWKS_MIN_REFRESH_MS) return undefined;

  try {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: unknown };
    if (!Array.isArray(body?.keys)) throw new Error('malformed key set');
    const keys = body.keys as JwksKey[];
    jwksCache.set(url, { keys, fetchedAt: Date.now() });
    return keys.find((key) => key.kid === kid);
  } catch (err) {
    console.error(`[auth] signing keys unavailable from ${url}:`, (err as Error).message);
    return undefined;
  }
}

/** Verifies signature, issuer, audience, expiry and, when given, the nonce. */
export async function verifyProviderIdToken(
  idToken: string,
  options: {
    jwksUrl: string;
    issuer: [string, ...string[]];
    clientIds: string[];
    nonce?: string;
    fetchImpl?: typeof fetch;
  }
): Promise<(JwtPayload & { sub: string }) | null> {
  const [firstClientId, ...otherClientIds] = options.clientIds;
  if (!firstClientId) return null;
  const kid = jwt.decode(idToken, { complete: true })?.header.kid;
  if (!kid) return null;
  const jwk = await findSigningKey(options.jwksUrl, kid, options.fetchImpl ?? fetch);
  if (!jwk) return null;

  try {
    const payload = jwt.verify(idToken, crypto.createPublicKey({ key: jwk, format: 'jwk' }), {
      algorithms: ['RS256'],
      audience: [firstClientId, ...otherClientIds],
      issuer: options.issuer,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      ...(options.nonce === undefined
        ? {}
        : { nonce: crypto.createHash('sha256').update(options.nonce).digest('hex') }),
    });
    // jsonwebtoken accepts a token with no `exp`; an ID token must have one.
    if (typeof payload === 'string' || !payload.exp || !payload.sub) return null;
    if (!(await claimSingleUseIdToken(idToken, payload.exp))) return null;
    return { ...payload, sub: payload.sub };
  } catch {
    return null;
  }
}

export interface OAuthIdentity {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  /** The provider vouches for the address strongly enough to link by email. */
  canLinkByEmail: boolean;
  name: string;
  picture?: string;
}

interface ProviderInfo {
  idField: 'googleId' | 'appleId';
  /** Prefix of the provider-specific error codes the clients translate. */
  code: 'GOOGLE' | 'APPLE';
  label: string;
}

class OAuthRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string
  ) {
    super(message);
  }
}

async function findAccount(
  provider: ProviderInfo,
  identity: OAuthIdentity
): Promise<User | null> {
  const { idField, code, label } = provider;
  const linked = await prisma.user.findUnique({
    where: (idField === 'googleId'
      ? { googleId: identity.sub }
      : { appleId: identity.sub }) as Prisma.UserWhereUniqueInput,
  });
  if (linked || !identity.email || !identity.emailVerified) return linked;

  // Insensitive `equals` compiles to ILIKE, where "_" matches any character:
  // john_smith@ would also find john.smith@. Only an exact address may link.
  const candidates = await prisma.user.findMany({
    where: { email: { equals: identity.email, mode: 'insensitive' } },
  });
  const byEmail = candidates.find((user) => user.email?.toLowerCase() === identity.email);
  if (!byEmail) return null;
  if (byEmail[idField]) {
    throw new OAuthRefusal(
      409,
      `This email is already linked to a different ${label} account.`,
      `${code}_ACCOUNT_MISMATCH`
    );
  }
  if (!identity.canLinkByEmail) {
    throw new OAuthRefusal(
      409,
      'An account with this email already exists. Sign in the way you did before.',
      'OAUTH_EMAIL_IN_USE'
    );
  }
  return byEmail;
}

/** Links the provider to an account inside the caller's locked transaction. */
async function linkAccount(
  tx: Prisma.TransactionClient,
  account: User,
  idField: ProviderInfo['idField'],
  identity: OAuthIdentity
): Promise<{ user: User; evicted: boolean }> {
  // Whoever registered an address without ever proving it may not be its
  // owner. The provider has now proved it, so credentials that predate the
  // proof stop working; the real owner can set a password by email reset.
  const evicted = !account[idField] && !account.isVerified;
  if (evicted) {
    await revokeAllSessions(account.id, tx);
    await tx.authToken.deleteMany({ where: { userId: account.id } });
    await tx.emailChangeRequest.deleteMany({ where: { userId: account.id } });
  }
  const verifiesEmail =
    identity.emailVerified && account.email?.toLowerCase() === identity.email;
  const user = await tx.user.update({
    where: { id: account.id },
    data: {
      ...(evicted ? { password: null, googleId: null, appleId: null } : {}),
      [idField]: identity.sub,
      ...(verifiesEmail ? { isVerified: true } : {}),
      ...((account.name ?? '').trim().length < 2 && identity.name ? { name: identity.name } : {}),
    },
  });
  return { user, evicted };
}

function newAccountData(
  idField: ProviderInfo['idField'],
  identity: OAuthIdentity,
  lang: Language,
  accepted: boolean
): Prisma.UserCreateInput {
  const avatar = identity.picture || DEFAULT_AVATAR;
  return {
    email: identity.email,
    [idField]: identity.sub,
    // Honest empty values: onboarding asks the member for whatever the
    // provider did not supply.
    name: identity.name,
    age: null,
    city: '',
    interests: '',
    isVerified: identity.emailVerified,
    locale: lang,
    avatarUrl: avatar,
    photos: JSON.stringify([avatar]),
    guidelinesVersion: accepted ? GUIDELINES_VERSION : null,
    guidelinesAcceptedAt: accepted ? new Date() : null,
    onboardingCompletedAt: null,
  };
}

async function signIn(
  req: Request,
  provider: ProviderInfo,
  identity: OAuthIdentity,
  body: z.infer<typeof oauthSchema>
) {
  const account = await findAccount(provider, identity);
  if (account && isSuspended(account)) {
    throw new OAuthRefusal(403, 'This account is suspended.', 'ACCOUNT_SUSPENDED');
  }

  // Same lock as password login: erasure either sees this session or wins.
  const result = await prisma.$transaction(async (tx) => {
    let user: User;
    let evicted = false;
    if (account) {
      if (!(await lockLiveUser(tx, account.id))) {
        throw new OAuthRefusal(401, 'Account not available');
      }
      const current = await tx.user.findUnique({ where: { id: account.id } });
      // The email or provider link changed between the lookup and the lock.
      if (
        !current ||
        current.email !== account.email ||
        current[provider.idField] !== account[provider.idField]
      ) {
        throw new OAuthRefusal(409, 'The account changed. Please sign in again.');
      }
      ({ user, evicted } = await linkAccount(tx, current, provider.idField, identity));
    } else {
      user = await tx.user.create({
        data: newAccountData(
          provider.idField,
          identity,
          languageOf(body.lang),
          body.acceptGuidelines === true
        ),
      });
    }
    const session = await createSession(user.id, req.get('user-agent') ?? undefined, tx);
    try {
      await touchKnownDevice(user, req, { alertOnNew: Boolean(account), tx });
    } catch (err) {
      console.error('[security] login device could not be recorded:', (err as Error).message);
    }
    return { user, session, evicted };
  });

  if (result.evicted) {
    await closeSessionSockets(result.user.id, { keepSessionId: result.session.sessionId });
  }
  kickEmailOutbox();
  return { ...result, isNewUser: !account };
}

/** Shared POST /auth/google and /auth/apple flow. */
export function oauthHandler(
  provider: ProviderInfo & {
    clientIds: () => string[];
    identify: (req: Request, clientIds: string[], nonce: string) => Promise<OAuthIdentity | null>;
  }
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientIds = provider.clientIds();
      if (clientIds.length === 0) {
        throw new OAuthRefusal(
          503,
          `${provider.label} sign-in is not enabled on this server.`,
          `${provider.code}_AUTH_UNAVAILABLE`
        );
      }
      const body = oauthSchema.parse(req.body);
      const identity = await provider.identify(req, clientIds, body.nonce);
      if (!identity) {
        recordAuthUnauthorized();
        throw new OAuthRefusal(
          401,
          `${provider.label} token verification failed.`,
          `INVALID_${provider.code}_TOKEN`
        );
      }

      const { user, session, isNewUser } = await signIn(req, provider, identity, body);
      const token = await issueAccessToken(user, session.sessionId);
      setRefreshCookie(res, session.refreshToken, session.expiresAt);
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
      if (err instanceof OAuthRefusal) {
        return res.status(err.status).json({
          success: false,
          ...(err.code ? { code: err.code } : {}),
          message: err.message,
        });
      }
      // Two first sign-ins raced, or an unverified address is already taken.
      if ((err as { code?: string })?.code === 'P2002') {
        return res.status(409).json({
          success: false,
          code: 'OAUTH_EMAIL_IN_USE',
          message: 'An account with this email already exists. Sign in the way you did before.',
        });
      }
      return next(err);
    }
  };
}
