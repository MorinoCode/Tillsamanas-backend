import { Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { config } from '../../config';
import { ModeratorRequest } from '../../middlewares/moderatorAuth';
import {
  overduePendingReportWhere,
  unreadPendingReportWhere,
  urgentPendingReportWhere,
} from '../../services/reportSla';
import { decideAppeal as decideAppealRecord } from '../../services/moderationAppeals';
import { CONSOLE_CSS, CONSOLE_JS, renderConsoleHtml } from '../../services/moderationConsole';
import {
  CONSOLE_LOCALE_COOKIE,
  consoleLocaleFrom,
  resolveConsoleLocale,
} from '../../services/moderationConsoleCopy';
import { cookieValueFromRequest } from '../../services/moderatorCookie';
import {
  appealDecisionSchema,
  appealQuerySchema,
  decodeCursor,
  encodeCursor,
  hardenConsole,
} from './moderation.shared';

/** The operator shell, its audit views, stats and member appeals. */
export const consoleMethods = {
  /**
   * The console is a static shell served by this API, not a Next.js page: the
   * browser then calls the API directly and MODERATION_IP_ALLOWLIST sees the
   * operator's address. It contains no data until a moderator token is used.
   */
  consoleHtml(req: ModeratorRequest, res: Response) {
    const query = Array.isArray(req.query.lang) ? req.query.lang[0] : req.query.lang;
    const locale = resolveConsoleLocale(
      req.query.lang,
      req.headers['accept-language'],
      cookieValueFromRequest(req, CONSOLE_LOCALE_COOKIE)
    );
    hardenConsole(res);
    res.setHeader('Vary', 'Accept-Language, Cookie');
    const chosen = consoleLocaleFrom(query);
    if (chosen) {
      // Only an explicit switch is remembered; a browser-language guess must
      // not override the next browser the moderator uses. Lax (not Strict) is
      // required for a link from another site to keep the choice; this cookie
      // only chooses presentation and is never an authorisation credential.
      res.cookie(CONSOLE_LOCALE_COOKIE, chosen, {
        httpOnly: true,
        secure: config.isProduction,
        sameSite: 'lax',
        path: '/api/v1/moderation',
        maxAge: 365 * 24 * 60 * 60 * 1000,
      });
    }
    return res.type('html').send(renderConsoleHtml(locale));
  },

  consoleCss(_req: ModeratorRequest, res: Response) {
    hardenConsole(res);
    return res.type('text/css').send(CONSOLE_CSS);
  },

  consoleScript(_req: ModeratorRequest, res: Response) {
    hardenConsole(res);
    return res.type('application/javascript').send(CONSOLE_JS);
  },

  async listAppeals(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const query = appealQuerySchema.parse(req.query);
      const cursor = decodeCursor(query.cursor);
      if (query.cursor && !cursor) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }
      const status = query.status === 'ALL' ? undefined : query.status;
      const base: Prisma.ModerationAppealWhereInput = status ? { status } : {};
      const rows = await prisma.moderationAppeal.findMany({
        where: cursor
          ? {
              AND: [
                base,
                {
                  OR: [
                    { createdAt: { lt: cursor.createdAt } },
                    { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                  ],
                },
              ],
            }
          : base,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
        include: {
          user: { select: { id: true, name: true, email: true, deletedAt: true } },
        },
      });
      const hasMore = rows.length > query.limit;
      const appeals = hasMore ? rows.slice(0, query.limit) : rows;
      const last = appeals[appeals.length - 1];
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({
        success: true,
        count: appeals.length,
        hasMore,
        nextCursor: hasMore && last ? encodeCursor(last) : null,
        data: appeals,
      });
    } catch (err) {
      next(err);
    }
  },

  async getAppeal(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const appeal = await prisma.moderationAppeal.findUnique({
        where: { id: req.params.id },
        include: {
          user: { select: { id: true, name: true, email: true, deletedAt: true } },
        },
      });
      if (!appeal) return res.status(404).json({ success: false, message: 'Appeal not found' });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({ success: true, data: appeal });
    } catch (err) {
      next(err);
    }
  },

  async decideAppeal(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = appealDecisionSchema.parse(req.body ?? {});
      const accept = req.params.decision === 'accept';
      const result = await decideAppealRecord({
        moderatorId: req.moderator!.id,
        appealId: req.params.id,
        accept,
        note: body.note,
      });
      if (result === 'not_found') {
        return res.status(404).json({ success: false, message: 'Appeal not found' });
      }
      if (result === 'conflict') {
        return res.status(409).json({ success: false, message: 'Appeal is already decided' });
      }
      if (result === 'stale') {
        return res.status(409).json({
          success: false,
          message:
            "The member's suspension changed after this appeal was filed; review the current suspension",
        });
      }
      return res.status(200).json({ success: true, accepted: result.accepted });
    } catch (err) {
      next(err);
    }
  },

  async actions(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const actions = await prisma.moderationAction.findMany({
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: { moderator: { select: { name: true, email: true } } },
      });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({ success: true, data: actions });
    } catch (err) {
      next(err);
    }
  },

  async stats(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const [pending, unread, overdue, urgent, oldest, hostReviews, appeals] = await Promise.all([
        prisma.report.count({ where: { status: 'PENDING' } }),
        prisma.report.count({ where: unreadPendingReportWhere() }),
        prisma.report.count({ where: overduePendingReportWhere() }),
        prisma.report.count({ where: urgentPendingReportWhere() }),
        prisma.report.findFirst({
          where: { status: 'PENDING', readAt: null },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        }),
        prisma.hostReviewRequest.count({ where: { status: 'PENDING' } }),
        prisma.moderationAppeal.count({ where: { status: 'PENDING' } }),
      ]);
      return res.status(200).json({
        success: true,
        data: {
          pendingReports: pending,
          unreadReports: unread,
          overdueReports: overdue,
          urgentReports: urgent,
          oldestPendingReportAt: oldest?.createdAt ?? null,
          pendingHostReviews: hostReviews,
          pendingAppeals: appeals,
          sla: {
            owner: config.safetySlaOwner || null,
            backup: config.safetySlaBackup || null,
            escalationEmail: config.safetyEscalationEmail || null,
            firstResponseHours: config.safetyFirstResponseHours,
            urgentHours: config.safetyUrgentResponseHours,
            consoleUrl: config.moderationConsoleUrl,
          },
        },
      });
    } catch (err) {
      next(err);
    }
  },
};
