import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config';
import { isLanguage } from './lang';

/**
 * A capability link for contesting a suspension. It is signed with its own
 * secret (falling back to the JWT secret in development) and deliberately does
 * not depend on a member session: suspension revokes every session, but a
 * suspended member must still be able to reach the review form.
 *
 * The token is valid for 30 days and only proves "this is the member this
 * suspension email was sent to". It never grants any other member action.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const APPEAL_TTL_MS = 30 * DAY_MS;

function sign(value: string): string {
  return createHmac('sha256', config.appealSecret).update(value).digest('base64url');
}

export function createAppealToken(userId: string, ttlMs = APPEAL_TTL_MS): string {
  const payload = Buffer.from(
    JSON.stringify({ userId, exp: Date.now() + ttlMs }),
    'utf8'
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function verifyAppealToken(token: string): { userId: string } | null {
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const provided = Buffer.from(signature);
  const wanted = Buffer.from(sign(payload));
  if (provided.length !== wanted.length || !timingSafeEqual(provided, wanted)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof parsed.userId !== 'string' || typeof parsed.exp !== 'number') return null;
    if (parsed.exp <= Date.now()) return null;
    return { userId: parsed.userId };
  } catch {
    return null;
  }
}

/**
 * Absolute URL for the public appeal page served by this API. A suspension can
 * run for years, so the link outlives the default 30 days by at least the
 * remaining suspension plus a week; otherwise a long suspension would leave
 * the member with an expired link and no way to request another.
 */
export function appealUrl(
  userId: string,
  suspendedUntil?: Date | null,
  lang?: string | null
): string {
  const remaining = suspendedUntil
    ? suspendedUntil.getTime() - Date.now() + 7 * DAY_MS
    : 0;
  const ttl = Math.max(APPEAL_TTL_MS, remaining);
  const locale = isLanguage(lang) ? `&lang=${lang}` : '';
  return `${config.publicApiUrl}/appeals?token=${encodeURIComponent(createAppealToken(userId, ttl))}${locale}`;
}
