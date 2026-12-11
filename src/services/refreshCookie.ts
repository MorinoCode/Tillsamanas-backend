import type { Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { config } from '../config';
import { originsAreSameSite, REFRESH_COOKIE_POLICY } from './authDeployment';

/**
 * Cookie-backed refresh session helpers.
 *
 * Every helper is a no-op when AUTH_REFRESH_COOKIE is off, so the legacy
 * body-token path keeps exactly its previous responses. The cookie is scoped to
 * the auth route tree, host-only, and never readable by JavaScript.
 */
export const REFRESH_COOKIE_NAME = REFRESH_COOKIE_POLICY.name;
export const REFRESH_COOKIE_PATH = REFRESH_COOKIE_POLICY.path;

/**
 * The runtime capability the website reads before choosing a credential
 * strategy. It is derived from the same flag the API enforces, so there is no
 * second build-time switch that can disagree with the running server.
 */
export interface RefreshCapability {
  refreshTransport: 'cookie' | 'body';
  cookie: {
    name: string;
    path: string;
    sameSite: 'Strict';
    secure: boolean;
    httpOnly: boolean;
  } | null;
  cors: {
    credentials: boolean;
    requestOriginAllowed: boolean;
    allowedOrigins: string[];
  };
}

export function refreshCapability(origin?: string): RefreshCapability {
  const originAllowed = Boolean(origin && config.corsOrigin.includes(origin));
  // A cookie capability is only usable when the browser's site is also proven
  // same-site as the API. This is the same shared boundary the boot guard and
  // release gate use; the endpoint must not advertise a cookie the browser will
  // refuse to send.
  const sameSite =
    !config.authRefreshCookie || Boolean(origin && originsAreSameSite(origin, config.publicApiUrl));
  return {
    refreshTransport: config.authRefreshCookie ? 'cookie' : 'body',
    cookie: config.authRefreshCookie
      ? {
          name: REFRESH_COOKIE_NAME,
          path: REFRESH_COOKIE_PATH,
          sameSite: REFRESH_COOKIE_POLICY.sameSiteDisplay as 'Strict',
          secure: REFRESH_COOKIE_POLICY.secure,
          httpOnly: REFRESH_COOKIE_POLICY.httpOnly,
        }
      : null,
    cors: {
      credentials: config.authRefreshCookie,
      requestOriginAllowed: originAllowed && sameSite,
      allowedOrigins: [...config.corsOrigin],
    },
  };
}

export function refreshTokenFromCookie(req: Request): string | null {
  if (!config.authRefreshCookie) return null;
  const header = req.headers.cookie;
  if (!header) return null;

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== REFRESH_COOKIE_NAME) continue;
    const raw = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      // A malformed percent escape is still a capability string. Let the
      // session lookup reject it instead of throwing a 500 on the raw header.
      return raw;
    }
  }
  return null;
}

export function setRefreshCookie(res: Response, token: string, expiresAt: Date): void {
  if (!config.authRefreshCookie) return;
  res.cookie(REFRESH_COOKIE_NAME, token, {
    httpOnly: REFRESH_COOKIE_POLICY.httpOnly,
    // Always Secure in cookie mode. Localhost is a secure context in Chromium,
    // and production is HTTPS-only (enforced by config).
    secure: REFRESH_COOKIE_POLICY.secure,
    sameSite: REFRESH_COOKIE_POLICY.sameSite,
    path: REFRESH_COOKIE_PATH,
    expires: expiresAt,
    maxAge: Math.max(0, expiresAt.getTime() - Date.now()),
  });
}

export function clearRefreshCookie(res: Response): void {
  if (!config.authRefreshCookie) return;
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: REFRESH_COOKIE_POLICY.httpOnly,
    secure: REFRESH_COOKIE_POLICY.secure,
    sameSite: REFRESH_COOKIE_POLICY.sameSite,
    path: REFRESH_COOKIE_PATH,
  });
}

/** Compare two opaque refresh tokens without leaking a prefix match. */
export function refreshTokensMatch(cookieToken: string, bodyToken: string): boolean {
  if (!cookieToken || !bodyToken) return false;
  const a = Buffer.from(cookieToken);
  const b = Buffer.from(bodyToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * State-changing cookie-authenticated requests need both an allowed Origin and
 * the explicit fetch marker. SameSite=Strict is the primary control; this is
 * defense in depth and also rejects a non-browser client that somehow obtained
 * the cookie without being same-site.
 */
export function cookieRequestAllowed(req: Request): boolean {
  const origin = req.get('origin');
  const requestedWith = (req.get('x-requested-with') || '').toLowerCase();
  return Boolean(origin && config.corsOrigin.includes(origin) && requestedWith === 'fetch');
}
