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

export function moderatorTokenFromCookie(req: Request): string | null {
  const header = req.headers.cookie;
  if (!header) return null;

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== MODERATOR_COOKIE_NAME) continue;
    const raw = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      // Let token verification reject a malformed escape instead of throwing.
      return raw;
    }
  }
  return null;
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
 * The cookie is sent automatically, so an authenticated mutation must also come
 * from this console (matching Origin/Host) with the explicit fetch marker.
 * Safe reads do not need the marker. Bearer requests never rely on this check.
 */
export function moderatorCookieRequestAllowed(req: Request): boolean {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;

  const origin = String(req.headers.origin || '');
  const host = String(req.headers.host || '');
  const requestedWith = String(req.headers['x-requested-with'] || '').toLowerCase();
  if (!origin || !host || requestedWith !== 'fetch') return false;

  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
