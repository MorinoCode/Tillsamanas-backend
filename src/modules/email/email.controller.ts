import { Request, Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { clearPendingDigest, clearPendingMemberMail } from '../../services/emailOutbox';
import { invalidPage, preferencesPage, unsubscribePage } from '../../services/emailPreferences';
import {
  emailTokenHash,
  verifyPreferencesToken,
  type PreferencesScope,
} from '../../services/emailTokens';
import { isLanguage, type Language } from '../../services/lang';

function tokenOf(req: Request): string {
  return typeof req.query.token === 'string'
    ? req.query.token
    : typeof req.body?.token === 'string'
      ? req.body.token
      : '';
}

/** `?lang=` wins, then the member's stored locale, then English. */
function pageLanguage(req: Request, fallback?: string | null): Language {
  if (isLanguage(req.query.lang)) return req.query.lang;
  if (isLanguage(fallback)) return fallback;
  return 'en';
}

async function memberForToken(req: Request, scope: PreferencesScope) {
  const token = tokenOf(req);
  if (!token) return null;
  const claim = verifyPreferencesToken(token, scope);
  if (!claim) return null;
  const user = await prisma.user.findFirst({
    where: { id: claim.userId, deletedAt: null },
    select: {
      id: true,
      name: true,
      email: true,
      locale: true,
      emailNotifications: true,
      eventReminders: true,
      weeklyDigest: true,
    },
  });
  if (!user) return null;
  // A link mailed to an old address stops working once the member changes
  // email: its capability is bound to the address that received it.
  if (claim.emailHash) {
    if (!user.email || emailTokenHash(user.email) !== claim.emailHash) return null;
  }
  return user;
}

/**
 * These pages are reached from email, with a capability token in the URL.
 * They must never be indexed, cached, or leak the token through a Referer.
 */
function hardenPage(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
  );
}

function sendInvalid(res: Response, lang: Language) {
  hardenPage(res);
  return res.status(404).type('html').send(invalidPage(lang));
}

export const EmailPreferencesController = {
  async show(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await memberForToken(req, 'prefs');
      if (!user) return sendInvalid(res, pageLanguage(req));

      hardenPage(res);
      const lang = pageLanguage(req, user.locale);
      if (req.accepts(['html', 'json']) === 'json') {
        return res.status(200).json({
          success: true,
          data: {
            name: user.name,
            emailNotifications: user.emailNotifications,
            eventReminders: user.eventReminders,
            weeklyDigest: user.weeklyDigest,
          },
        });
      }

      return res.type('html').send(
        preferencesPage({
          token: tokenOf(req),
          name: user.name,
          emailNotifications: user.emailNotifications,
          eventReminders: user.eventReminders,
          weeklyDigest: user.weeklyDigest,
          lang,
        })
      );
    } catch (err) {
      next(err);
    }
  },

  async update(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await memberForToken(req, 'prefs');
      if (!user) return sendInvalid(res, pageLanguage(req));

      const isJson = req.is('application/json') !== false;
      const emailNotifications = isJson
        ? req.body?.emailNotifications === true
        : req.body?.emailNotifications === 'on';
      const eventReminders = isJson
        ? req.body?.eventReminders === true
        : req.body?.eventReminders === 'on';
      const weeklyDigest = isJson
        ? // An older client that does not send it leaves the choice alone.
          (req.body?.weeklyDigest ?? user.weeklyDigest) === true
        : req.body?.weeklyDigest === 'on';

      await prisma.user.update({
        where: { id: user.id },
        data: { emailNotifications, eventReminders, weeklyDigest },
      });

      // Clear queued mail for the state the member just saved, not for the
      // transition. A transition-only check means a retry after a failed clear
      // can never clear (the flag is already off), and a previous version
      // cleared every member kind even when both boxes stayed ticked.
      if (user.email && !emailNotifications) {
        await clearPendingMemberMail(user.email, false);
      } else if (user.email && !eventReminders) {
        await clearPendingMemberMail(user.email, true);
      }

      if (user.weeklyDigest && !weeklyDigest) await clearPendingDigest(user.id);

      hardenPage(res);
      if (isJson) {
        return res.status(200).json({
          success: true,
          data: { emailNotifications, eventReminders, weeklyDigest },
        });
      }
      return res.type('html').send(
        preferencesPage({
          token: tokenOf(req),
          name: user.name,
          emailNotifications,
          eventReminders,
          weeklyDigest,
          lang: pageLanguage(req, user.locale),
          saved: true,
        })
      );
    } catch (err) {
      next(err);
    }
  },

  /**
   * Read-only landing page for the one-click URL. A GET must not change state:
   * link scanners, prefetchers and the member's own curiosity all issue GETs.
   */
  async showUnsubscribe(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await memberForToken(req, 'unsub');
      if (!user) return sendInvalid(res, pageLanguage(req));

      hardenPage(res);
      const already = !user.emailNotifications && !user.eventReminders;
      return res.type('html').send(
        unsubscribePage({
          token: tokenOf(req),
          lang: pageLanguage(req, user.locale),
          already,
        })
      );
    } catch (err) {
      next(err);
    }
  },

  /**
   * RFC 8058 one-click target. Mail clients POST
   * `List-Unsubscribe=One-Click` and require a 2xx; the response body is for a
   * human who opened the link. Unsubscribing twice is success, not an error.
   */
  async unsubscribe(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await memberForToken(req, 'unsub');
      if (!user) return sendInvalid(res, pageLanguage(req));

      await prisma.user.update({
        where: { id: user.id },
        data: { emailNotifications: false, eventReminders: false, weeklyDigest: false },
      });
      if (user.email) {
        await clearPendingMemberMail(user.email, false);
        await clearPendingDigest(user.id);
      }

      hardenPage(res);
      // Honour Accept, not the request content type: mail clients POST the
      // RFC 8058 body with no `Accept: application/json`.
      if (req.accepts(['html', 'json']) === 'json') {
        return res.status(200).json({
          success: true,
          data: { emailNotifications: false, eventReminders: false, weeklyDigest: false },
        });
      }
      return res.type('html').send(
        unsubscribePage({
          token: tokenOf(req),
          lang: pageLanguage(req, user.locale),
          already: false,
          done: true,
        })
      );
    } catch (err) {
      next(err);
    }
  },
};
