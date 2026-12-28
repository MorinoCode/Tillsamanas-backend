import { NextFunction, Response } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { invalidatePublicCache } from '../../middlewares/publicCache';
import { recordAttendance } from '../../services/attendanceHistory';
import { emitEventChatChanged } from '../../services/eventSystemMessages';
import { emitNotificationFrame } from '../../services/notificationFrames';
import { deliverRsvpNotice } from '../../services/rsvpNotices';
import { getSocketIO } from '../chat/chat.gateway';
import { eventHasBlockedAttendee, isBlockedPair } from './events.shared';

/**
 * Promotes the earliest eligible WAITLISTED member to APPROVED inside an
 * existing event-locked transaction when a spot opens up on an OPEN event.
 * Excludes deleted, suspended, or blocked members so waitlist promotion can
 * never bypass safety boundaries or APPROVAL host gating.
 */
export async function promoteNextWaitlisted(
  tx: any,
  eventId: string,
  eventTitle: string,
  options: { hostId?: string; joinPolicy?: 'OPEN' | 'APPROVAL' | 'INVITE_ONLY' } = {}
): Promise<{
  userId: string;
  notice: { id: string; type: string; data: string; createdAt: Date };
} | null> {
  if (options.joinPolicy && options.joinPolicy !== 'OPEN') return null;
  if (typeof tx?.eventAttendee?.findFirst !== 'function') return null;
  const now = new Date();
  const nextInLine = await tx.eventAttendee.findFirst({
    where: {
      eventId,
      status: 'WAITLISTED',
      user: {
        deletedAt: null,
        OR: [{ suspendedAt: null }, { suspendedUntil: { lte: now } }],
        ...(options.hostId
          ? {
              blocksMade: { none: { blockedId: options.hostId } },
              blocksReceived: { none: { blockerId: options.hostId } },
            }
          : {}),
      },
    },
    orderBy: { joinedAt: 'asc' },
    select: { userId: true },
  });
  if (!nextInLine) return null;

  // Guard against promoting someone who has a block with any currently approved guest.
  if (typeof tx?.block?.findFirst === 'function' && typeof tx?.eventAttendee?.findMany === 'function') {
    const approvedRows: Array<{ userId: string }> =
      (await tx.eventAttendee.findMany({
        where: { eventId, status: 'APPROVED' },
        select: { userId: true },
      })) ?? [];
    const approvedIds = approvedRows.map((r) => r.userId);
    if (approvedIds.length > 0) {
      const conflict = await tx.block.findFirst({
        where: {
          OR: [
            { blockerId: nextInLine.userId, blockedId: { in: approvedIds } },
            { blockerId: { in: approvedIds }, blockedId: nextInLine.userId },
          ],
        },
        select: { id: true },
      });
      if (conflict) return null;
    }
  }

  await tx.eventAttendee.update({
    where: { eventId_userId: { eventId, userId: nextInLine.userId } },
    data: { status: 'APPROVED', decidedAt: now },
  });
  await recordAttendance(tx, {
    eventId,
    userId: nextInLine.userId,
    kind: 'JOINED',
    actor: 'SYSTEM',
  });
  const notice = await tx.notification.create({
    data: {
      userId: nextInLine.userId,
      type: 'EVENT_WAITLIST_PROMOTED',
      data: JSON.stringify({ eventId, eventTitle }),
    },
    select: { id: true, type: true, data: true, createdAt: true },
  });

  return { userId: nextInLine.userId, notice };
}

export async function notifyWaitlistPromotion(
  promoted: {
    userId: string;
    notice: { id: string; type: string; data: string; createdAt: Date };
  } | null,
  eventId: string
): Promise<void> {
  if (!promoted) return;
  emitEventChatChanged(eventId);
  const io = getSocketIO();
  emitNotificationFrame(io, promoted.userId, 'event_notification', promoted.notice);
  io?.to(promoted.userId).emit('event_changed', {
    eventId,
    kind: 'EVENT_WAITLIST_PROMOTED',
  });
  await deliverRsvpNotice(promoted.userId, promoted.notice);
}

