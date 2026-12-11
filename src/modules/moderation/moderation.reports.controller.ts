import { Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { ModeratorRequest } from '../../middlewares/moderatorAuth';
import {
  emitMessageHidden,
  finishEventHidden,
  finishSuspension,
  hideEventInTransaction,
  hideMessageInTransaction,
  recordModerationAction,
  suspendUserInTransaction,
  type SuspendedUser,
} from '../../services/moderation';
import {
  overduePendingReportWhere,
  unreadPendingReportWhere,
  urgentPendingReportWhere,
} from '../../services/reportSla';
import { notifyHostReviewOutcome, notifyReportOutcome } from '../../services/moderationNotices';
import {
  decodeCursor,
  encodeCursor,
  reportQuerySchema,
  resolutionSchema,
  statusOf,
} from './moderation.shared';

/** The report queue, its audited evidence read and each decision. */
export const reportMethods = {
  async listReports(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const query = reportQuerySchema.parse(req.query);
      const status = statusOf(query.status);
      const cursor = decodeCursor(query.cursor);
      if (query.cursor && !cursor) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }
      const base: Prisma.ReportWhereInput = status ? { status } : {};
      let where: Prisma.ReportWhereInput = base;
      if (query.queue === 'overdue') where = { AND: [base, overduePendingReportWhere()] };
      else if (query.queue === 'urgent') where = { AND: [base, urgentPendingReportWhere()] };
      else if (query.queue === 'unread') where = { AND: [base, unreadPendingReportWhere()] };
      const descending = query.queue === 'newest' || query.queue === 'unread';
      if (cursor) {
        where = {
          AND: [
            where,
            {
              OR: [
                { createdAt: descending ? { lt: cursor.createdAt } : { gt: cursor.createdAt } },
                {
                  createdAt: cursor.createdAt,
                  id: descending ? { lt: cursor.id } : { gt: cursor.id },
                },
              ],
            },
          ],
        };
      }
      const rows = await prisma.report.findMany({
        where,
        orderBy: descending
          ? [{ createdAt: 'desc' }, { id: 'desc' }]
          : [{ createdAt: 'asc' }, { id: 'asc' }],
        take: query.limit + 1,
        // Evidence is deliberately excluded from both the queue and the report
        // detail: seeing it is its own audited action (EVIDENCE_VIEWED).
        select: {
          id: true,
          reporterId: true,
          targetType: true,
          targetId: true,
          targetUserId: true,
          reason: true,
          details: true,
          status: true,
          readAt: true,
          createdAt: true,
          resolvedAt: true,
          resolvedBy: true,
          resolutionNote: true,
          reporter: { select: { id: true, name: true, email: true, deletedAt: true } },
          targetUser: { select: { id: true, name: true, email: true, deletedAt: true } },
        },
      });
      const hasMore = rows.length > query.limit;
      const reports = hasMore ? rows.slice(0, query.limit) : rows;
      const last = reports[reports.length - 1];
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({
        success: true,
        queue: query.queue,
        count: reports.length,
        hasMore,
        nextCursor: hasMore && last ? encodeCursor(last) : null,
        data: reports,
      });
    } catch (err) {
      next(err);
    }
  },

  async getReport(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      // Opening a report is a read, not a decision. It intentionally does not
      // claim readAt or write REPORT_READ; POST /reports/:id/read is the only
      // action that marks a report read, so the Mark read button performs the
      // transition and the audit row describes an explicit operator action.
      const report = await prisma.report.findUnique({
        where: { id: req.params.id },
        select: {
          id: true,
          reporterId: true,
          targetType: true,
          targetId: true,
          targetUserId: true,
          reason: true,
          details: true,
          status: true,
          readAt: true,
          createdAt: true,
          resolvedAt: true,
          resolvedBy: true,
          resolutionNote: true,
          reporter: { select: { id: true, name: true, email: true, deletedAt: true } },
          targetUser: { select: { id: true, name: true, email: true, deletedAt: true } },
        },
      });
      if (!report) return res.status(404).json({ success: false, message: 'Report not found' });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({ success: true, data: report });
    } catch (err) {
      next(err);
    }
  },

  /**
   * The only way to read an evidence snapshot. Every view is an audited
   * EVIDENCE_VIEWED row naming the moderator, so "who saw this" is answerable
   * without reading application logs.
   */
  async reportEvidence(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const report = await prisma.report.findUnique({
        where: { id: req.params.id },
        select: { id: true, evidence: true },
      });
      if (!report) return res.status(404).json({ success: false, message: 'Report not found' });
      await prisma.$transaction(async (tx) => {
        await recordModerationAction(
          {
            moderatorId: req.moderator!.id,
            action: 'EVIDENCE_VIEWED',
            targetType: 'REPORT',
            targetId: report.id,
            metadata: { hasEvidence: report.evidence !== null },
          },
          tx
        );
      });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({
        success: true,
        data: {
          reportId: report.id,
          evidence: report.evidence,
          snapshotAt:
            report.evidence && typeof report.evidence === 'object' && 'snapshotAt' in report.evidence
              ? (report.evidence as { snapshotAt?: string }).snapshotAt ?? null
              : null,
        },
      });
    } catch (err) {
      next(err);
    }
  },

  async readReport(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const moderatorId = req.moderator!.id;
      const report = await prisma.report.findUnique({
        where: { id: req.params.id },
        select: { id: true, readAt: true },
      });
      if (!report) return res.status(404).json({ success: false, message: 'Report not found' });
      const readAt = await prisma.$transaction(async (tx) => {
        const now = new Date();
        const claimed = await tx.report.updateMany({
          where: { id: report.id, readAt: null },
          data: { readAt: now },
        });
        if (claimed.count === 0) {
          const current = await tx.report.findUnique({
            where: { id: report.id },
            select: { readAt: true },
          });
          return current?.readAt ?? now;
        }
        await recordModerationAction(
          {
            moderatorId,
            action: 'REPORT_READ',
            targetType: 'REPORT',
            targetId: report.id,
          },
          tx
        );
        return now;
      });
      return res.status(200).json({ success: true, data: { id: report.id, readAt } });
    } catch (err) {
      next(err);
    }
  },

  async resolveReport(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const moderatorId = req.moderator!.id;
      const body = resolutionSchema.parse(req.body ?? {});
      const existing = await prisma.report.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ success: false, message: 'Report not found' });
      if (existing.status !== 'PENDING') {
        return res.status(409).json({ success: false, message: 'Report is already resolved' });
      }

      // Claim the report and apply enforcement in the same transaction. A
      // concurrent dismiss (or another resolve) can win the conditional update,
      // and this request then never hides or suspends anybody. If enforcement
      // fails, the report update rolls back and stays PENDING for a retry.
      const reason = body.suspensionReason || body.note || 'Safety review';
      type ResolveOutcome =
        | { transitioned: false }
        | {
            transitioned: true;
            hiddenMessage: { id: string; conversationId: string } | null;
            hiddenEventId: string | null;
            suspended: SuspendedUser | null;
          };
      const outcome = await prisma.$transaction<ResolveOutcome>(async (tx) => {
        const changed = await tx.report.updateMany({
          where: { id: existing.id, status: 'PENDING' },
          data: {
            status: 'REVIEWED',
            resolvedAt: new Date(),
            resolvedBy: moderatorId,
            resolutionNote: body.note || null,
            readAt: existing.readAt ?? new Date(),
          },
        });
        if (changed.count === 0) return { transitioned: false };

        let hiddenMessage: { id: string; conversationId: string } | null = null;
        let hiddenEventId: string | null = null;
        if (body.hideTarget) {
          if (existing.targetType === 'MESSAGE') {
            hiddenMessage = await hideMessageInTransaction(tx, {
              moderatorId,
              messageId: existing.targetId,
              reason: body.note,
            });
          } else if (existing.targetType === 'EVENT') {
            hiddenEventId =
              (await hideEventInTransaction(tx, {
                moderatorId,
                eventId: existing.targetId,
                reason: body.note,
              }))?.id ?? null;
          }
        }
        const suspendId =
          body.suspendUserId || (existing.targetType === 'PROFILE' ? existing.targetUserId : null);
        const suspended = suspendId
          ? await suspendUserInTransaction(tx, {
              moderatorId,
              userId: suspendId,
              days: body.suspensionDays ?? 7,
              reason,
            })
          : null;

        await recordModerationAction(
          {
            moderatorId,
            action: 'REPORT_RESOLVED',
            targetType: 'REPORT',
            targetId: existing.id,
            reason: body.note,
            metadata: {
              hideTarget: Boolean(body.hideTarget),
              suspendUserId: body.suspendUserId ?? null,
            },
          },
          tx
        );
        return { transitioned: true, hiddenMessage, hiddenEventId, suspended };
      });
      if (!outcome.transitioned) {
        return res.status(409).json({ success: false, message: 'Report is already resolved' });
      }

      // Socket/cache signals and the suspension notice only after commit: a
      // rolled-back decision must not have told anyone what it did.
      try {
        if (outcome.hiddenMessage) emitMessageHidden(outcome.hiddenMessage);
        if (outcome.hiddenEventId) await finishEventHidden(outcome.hiddenEventId);
      } catch (effectError) {
        console.error(
          '[moderation] post-resolution visibility effect failed:',
          (effectError as Error).message
        );
      }
      if (outcome.suspended) {
        try {
          await finishSuspension(outcome.suspended, reason);
        } catch (effectError) {
          // The suspension is committed. A notice/socket failure must not skip
          // the reporter outcome below.
          console.error(
            '[moderation] post-resolution suspension effect failed:',
            (effectError as Error).message
          );
        }
      }

      // The reporter learns the outcome, never the action taken against another
      // member. A notice failure must not undo a committed resolution.
      try {
        await notifyReportOutcome({
          reportId: existing.id,
          reporterId: existing.reporterId,
          outcome: 'RESOLVED',
        });
      } catch (noticeError) {
        console.error('[moderation] report outcome notice failed:', (noticeError as Error).message);
      }
      return res.status(200).json({ success: true, message: 'Report resolved' });
    } catch (err) {
      next(err);
    }
  },

  async dismissReport(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const moderatorId = req.moderator!.id;
      const body = resolutionSchema.parse(req.body ?? {});
      const existing = await prisma.report.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ success: false, message: 'Report not found' });
      if (existing.status !== 'PENDING') {
        return res.status(409).json({ success: false, message: 'Report is already resolved' });
      }
      const transitioned = await prisma.$transaction(async (tx) => {
        const changed = await tx.report.updateMany({
          where: { id: existing.id, status: 'PENDING' },
          data: {
            status: 'DISMISSED',
            resolvedAt: new Date(),
            resolvedBy: moderatorId,
            resolutionNote: body.note || null,
            readAt: existing.readAt ?? new Date(),
          },
        });
        if (changed.count === 0) return false;
        await recordModerationAction(
          {
            moderatorId,
            action: 'REPORT_DISMISSED',
            targetType: 'REPORT',
            targetId: existing.id,
            reason: body.note,
          },
          tx
        );
        return true;
      });
      if (!transitioned) {
        return res.status(409).json({ success: false, message: 'Report is already resolved' });
      }
      try {
        await notifyReportOutcome({
          reportId: existing.id,
          reporterId: existing.reporterId,
          outcome: 'DISMISSED',
        });
      } catch (noticeError) {
        console.error('[moderation] report outcome notice failed:', (noticeError as Error).message);
      }
      return res.status(200).json({ success: true, message: 'Report dismissed' });
    } catch (err) {
      next(err);
    }
  },

  async listHostReviews(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const status = req.query.status === 'ALL' ? undefined : 'PENDING';
      const requests = await prisma.hostReviewRequest.findMany({
        where: status ? { status } : {},
        orderBy: { createdAt: 'asc' },
        take: 100,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              city: true,
              isVerified: true,
              canHostOverride: true,
              createdAt: true,
              deletedAt: true,
            },
          },
        },
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, count: requests.length, data: requests });
    } catch (err) {
      next(err);
    }
  },

  async decideHostReview(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const approve = req.params.decision === 'approve';
      const moderatorId = req.moderator!.id;
      const request = await prisma.hostReviewRequest.findUnique({
        where: { id: req.params.id },
        include: { user: { select: { id: true, name: true, deletedAt: true } } },
      });
      if (!request) return res.status(404).json({ success: false, message: 'Host review not found' });
      if (request.status !== 'PENDING') {
        return res.status(409).json({ success: false, message: 'Host review is already decided' });
      }

      const transitioned = await prisma.$transaction(async (tx) => {
        const changed = await tx.hostReviewRequest.updateMany({
          where: { id: request.id, status: 'PENDING' },
          data: {
            status: approve ? 'APPROVED' : 'REJECTED',
            reviewedAt: new Date(),
            reviewedBy: moderatorId,
          },
        });
        if (changed.count === 0) return false;
        // Approving grants hosting. Rejecting must not clear an override that
        // was granted for an unrelated reason (or by an earlier review): this
        // request never owned the flag, so it may only set it.
        if (approve) {
          await tx.user.update({
            where: { id: request.userId },
            data: { canHostOverride: true },
          });
        }
        await recordModerationAction(
          {
            moderatorId,
            action: approve ? 'HOST_REVIEW_APPROVED' : 'HOST_REVIEW_REJECTED',
            targetType: 'HOST_REVIEW',
            targetId: request.id,
            metadata: { userId: request.userId },
          },
          tx
        );
        return true;
      });
      if (!transitioned) {
        return res.status(409).json({ success: false, message: 'Host review is already decided' });
      }
      try {
        await notifyHostReviewOutcome({
          requestId: request.id,
          userId: request.userId,
          approved: approve,
        });
      } catch (noticeError) {
        console.error('[moderation] host review notice failed:', (noticeError as Error).message);
      }
      return res.status(200).json({ success: true, approved: approve });
    } catch (err) {
      next(err);
    }
  },
};
