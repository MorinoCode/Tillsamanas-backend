import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config';
import { isLanguage } from './lang';
import { emailTokenHash } from './emailTokens';

/**
 * A capability link for contesting a suspension. It is signed with its own
 * secret (falling back to the JWT secret in development) and deliberately does
 * not depend on a member session: suspension revokes every session, but a
 * suspended member must still be able to reach the review form.
 *
 * The token is valid for 30 days and only proves "this is the member this
 * suspension email was sent to". It is bound to the address that received the
 * mail (as a non-reversible hash) and to the suspension episode, so a link that
 * leaks later cannot be used after an address change or against a newer
 * suspension. It never grants any other member action.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const APPEAL_TTL_MS = 30 * DAY_MS;

function sign(value: string): string {
  return createHmac('sha256', config.appealSecret).update(value).digest('base64url');
}

export type AppealTokenOptions = {
  email: string;
  suspendedAt: Date;
  ttlMs?: number;
};

export function createAppealToken(userId: string, options: AppealTokenOptions): string {
  const payload = Buffer.from(
    JSON.stringify({
      userId,
      emailHash: emailTokenHash(options.email),
      suspendedAt: options.suspendedAt.getTime(),
      exp: Date.now() + (options.ttlMs ?? APPEAL_TTL_MS),
    }),
    'utf8'
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export type AppealTokenClaim = {
  userId: string;
  emailHash: string;
  suspendedAt: number;
};

export function verifyAppealToken(token: string): AppealTokenClaim | null {
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const provided = Buffer.from(signature);
  const wanted = Buffer.from(sign(payload));
  if (provided.length !== wanted.length || !timingSafeEqual(provided, wanted)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (
      typeof parsed.userId !== 'string' ||
      typeof parsed.exp !== 'number' ||
      typeof parsed.emailHash !== 'string' ||
      typeof parsed.suspendedAt !== 'number'
    ) {
      return null;
    }
    if (parsed.exp <= Date.now()) return null;
    return {
      userId: parsed.userId,
      emailHash: parsed.emailHash,
      suspendedAt: parsed.suspendedAt,
    };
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
  user: {
    id: string;
    email: string;
    suspendedAt: Date;
    until?: Date | null;
  },
  lang?: string | null
): string {
  const remaining = user.until ? user.until.getTime() - Date.now() + 7 * DAY_MS : 0;
  const ttl = Math.max(APPEAL_TTL_MS, remaining);
  const locale = isLanguage(lang) ? `&lang=${lang}` : '';
  const token = createAppealToken(user.id, {
    email: user.email,
    suspendedAt: user.suspendedAt,
    ttlMs: ttl,
  });
  return `${config.publicApiUrl}/appeals?token=${encodeURIComponent(token)}${locale}`;
}
