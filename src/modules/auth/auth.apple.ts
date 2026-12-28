import { z } from 'zod';
import {
  clientIdsFrom,
  oauthHandler,
  verifyProviderIdToken,
  type OAuthIdentity,
} from './auth.oauth';

const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';

/** Apple only shares the user's name on the very first authorization. */
const appleNameSchema = z.string().trim().max(80).optional();

export function getAllowedAppleClientIds(): string[] {
  return clientIdsFrom(process.env.APPLE_CLIENT_IDS || process.env.APPLE_CLIENT_ID);
}

export async function verifyAppleIdToken(
  idToken: string,
  clientIds: string[],
  options: { nonce?: string; fetchImpl?: typeof fetch } = {}
): Promise<OAuthIdentity | null> {
  const payload = await verifyProviderIdToken(idToken, {
    ...options,
    clientIds,
    jwksUrl: APPLE_JWKS_URL,
    issuer: [APPLE_ISSUER],
  });
  if (!payload) return null;
  const email =
    typeof payload.email === 'string' && payload.email.includes('@')
      ? payload.email.trim().toLowerCase()
      : null;
  // Apple sends this claim as either a boolean or a string.
  const emailVerified =
    email !== null && (payload.email_verified === true || payload.email_verified === 'true');
  return { sub: payload.sub, email, emailVerified, canLinkByEmail: emailVerified, name: '' };
}

export const appleAuthHandlers = {
  /** POST /api/v1/auth/apple */
  appleLogin: oauthHandler({
    idField: 'appleId',
    code: 'APPLE',
    label: 'Apple',
    clientIds: getAllowedAppleClientIds,
    identify: async (req, clientIds, nonce) => {
      const name = appleNameSchema.parse(req.body.name) ?? '';
      const identity = await verifyAppleIdToken(req.body.idToken.trim(), clientIds, { nonce });
      return identity && { ...identity, name: name.length >= 2 ? name : '' };
    },
  }),
};
