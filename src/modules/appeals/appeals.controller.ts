import { Request, Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import {
  findPendingAppeal,
  submitAppeal,
} from '../../services/moderationAppeals';
import { appealPage } from '../../services/moderationPages';
import { isLanguage, type Language } from '../../services/lang';
import { verifyAppealToken } from '../../services/appealTokens';
import { emailTokenHash } from '../../services/emailTokens';

function requestedLanguage(value: unknown): Language | null {
  return isLanguage(value) ? value : null;
}

function pageLanguage(req: Request): Language {
  return requestedLanguage(req.query.lang) ?? 'en';
}

function wantsJson(req: Request): boolean {
  return req.accepts(['html', 'json']) === 'json';
}

function harden(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
  );
}

export const AppealsController = {
  async show(req: Request, res: Response, next: NextFunction) {
    try {
      harden(res);
      const requested = requestedLanguage(req.query.lang);
      const token = typeof req.query.token === 'string' ? req.query.token : '';
      const claim = verifyAppealToken(token);
      if (!claim) {
        return res
          .status(404)
          .type('html')
          .send(appealPage({ lang: requested ?? 'en', token: '', state: 'invalid' }));
      }
      const user = await prisma.user.findUnique({
        where: { id: claim.userId },
        select: {
          id: true,
          name: true,
          email: true,
          locale: true,
          deletedAt: true,
          suspendedAt: true,
          suspendedUntil: true,
          suspensionReason: true,
        },
      });
      // Verify ownership and address binding before exposing suspension state,
      // so a deleted account or a stale/forged email hash returns 404 invalid
      // rather than leaking whether the account is currently suspended.
      if (!user || user.deletedAt || !user.email || claim.emailHash !== emailTokenHash(user.email)) {
        return res
          .status(404)
          .type('html')
          .send(appealPage({ lang: requested ?? 'en', token: '', state: 'invalid' }));
      }
      // Links created before the email carried `lang`, and links a member edits
      // by hand, still open in their own language instead of defaulting to English.
      const lang = requested ?? (isLanguage(user.locale) ? user.locale : 'en');
      const now = Date.now();
      if (
        !user.suspendedAt ||
        (user.suspendedUntil && user.suspendedUntil.getTime() <= now)
      ) {
        return res
          .status(409)
          .type('html')
          .send(appealPage({ lang, token, state: 'not_suspended' }));
      }
      // A newer suspension episode invalidates links issued for an earlier one.
      if (claim.suspendedAt !== user.suspendedAt.getTime()) {
        return res
          .status(404)
          .type('html')
          .send(appealPage({ lang, token: '', state: 'invalid' }));
      }

      // The capability token persists across reloads and browser sessions. The
      // pending row is the source of truth; the page never claims "submitted"
      // from local or in-memory state.
      const pending = await findPendingAppeal(user.id, user.suspendedAt);
      const duplicate = req.query.duplicate === '1';
      const context = {
        lang,
        token,
        name: user.name,
        reason: user.suspensionReason,
        until: user.suspendedUntil,
      };
      if (pending) {
        return res.type('html').send(
          appealPage({
            ...context,
            state: 'pending',
            duplicate,
            message: pending.message,
            submittedAt: pending.createdAt,
          })
        );
      }
      return res.type('html').send(appealPage({ ...context, state: 'form' }));
    } catch (err) {
      if (res.headersSent || wantsJson(req)) return next(err);
      // A browser must get the localized, announced retry page instead of raw
      // JSON from the global error handler.
      console.error('[appeals] appeal page failed:', err);
      harden(res);
      return res
        .status(500)
        .type('html')
        .send(appealPage({ lang: pageLanguage(req), token: '', state: 'error' }));
    }
  },

  async submit(req: Request, res: Response, next: NextFunction) {
    try {
      harden(res);
      // A POST from the localized form carries the language in a hidden field;
      // query-only detection would switch a Persian or Swedish submission to
      // the English confirmation page.
      const lang = requestedLanguage(req.body?.lang) ?? pageLanguage(req);
      const token =
        typeof req.body?.token === 'string'
          ? req.body.token
          : typeof req.query.token === 'string'
            ? req.query.token
            : '';
      const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      if (message.length < 10 || message.length > 2000) {
        if (wantsJson(req)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_MESSAGE',
            message: 'Appeal message must be 10-2000 characters',
          });
        }
        // Keep what the member wrote and preserve the suspension context on the
        // re-rendered form so the member still sees their name and reason.
        const claim = verifyAppealToken(token);
        const contextUser = claim
          ? await prisma.user.findUnique({
              where: { id: claim.userId },
              select: {
                name: true,
                email: true,
                deletedAt: true,
                suspendedAt: true,
                suspendedUntil: true,
                suspensionReason: true,
              },
            })
          : null;
        const validContext =
          claim &&
          contextUser &&
          !contextUser.deletedAt &&
          contextUser.email &&
          claim.emailHash === emailTokenHash(contextUser.email) &&
          contextUser.suspendedAt &&
          claim.suspendedAt === contextUser.suspendedAt.getTime()
            ? {
                name: contextUser.name,
                reason: contextUser.suspensionReason,
                until: contextUser.suspendedUntil,
              }
            : {};
        return res
          .status(400)
          .type('html')
          .send(
            appealPage({
              lang,
              token,
              ...validContext,
              state: 'form',
              formError: true,
              message,
            })
          );
      }

      const result = await submitAppeal({ token, message });
      if (!result.ok) {
        const status =
          result.code === 'invalid' ? 404 : result.code === 'rate_limited' ? 429 : 409;
        if (wantsJson(req)) {
          return res.status(status).json({
            success: false,
            code: result.code.toUpperCase(),
            message:
              result.code === 'rate_limited'
                ? 'An appeal was already filed recently'
                : result.code === 'not_suspended'
                  ? 'This account is not currently suspended'
                  : 'Invalid or expired appeal link',
          });
        }
        if (result.code === 'rate_limited' && result.pending) {
          // A stale second tab must see the request that already committed,
          // not an empty refusal. Redirect to the durable GET so a refresh
          // cannot submit the same form again.
          return res.redirect(
            303,
            `/api/v1/appeals?token=${encodeURIComponent(token)}&lang=${lang}&duplicate=1`
          );
        }
        return res
          .status(status)
          .type('html')
          .send(appealPage({ lang, token, state: result.code }));
      }

      if (wantsJson(req)) {
        return res.status(201).json({
          success: true,
          data: {
            id: result.id,
            status: 'PENDING',
            createdAt: result.createdAt,
          },
        });
      }
      // Post/Redirect/Get: the pending page is read from the database, so a
      // browser refresh cannot submit the form a second time.
      return res.redirect(
        303,
        `/api/v1/appeals?token=${encodeURIComponent(token)}&lang=${lang}`
      );
    } catch (err) {
      if (res.headersSent || wantsJson(req)) return next(err);
      console.error('[appeals] appeal submission failed:', err);
      harden(res);
      return res
        .status(500)
        .type('html')
        .send(
          appealPage({
            lang: requestedLanguage(req.body?.lang) ?? pageLanguage(req),
            token: '',
            state: 'error',
          })
        );
    }
  },
};