export const waitlistHandlers = {
  /** POST /api/v1/events/:id/waitlist */
  async joinWaitlist(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params;

      const event = await prisma.event.findUnique({
        where: { id },
        select: {
          id: true,
          hostId: true,
          startsAt: true,
          endsAt: true,
          cancelledAt: true,
          hiddenAt: true,
          joinPolicy: true,
          spotsLeft: true,
        },
      });
      if (!event || event.hiddenAt) {
        return res.status(404).json({ success: false, message: 'Event not found' });
      }
      if (event.cancelledAt) {
        return res.status(409).json({
          success: false,
          code: 'EVENT_CANCELLED',
          message: 'This event was cancelled',
        });
      }
      const ended = event.endsAt
        ? event.endsAt.getTime() <= Date.now()
        : event.startsAt.getTime() <= Date.now();
      if (ended) {
        return res.status(409).json({
          success: false,
          code: 'EVENT_ENDED',
          message: 'This event has already ended',
        });
      }
      if (event.joinPolicy === 'INVITE_ONLY') {
        return res.status(403).json({
          success: false,
          code: 'EVENT_INVITE_ONLY',
          message: 'This event is invitation only',
        });
      }
      if (event.joinPolicy === 'APPROVAL') {
        return res.status(409).json({
          success: false,
          code: 'WAITLIST_UNAVAILABLE_FOR_APPROVAL',
          message: 'Approval events use host review requests instead of automatic waitlist.',
        });
      }
      if (event.spotsLeft == null) {
        return res.status(409).json({
          success: false,
          code: 'EVENT_NOT_FULL',
          message: 'This event has open spots; join directly instead.',
        });
      }
      const [blockedWithHost, blockedAttendee, existing] = await Promise.all([
        isBlockedPair(userId, event.hostId),
        eventHasBlockedAttendee(id, userId),
        prisma.eventAttendee.findUnique({
          where: { eventId_userId: { eventId: id, userId } },
          select: { status: true },
        }),
      ]);
      if (blockedWithHost || blockedAttendee) {
        return res.status(403).json({
          success: false,
          code: 'EVENT_UNAVAILABLE',
          message: 'This event is not available',
        });
      }
      if (existing?.status === 'APPROVED') {
        return res.status(409).json({ success: false, message: 'You are already attending this event' });
      }
      if (existing?.status === 'PENDING') {
        return res.status(409).json({ success: false, message: 'Your attendance request is already pending' });
      }
      if (existing?.status === 'REJECTED') {
        return res.status(409).json({
          success: false,
          code: 'RSVP_HOST_DECLINED',
          message: 'This request was declined by the host',
        });
      }
      if (existing?.status === 'WAITLISTED') {
        const position = await prisma.eventAttendee.count({
          where: { eventId: id, status: 'WAITLISTED' },
        });
        return res.status(200).json({
          success: true,
          data: { eventId: id, rsvpStatus: 'WAITLISTED', waitlistCount: position },
        });
      }

      const approvedCount = await prisma.eventAttendee.count({
        where: { eventId: id, status: 'APPROVED' },
      });
      if (approvedCount < event.spotsLeft) {
        return res.status(409).json({
          success: false,
          code: 'EVENT_NOT_FULL',
          message: 'This event still has open spots; join directly instead.',
        });
      }

      try {
        await prisma.eventAttendee.create({
          data: { eventId: id, userId, status: 'WAITLISTED' },
        });
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err;
      }
      const waitlistCount = await prisma.eventAttendee.count({
        where: { eventId: id, status: 'WAITLISTED' },
      });
      await invalidatePublicCache();
      return res.status(201).json({
        success: true,
        data: { eventId: id, rsvpStatus: 'WAITLISTED', waitlistCount },
      });
    } catch (err) {
      next(err);
    }
  },

  /** DELETE /api/v1/events/:id/waitlist */
  async leaveWaitlist(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params;
      await prisma.eventAttendee.deleteMany({
        where: { eventId: id, userId, status: 'WAITLISTED' },
      });
      return res.status(200).json({
        success: true,
        data: { eventId: id, rsvpStatus: null },
      });
    } catch (err) {
      next(err);
    }
  },
};
