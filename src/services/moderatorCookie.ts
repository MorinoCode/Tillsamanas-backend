import type { Request, Response } from 'express';
import { config } from '../config';

/**
 * The console is served by this API, so its moderator session cookie never
 * leaves the same origin. HttpOnly removes the token from page script (and so
 * from the previous sessionStorage XSS exposure); SameSite=Strict is the
 * primary CSRF control. Bearer tokens remain valid for non-browser clients.
 */
export const MODERATOR_COOKIE_NAME = 'tills_moderator';
export const MODERATOR_COOKIE_PATH = '/api/v1/moderation';

/** Read one cookie without adding a parser dependency to the app. */
export function cookieValueFromRequest(
  req: Pick<Request, 'headers'>,
  name: string
): string | null {
  const header = req.headers.cookie;
  if (!header) return null;

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const raw = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      // Let the caller reject a malformed escape instead of throwing.
      return raw;
    }
  }
  return null;
}

export function moderatorTokenFromCookie(req: Request): string | null {
  return cookieValueFromRequest(req, MODERATOR_COOKIE_NAME);
}

/**
 * Login and MFA are before requireModerator, so they need their own origin
 * check. A missing Origin is the non-browser bearer path; a present Origin must
 * match this host. This blocks login CSRF without breaking API clients.
 */
export function moderatorAuthOriginAllowed(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = String(req.headers.host).toLowerCase();
  try {
    return new URL(String(origin)).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

export function setModeratorCookie(res: Response, token: string, expiresAt: Date): void {
  res.cookie(MODERATOR_COOKIE_NAME, token, {
    httpOnly: true,
    secure: config.isProduction,
    sameSite: 'strict',
    path: MODERATOR_COOKIE_PATH,
    expires: expiresAt,
    maxAge: Math.max(0, expiresAt.getTime() - Date.now()),
  });
}

export function clearModeratorCookie(res: Response): void {
  res.clearCookie(MODERATOR_COOKIE_NAME, {
    httpOnly: true,
    secure: config.isProduction,
    sameSite: 'strict',
    path: MODERATOR_COOKIE_PATH,
  });
}

/**
 * The cookie is sent automatically. SameSite=Strict is site-scoped, and cookie
 * mode requires the public web origin to be same-site with the API, so safe
 * reads also need an explicit same-origin browser check (otherwise script on
 * the web origin could read moderation responses with credentialed CORS).
 * Mutations additionally require the console's explicit fetch marker. Bearer
 * requests never rely on this check.
 */
export function moderatorCookieRequestAllowed(req: Request): boolean {
  const origin = String(req.headers.origin || '');
  const host = String(req.headers.host || '');
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin') return false;

  if (origin) {
    if (!host) return false;
    try {
      if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) return false;
    } catch {
      return false;
    }
  }

  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;

  const requestedWith = String(req.headers['x-requested-with'] || '').toLowerCase();
  return Boolean(origin) && requestedWith === 'fetch';
}
