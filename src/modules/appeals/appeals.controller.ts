import { Request, Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { submitAppeal } from '../../services/moderationAppeals';
import { appealPage } from '../../services/moderationPages';
import { isLanguage, type Language } from '../../services/lang';
import { verifyAppealToken } from '../../services/appealTokens';

function pageLanguage(req: Request): Language {
  return isLanguage(req.query.lang) ? req.query.lang : 'en';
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
      const lang = pageLanguage(req);
      const token = typeof req.query.token === 'string' ? req.query.token : '';
      const claim = verifyAppealToken(token);
      if (!claim) {
        return res.status(404).type('html').send(appealPage({ lang, token: '', state: 'invalid' }));
      }
      const user = await prisma.user.findUnique({
        where: { id: claim.userId },
        select: {
          id: true,
          name: true,
          deletedAt: true,
          suspendedAt: true,
          suspendedUntil: true,
        },
      });
      const active =
        user &&
        !user.deletedAt &&
        user.suspendedAt &&
        (!user.suspendedUntil || user.suspendedUntil.getTime() > Date.now());
      if (!active) {
        return res
          .status(409)
          .type('html')
          .send(appealPage({ lang, token, state: 'not_suspended' }));
      }
      return res.type('html').send(appealPage({ lang, token, state: 'form', name: user.name }));
    } catch (err) {
      next(err);
    }
  },

  async submit(req: Request, res: Response, next: NextFunction) {
    try {
      harden(res);
      const lang = pageLanguage(req);
      const token =
        typeof req.body?.token === 'string'
          ? req.body.token
          : typeof req.query.token === 'string'
            ? req.query.token
            : '';
      const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      if (message.length < 10 || message.length > 2000) {
        if (wantsJson(req)) {
          return res.status(400).json({ success: false, message: 'Appeal message must be 10-2000 characters' });
        }
        return res.status(400).type('html').send(appealPage({ lang, token, state: 'error' }));
      }

      const result = await submitAppeal({ token, message });
      if (!result.ok) {
        const status = result.code === 'invalid' ? 404 : result.code === 'rate_limited' ? 429 : 409;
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
        return res
          .status(status)
          .type('html')
          .send(appealPage({ lang, token, state: result.code }));
      }

      if (wantsJson(req)) {
        return res.status(201).json({ success: true, data: { id: result.id, status: 'PENDING' } });
      }
      return res.status(201).type('html').send(appealPage({ lang, token, state: 'submitted' }));
    } catch (err) {
      next(err);
    }
  },
};
