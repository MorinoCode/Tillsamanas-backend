import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { invalidatePublicCache } from '../../middlewares/publicCache';
import { emitNotificationFrame } from '../../services/notificationFrames';
import { deliverRsvpNotice } from '../../services/rsvpNotices';
import { getSocketIO } from '../chat/chat.gateway';
import { eventHasBlockedAttendee, isBlockedPair } from './events.shared';
import { recordAttendance } from '../../services/attendanceHistory';
import { emitEventChatChanged } from '../../services/eventSystemMessages';
import { notifyWaitlistPromotion, promoteNextWaitlisted } from './events.waitlist';

// Repeated request/withdraw cycles for the same pair collapse into one host
// notification inside this window.
const RSVP_NOTICE_WINDOW_MS = 60 * 60 * 1000;

/** Join, leave and request-a-place behaviour. */
export const rsvpHandlers = {
  async toggleRSVP(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params;

      const event = await prisma.event.findUnique({
        where: { id },
        select: {
          id: true,
          title: true,
          startsAt: true,
          endsAt: true,
          cancelledAt: true,
          hiddenAt: true,
          hostId: true,
          joinPolicy: true,
          spotsLeft: true,
        },
      });

      if (!event) {
        return res.status(404).json({
          success: false,
          code: 'EVENT_NOT_FOUND',
          message: 'Event not found',
        });
      }
      // A hidden event must not confirm its existence, even when it was also
      // cancelled. The 404 is the same answer every other hidden read gives.
      if (event.hiddenAt) {
        return res.status(404).json({
          success: false,
          code: 'EVENT_NOT_FOUND',
          message: 'Event not found',
        });
      }
      if (event.cancelledAt) {
        return res.status(409).json({
          success: false,
          code: 'EVENT_CANCELLED',
          message: 'This event was cancelled',
        });
      }
      const hasEnded = event.endsAt
        ? event.endsAt.getTime() <= Date.now()
        : event.startsAt.getTime() <= Date.now();
      if (hasEnded) {
        return res.status(409).json({
          success: false,
          code: 'EVENT_ENDED',
          message: 'This event has already ended',
        });
      }

      const [blockedWithHost, existingRSVP] = await Promise.all([
        isBlockedPair(userId, event.hostId),
        prisma.eventAttendee.findUnique({
          where: { eventId_userId: { eventId: id, userId } },
        }),
      ]);

      if (blockedWithHost) {
        return res.status(403).json({
          success: false,
          code: 'EVENT_UNAVAILABLE',
          message: 'This event is not available',
        });
      }

      if (existingRSVP?.status === 'REJECTED') {
        return res.status(409).json({
          success: false,
          code: 'RSVP_HOST_DECLINED',
          message: 'This request was declined by the host',
        });
      }

      if (!existingRSVP && (await eventHasBlockedAttendee(id, userId))) {
        return res.status(403).json({
          success: false,
          code: 'EVENT_BLOCKED_ATTENDEE',
          message: 'This event is not available because someone attending is blocked',
        });
      }

      let isGoing = false;
      let rsvpStatus: 'PENDING' | 'APPROVED' | null = null;
      if (existingRSVP) {
        const leadMinutes = Math.max(
          0,
          Math.round((event.startsAt.getTime() - Date.now()) / 60_000)
        );
        let promoted: Awaited<ReturnType<typeof promoteNextWaitlisted>> = null;
        try {
          const withdrawal = await prisma.$transaction(async (tx) => {
            // Serialize with host approval. The status read above is outside
            // this lock, so a request can become APPROVED or REJECTED in
            // between; the delete must still append the cancellation, and a
            // host decline must stay on record instead of being withdrawn.
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id})::bigint)::text AS locked`;
            const current = await tx.eventAttendee.findUnique({
              where: { eventId_userId: { eventId: id, userId } },
              select: { status: true },
            });
            if (current?.status === 'REJECTED') return 'declined' as const;
            // A pending request is not a join, and a host leaving their own
            // event is not attendance history, so neither writes a fact.
            if (current?.status === 'APPROVED' && event.hostId !== userId) {
              await recordAttendance(tx, {
                eventId: id,
                userId,
                kind: 'CANCELLED',
                actor: 'MEMBER',
                leadMinutes,
              });
            }
            await tx.eventAttendee.delete({
              where: { eventId_userId: { eventId: id, userId } },
            });
            // Automatically promote the earliest waitlisted guest when an
            // approved spot opens on a capped OPEN event.
            if (current?.status === 'APPROVED' && event.spotsLeft != null) {
              promoted = await promoteNextWaitlisted(tx, id, event.title, {
                hostId: event.hostId,
                joinPolicy: event.joinPolicy,
              });
            }
            return 'left' as const;
          });
          if (withdrawal === 'declined') {
            return res.status(409).json({
              success: false,
              code: 'RSVP_HOST_DECLINED',
              message: 'This request was declined by the host',
            });
          }
          // Evict the departing member's open sockets from the event group chat.
          const io = getSocketIO();
          if (io && typeof (io as any).in === 'function') {
            (io as any).in(userId).socketsLeave?.(`event_chat_${id}`);
          }
          await notifyWaitlistPromotion(promoted, id);
        } catch (err: any) {
          if (err?.code !== 'P2025') throw err;
        }
        isGoing = false;
      } else {
        // Serialize joins for this event. A plain count-then-create race lets
        // two people take the last place at the same time.
        const joinResult = await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id})::bigint)::text AS locked`;
          const fresh = await tx.event.findUnique({
            where: { id },
            select: {
              hostId: true,
              spotsLeft: true,
              cancelledAt: true,
              hiddenAt: true,
              joinPolicy: true,
            },
          });
          if (!fresh || fresh.cancelledAt || fresh.hiddenAt) return 'unavailable';
          if (fresh.joinPolicy === 'INVITE_ONLY') return 'invite_only';
          // Recheck the host block inside the lock: a block committed after the
          // pre-transaction check must still stop this join, even when the
          // host has no attendee row yet (its row is created with the event).
          const hostBlocked = await tx.block.findFirst({
            where: {
              OR: [
                { blockerId: userId, blockedId: fresh.hostId },
                { blockerId: fresh.hostId, blockedId: userId },
              ],
            },
            select: { blockerId: true },
          });
          if (hostBlocked) return 'blocked';
          const blockedAttendee = await tx.eventAttendee.findFirst({
            where: {
              eventId: id,
              userId: { not: userId },
              status: 'APPROVED',
              user: {
                OR: [
                  { blocksMade: { some: { blockedId: userId } } },
                  { blocksReceived: { some: { blockerId: userId } } },
                ],
              },
            },
            select: { id: true },
          });
          if (blockedAttendee) return 'blocked';
          if (fresh.spotsLeft != null) {
            const attending = await tx.eventAttendee.count({
              where: { eventId: id, status: 'APPROVED' },
            });
            if (attending >= fresh.spotsLeft) return 'full';
          }
          const requestedStatus = fresh.joinPolicy === 'APPROVAL' ? 'PENDING' : 'APPROVED';
          let created = false;
          try {
            await tx.eventAttendee.create({
              data: { eventId: id, userId, status: requestedStatus },
            });
            created = true;
          } catch (err: any) {
            if (err?.code !== 'P2002') throw err;
          }
          // A duplicate create means another request already holds the row; it
          // must not append a second JOINED fact.
          if (created && requestedStatus === 'APPROVED') {
            await recordAttendance(tx, {
              eventId: id,
              userId,
              kind: 'JOINED',
              actor: 'MEMBER',
            });
          }
          return requestedStatus === 'PENDING' ? 'requested' : 'joined';
        });

        if (joinResult === 'full') {
          return res.status(409).json({
            success: false,
            code: 'EVENT_FULL',
            message: 'This event is full',
          });
        }
        if (joinResult === 'unavailable') {
          return res.status(409).json({
            success: false,
            code: 'EVENT_UNAVAILABLE',
            message: 'This event is not available',
          });
        }
        if (joinResult === 'blocked') {
          return res.status(403).json({
            success: false,
            code: 'EVENT_UNAVAILABLE',
            message: 'This event is not available',
          });
        }
        if (joinResult === 'invite_only') {
          return res.status(403).json({
            success: false,
            code: 'EVENT_INVITE_ONLY',
            message: 'This event is invitation only',
          });
        }
        isGoing = joinResult === 'joined';
        if (isGoing) emitEventChatChanged(id);
        rsvpStatus = joinResult === 'requested' ? 'PENDING' : 'APPROVED';
      }

      if (rsvpStatus === 'PENDING') {
        // The host needs to know who is asking; an anonymous "new request"
        // leaves them unable to make an informed decision from the bell.
        const requester = await prisma.user.findUnique({
          where: { id: userId },
          select: { name: true },
        });
        const notice = await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id})::bigint)::text AS locked`;
          const fresh = await tx.event.findUnique({
            where: { id },
            select: { title: true, hiddenAt: true, cancelledAt: true },
          });
          if (!fresh || fresh.hiddenAt || fresh.cancelledAt) return null;
          // One notice per event and requester per hour; request/withdraw
          // cycles return success without adding rows or socket frames.
          const recentNotice = await tx.notification.findFirst({
            where: {
              userId: event.hostId,
              type: 'EVENT_RSVP_REQUESTED',
              createdAt: { gte: new Date(Date.now() - RSVP_NOTICE_WINDOW_MS) },
              AND: [
                { data: { contains: `"eventId":${JSON.stringify(id)}` } },
                { data: { contains: `"requesterId":${JSON.stringify(userId)}` } },
              ],
            },
            select: { id: true },
          });
          if (recentNotice) return null;
          const notice = await tx.notification.create({
            data: {
              userId: event.hostId,
              type: 'EVENT_RSVP_REQUESTED',
              data: JSON.stringify({
                eventId: id,
                eventTitle: fresh.title,
                requesterId: userId,
                // `JSON.stringify` drops an undefined value, so a deleted
                // requester stores exactly the same payload without a branch.
                requesterName: requester?.name,
              }),
            },
            select: { id: true, type: true, data: true, createdAt: true },
          });
          return notice;
        });
        if (notice) {
          emitNotificationFrame(getSocketIO(), event.hostId, 'event_notification', notice);
          getSocketIO()?.to(event.hostId).emit('event_changed', {
            eventId: id,
            kind: 'EVENT_RSVP_REQUESTED',
          });
          await deliverRsvpNotice(event.hostId, notice);
        }
      }

      const count = await prisma.eventAttendee.count({
        where: { eventId: id, status: 'APPROVED' },
      });
      // The guest-visible attendee count is part of the cached card.
      await invalidatePublicCache();
      return res.status(200).json({
        success: true,
        message: isGoing
          ? 'RSVP confirmed'
          : rsvpStatus === 'PENDING'
            ? 'RSVP request sent to the host'
            : 'Left event',
        data: { eventId: id, isGoing, rsvpStatus, attendeeCount: count },
      });
    } catch (err) {
      next(err);
    }
  },
};
