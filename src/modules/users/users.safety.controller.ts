import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { config } from '../../config';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { enqueueEmail } from '../../services/emailOutbox';
import { recordAuthUnauthorized } from '../../services/authMetrics';
import {
  PUBLIC_USER_FIELDS,
  hostReviewSchema,
  parseJsonArray,
  splitCsv,
} from './users.shared';

/** Host review requests and the member's block list. */
export const safetyMethods = {
  async requestHostReview(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const body = hostReviewSchema.parse(req.body ?? {});
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          name: true,
          email: true,
          isVerified: true,
          canHostOverride: true,
          deletedAt: true,
        },
      });
      if (!user || user.deletedAt) {
        recordAuthUnauthorized();
        return res.status(401).json({ success: false, message: 'Account not available' });
      }
      if (user.isVerified || user.canHostOverride) {
        return res.status(409).json({
          success: false,
          message: 'This account can already host events',
        });
      }

      const pending = await prisma.hostReviewRequest.findFirst({
        where: { userId, status: 'PENDING' },
        select: { id: true, createdAt: true },
      });
      if (pending) {
        return res.status(200).json({
          success: true,
          message: 'A manual review is already pending',
          data: { id: pending.id, status: 'PENDING' },
        });
      }

      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const recent = await prisma.hostReviewRequest.count({
        where: { userId, createdAt: { gte: since } },
      });
      if (recent > 0) {
        return res.status(429).json({
          success: false,
          message: 'You can request a manual review once per day',
        });
      }

      const request = await prisma.hostReviewRequest.create({
        data: { userId, note: body.note || null },
        select: { id: true, status: true, createdAt: true },
      });

      if (config.reportEmail) {
        try {
          await enqueueEmail({
            to: config.reportEmail,
            subject: 'Tillsamanas: manual hosting review requested',
            text: [
              'A member requested manual review for hosting access.',
              `Member: ${user.name} (${user.email ?? 'no email on file'})`,
              `Queue id: ${request.id}`,
              body.note ? `Note: ${body.note}` : '',
              `Open in console: ${config.moderationConsoleUrl}?hostReview=${encodeURIComponent(request.id)}`,
              'Approve or reject it in the host review tab.',
            ]
              .filter(Boolean)
              .join('\n'),
            kind: 'host_review',
            dedupeKey: `host-review:${request.id}`,
          });
        } catch (mailError) {
          // The queue row is durable; the alert can be retried operationally.
          console.error('[host-review] alert could not be queued:', (mailError as Error).message);
        }
      }

      return res.status(202).json({
        success: true,
        message: 'Manual review requested',
        data: { id: request.id, status: request.status },
      });
    } catch (err) {
      next(err);
    }
  },

  /** Blocking is mutual for access, but stored one-way so the blocker can undo it. */
  async blockUser(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const blockerId = req.user!.id;
      const { id } = req.params;
      if (id === blockerId) {
        return res.status(400).json({ success: false, message: 'You cannot block yourself' });
      }
      const target = await prisma.user.findUnique({
        where: { id },
        select: { id: true, deletedAt: true }
      });
      if (!target || target.deletedAt) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      await prisma.block.upsert({
        where: { blockerId_blockedId: { blockerId, blockedId: id } },
        create: { blockerId, blockedId: id },
        update: {}
      });

      // A block must also stop existing shared attendance, not only new chat.
      // The blocked member leaves the blocker's upcoming events, the blocker
      // leaves the blocked member's events, and the blocker leaves third-party
      // events where the blocked member is also going. The host's own attendee
      // row is never touched.
      const now = new Date();
      await prisma.eventAttendee.deleteMany({
        where: {
          userId: id,
          event: { hostId: blockerId, startsAt: { gt: now } },
        },
      });
      await prisma.eventAttendee.deleteMany({
        where: {
          userId: blockerId,
          event: { hostId: id, startsAt: { gt: now } },
        },
      });
      await prisma.eventAttendee.deleteMany({
        where: {
          userId: blockerId,
          event: {
            hostId: { notIn: [blockerId, id] },
            startsAt: { gt: now },
            attendees: { some: { userId: id } },
          },
        },
      });

      return res.status(201).json({ success: true, message: 'Member blocked' });
    } catch (err) {
      next(err);
    }
  },

  async unblockUser(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const blockerId = req.user!.id;
      const { id } = req.params;
      await prisma.block.deleteMany({ where: { blockerId, blockedId: id } });
      return res.status(200).json({ success: true, message: 'Member unblocked' });
    } catch (err) {
      next(err);
    }
  },

  async listBlocks(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const blocks = await prisma.block.findMany({
        where: { blockerId: req.user!.id },
        orderBy: { createdAt: 'desc' },
        select: {
          createdAt: true,
          blocked: { select: PUBLIC_USER_FIELDS }
        }
      });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({
        success: true,
        count: blocks.length,
        data: blocks.map((block) => ({
          blockedAt: block.createdAt.toISOString(),
          user: {
            ...block.blocked,
            photos: parseJsonArray(block.blocked.photos),
            languages: splitCsv(block.blocked.languages),
            interests: splitCsv(block.blocked.interests)
          }
        }))
      });
    } catch (err) {
      next(err);
    }
  },
};
