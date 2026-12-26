import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config';

/**
 * Capability links carried by email. Two scopes exist on purpose:
 *
 *  - `prefs` (90 days) opens the preference page and may change preferences.
 *  - `unsub` (one year) is the RFC 8058 one-click target. It can only turn
 *    member mail off, never read or edit anything else.
 *
 * A link from a mail that predates scopes verifies as `prefs`, so old inboxes
 * keep working. An unsubscribe token is never accepted as a preference token:
 * that would let a one-click link grant a wider capability than it advertises.
 *
 * This module is deliberately free of HTML and copy so it stays small enough
 * to audit on its own.
 */
const PREFERENCES_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const UNSUBSCRIBE_TTL_MS = 365 * 24 * 60 * 60 * 1000;

export type PreferencesScope = 'prefs' | 'unsub';

function sign(value: string): string {
  return createHmac('sha256', config.emailPreferencesSecret).update(value).digest('base64url');
}

/** Keyed digest of the address a capability was mailed to; no plain PII. */
function emailHash(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('base64url');
}

/** Compare a token's address digest with the member's current address. */
export function emailTokenHash(email: string): string {
  return emailHash(email);
}

function createToken(
  userId: string,
  scope: PreferencesScope,
  ttlMs: number,
  email?: string
): string {
  const payload = Buffer.from(
    JSON.stringify({
      userId,
      exp: Date.now() + ttlMs,
      scope,
      ...(email ? { eml: emailHash(email) } : {}),
    }),
    'utf8'
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

/** A capability URL for member-facing email preferences; it contains no PII. */
export function createPreferencesToken(userId: string, email?: string): string {
  return createToken(userId, 'prefs', PREFERENCES_TTL_MS, email);
}

/** The RFC 8058 one-click target. Narrower than a preference token. */
export function createUnsubscribeToken(userId: string, email?: string): string {
  return createToken(userId, 'unsub', UNSUBSCRIBE_TTL_MS, email);
}

export function verifyPreferencesToken(
  token: string,
  expected: PreferencesScope = 'prefs'
): { userId: string; emailHash?: string } | null {
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const expectedSignature = sign(payload);
  const provided = Buffer.from(signature);
  const wanted = Buffer.from(expectedSignature);
  if (provided.length !== wanted.length || !timingSafeEqual(provided, wanted)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof parsed.userId !== 'string' || typeof parsed.exp !== 'number') return null;
    if (parsed.exp <= Date.now()) return null;
    // Tokens minted before scopes existed can only be preference links.
    const scope: PreferencesScope = parsed.scope === undefined ? 'prefs' : parsed.scope;
    if (scope !== expected) return null;
    return typeof parsed.eml === 'string'
      ? { userId: parsed.userId, emailHash: parsed.eml }
      : { userId: parsed.userId };
  } catch {
    return null;
  }
}

export function preferencesUrl(userId: string, email?: string): string {
  return `${config.publicApiUrl}/email/preferences?token=${encodeURIComponent(
    createPreferencesToken(userId, email)
  )}`;
}

/**
 * The URI in `List-Unsubscribe` and the target of the one-click POST. It is
 * the same absolute https URL for both, as RFC 8058 requires.
 */
export function unsubscribeUrl(userId: string, email?: string): string {
  return `${config.publicApiUrl}/email/unsubscribe?token=${encodeURIComponent(
    createUnsubscribeToken(userId, email)
  )}`;
}
