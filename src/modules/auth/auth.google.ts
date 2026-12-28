import {
  clientIdsFrom,
  oauthHandler,
  verifyProviderIdToken,
  type OAuthIdentity,
} from './auth.oauth';

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

export function getAllowedGoogleClientIds(): string[] {
  return clientIdsFrom(process.env.GOOGLE_CLIENT_IDS || process.env.GOOGLE_CLIENT_ID);
}

export async function verifyGoogleIdToken(
  idToken: string,
  clientIds: string[],
  options: { nonce?: string; fetchImpl?: typeof fetch } = {}
): Promise<OAuthIdentity | null> {
  const payload = await verifyProviderIdToken(idToken, {
    ...options,
    clientIds,
    jwksUrl: GOOGLE_JWKS_URL,
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
  });
  if (!payload || payload.email_verified !== true) return null;
  if (typeof payload.email !== 'string' || !payload.email.includes('@')) return null;

  const email = payload.email.trim().toLowerCase();
  return {
    sub: payload.sub,
    email,
    emailVerified: true,
    // Google is only authoritative for Gmail and Workspace addresses. Another
    // provider's address may have changed hands since Google verified it.
    canLinkByEmail: email.endsWith('@gmail.com') || Boolean(payload.hd),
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
  googleLogin: oauthHandler({
    idField: 'googleId',
    code: 'GOOGLE',
    label: 'Google',
    clientIds: getAllowedGoogleClientIds,
    identify: (req, clientIds, nonce) =>
      verifyGoogleIdToken(req.body.idToken.trim(), clientIds, { nonce }),
  }),
};
