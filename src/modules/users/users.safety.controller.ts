import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { config } from '../../config';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { clearPendingEventMail, enqueueEmail, kickEmailOutbox } from '../../services/emailOutbox';
import { recordAuthUnauthorized } from '../../services/authMetrics';
import { lockUserPair } from '../../services/userLocks';
import { invalidateUserBlocksCache } from '../../services/nearbyCache';
import { invalidatePublicCache } from '../../middlewares/publicCache';
import { getSocketIO } from '../chat/chat.gateway';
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

      // Serialize the pending/daily quota checks, the insert and the alert with
      // account erasure (which takes the same per-user lock) so a burst cannot
      // create several rows from one allowance and a request cannot outlive a
      // concurrent deletion.
      let mailQueued = false;
      const outcome = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))::text AS locked`;
        const lockedUser = await tx.user.findUnique({
          where: { id: userId },
          select: { deletedAt: true },
        });
        if (!lockedUser || lockedUser.deletedAt) return { kind: 'gone' as const };
        const pending = await tx.hostReviewRequest.findFirst({
          where: { userId, status: 'PENDING' },
          select: { id: true, createdAt: true },
        });
        if (pending) {
          return { kind: 'pending' as const, id: pending.id };
        }

        const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const recent = await tx.hostReviewRequest.count({
          where: { userId, createdAt: { gte: since } },
        });
        if (recent > 0) {
          return { kind: 'limited' as const };
        }

        const created = await tx.hostReviewRequest.create({
          data: { userId, note: body.note || null },
          select: { id: true, status: true, createdAt: true },
        });
        if (config.reportEmail) {
          // Queue the alert in the same transaction as the request so erasure
          // cannot commit between them. A database error aborts the
          // transaction and rolls back the request too; catching it here would
          // leave PostgreSQL with an aborted transaction, so let it propagate.
          await enqueueEmail(
            {
              to: config.reportEmail,
              subject: 'Tillsamanas: manual hosting review requested',
              text: [
                'A member requested manual review for hosting access.',
                `Member: ${user.name} (${user.email ?? 'no email on file'})`,
                `Queue id: ${created.id}`,
                body.note ? `Note: ${body.note}` : '',
                `Open in console: ${config.moderationConsoleUrl}?hostReview=${encodeURIComponent(created.id)}`,
                'Approve or reject it in the host review tab.',
              ]
                .filter(Boolean)
                .join('\n'),
              kind: 'host_review',
              dedupeKey: `host-review:${created.id}`,
            },
            { client: tx }
          );
          mailQueued = true;
        }
        return { kind: 'created' as const, request: created };
      });

      if (outcome.kind === 'gone') {
        recordAuthUnauthorized();
        return res.status(401).json({ success: false, message: 'Account not available' });
      }
      if (outcome.kind === 'pending') {
        return res.status(200).json({
          success: true,
          message: 'A manual review is already pending',
          data: { id: outcome.id, status: 'PENDING' },
        });
      }
      if (outcome.kind === 'limited') {
        return res.status(429).json({
          success: false,
          message: 'You can request a manual review once per day',
        });
      }
      const request = outcome.request;
      if (mailQueued) kickEmailOutbox();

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
        select: { id: true, email: true, deletedAt: true }
      });
      if (!target || target.deletedAt) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // Events that have not ended yet, including ones already in progress.
      // The old `startsAt > now` predicate left an approved attendee row (and
      // later update/reminder mail with the private venue) for a running event.
      const now = new Date();
      const notEnded = [
        { endsAt: { gt: now } },
        { endsAt: null, startsAt: { gt: now } },
      ];

      const affectedEventIds = await prisma.$transaction(async (tx) => {
        // Take the pair lock first, before any event lock. Invites and accepts
        // take the same pair lock, so a block racing either one is ordered and
        // the transaction that runs second sees the committed result.
        await lockUserPair(tx, blockerId, id);
        // Take the per-event lock used by RSVP, host approval and invite
        // acceptance in a stable order before changing rows. A concurrent join
        // either commits first and is removed here, or waits on the lock and
        // reads the committed block inside its own transaction.
        const [hostedEvents, attendingRows] = await Promise.all([
          tx.event.findMany({
            where: { hostId: { in: [blockerId, id] }, OR: notEnded },
            select: { id: true },
          }),
          tx.eventAttendee.findMany({
            where: { userId: { in: [blockerId, id] }, event: { OR: notEnded } },
            select: { eventId: true },
          }),
        ]);
        const eventIds = [
          ...new Set([
            ...hostedEvents.map((row: { id: string }) => row.id),
            ...attendingRows.map((row: { eventId: string }) => row.eventId),
          ]),
        ].sort();
        for (const eventId of eventIds) {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${eventId})::bigint)::text AS locked`;
        }

        await tx.block.upsert({
          where: { blockerId_blockedId: { blockerId, blockedId: id } },
          create: { blockerId, blockedId: id },
          update: {}
        });

        // A block must also stop existing shared attendance, not only new chat.
        // The blocked member leaves the blocker's events that have not ended,
        // the blocker leaves the blocked member's live events, and the blocker
        // leaves third-party events where the blocked member is also going.
        // The host's own attendee row is never touched.
        await tx.eventAttendee.deleteMany({
          where: {
            userId: id,
            event: { hostId: blockerId, OR: notEnded },
          },
        });
        await tx.eventAttendee.deleteMany({
          where: {
            userId: blockerId,
            event: { hostId: id, OR: notEnded },
          },
        });
        await tx.eventAttendee.deleteMany({
          where: {
            userId: blockerId,
            event: {
              hostId: { notIn: [blockerId, id] },
              OR: notEnded,
              attendees: { some: { userId: id } },
            },
          },
        });

        // Remove mutual host follows and bookmarks of each other's events.
        if (typeof (tx as any).hostFollow?.deleteMany === 'function') {
          await (tx as any).hostFollow.deleteMany({
            where: {
              OR: [
                { followerId: blockerId, hostId: id },
                { followerId: id, hostId: blockerId },
              ],
            },
          });
        }
        if (typeof (tx as any).eventBookmark?.deleteMany === 'function') {
          await (tx as any).eventBookmark.deleteMany({
            where: {
              OR: [
                { userId: blockerId, event: { hostId: id } },
                { userId: id, event: { hostId: blockerId } },
              ],
            },
          });
        }

        // Unsent reminder or update mail for the blocked member can carry this
        // host's private venue, so remove it in the same transaction.
        await clearPendingEventMail(id, target.email, tx);
        return eventIds;
      });

      // Evict both sides' live sockets from any shared event group chat rooms
      // so a blocked user cannot continue receiving live messages after removal.
      const io = getSocketIO();
      if (io && typeof (io as any).in === 'function') {
        for (const eventId of affectedEventIds) {
          (io as any).in(id).socketsLeave?.(`event_chat_${eventId}`);
          (io as any).in(blockerId).socketsLeave?.(`event_chat_${eventId}`);
        }
      }

      await invalidateUserBlocksCache(blockerId, id);
      if (affectedEventIds.length > 0) {
        await invalidatePublicCache();
      }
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
      await invalidateUserBlocksCache(blockerId, id);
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
