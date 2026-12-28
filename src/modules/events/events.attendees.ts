import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { invalidatePublicCache } from '../../middlewares/publicCache';
import { emitNotificationFrame } from '../../services/notificationFrames';
import { deliverRsvpNotice } from '../../services/rsvpNotices';
import { getSocketIO } from '../chat/chat.gateway';
import { attendeeDecisionSchema, MAX_DECISION_REASON } from './events.schemas';
import { recordAttendance } from '../../services/attendanceHistory';
import { emitEventChatChanged } from '../../services/eventSystemMessages';
import { notifyWaitlistPromotion, promoteNextWaitlisted } from './events.waitlist';

async function decideAttendee(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
  approve: boolean
) {
  try {
    const parsed = attendeeDecisionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: `Decision reason must be at most ${MAX_DECISION_REASON} characters`,
      });
    }
    const reason = parsed.data.reason?.trim() || null;
    const hostId = req.user!.id;
    const { id, userId } = req.params;
    const event = await prisma.event.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        hostId: true,
        startsAt: true,
        endsAt: true,
        cancelledAt: true,
        hiddenAt: true,
        spotsLeft: true,
      },
    });
    if (!event || event.hiddenAt) {
      return res.status(404).json({ success: false, message: 'Event not found' });
    }
    if (event.hostId !== hostId) {
      return res.status(403).json({ success: false, message: 'Only the host can decide attendance' });
    }
    if (event.cancelledAt) {
      return res.status(409).json({ success: false, message: 'This event was cancelled' });
    }
    const ended = event.endsAt
      ? event.endsAt.getTime() <= Date.now()
      : event.startsAt.getTime() <= Date.now();
    if (ended) {
      return res.status(409).json({ success: false, message: 'This event has already ended' });
    }

    const attendee = await prisma.eventAttendee.findUnique({
      where: { eventId_userId: { eventId: id, userId } },
      include: { user: { select: { id: true, name: true } } },
    });
    if (!attendee) {
      return res.status(404).json({ success: false, message: 'Attendance request not found' });
    }
    if (attendee.status !== 'PENDING') {
      return res.status(409).json({ success: false, message: 'This request has already been decided' });
    }

    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id})::bigint)::text AS locked`;
      const fresh = await tx.event.findUnique({
        where: { id },
        select: { title: true, hostId: true, cancelledAt: true, hiddenAt: true, spotsLeft: true },
      });
      if (!fresh || fresh.hostId !== hostId) return 'missing' as const;
      if (fresh.hiddenAt) return 'hidden' as const;
      if (fresh.cancelledAt) return 'cancelled' as const;
      if (approve) {
        // The host<->guest block must reject the approval even when the host's
        // own attendee row is gone.
        const hostBlocked = await tx.block.findFirst({
          where: {
            OR: [
              { blockerId: fresh.hostId, blockedId: userId },
              { blockerId: userId, blockedId: fresh.hostId },
            ],
          },
          select: { id: true },
        });
        if (hostBlocked) return 'blocked' as const;
        // A host approval must not seat a blocked pair together; the same
        // rule guards direct RSVP joins.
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
        if (blockedAttendee) return 'blocked' as const;
      }
      if (approve && fresh.spotsLeft != null) {
        const approved = await tx.eventAttendee.count({
          where: { eventId: id, status: 'APPROVED' },
        });
        if (approved >= fresh.spotsLeft) return 'full' as const;
      }
      const decided = await tx.eventAttendee.updateMany({
        where: { eventId: id, userId, status: 'PENDING' },
        data: {
          status: approve ? 'APPROVED' : 'REJECTED',
          decidedAt: new Date(),
          decisionReason: reason,
        },
      });
      if (decided.count === 0) return 'decided' as const;
      if (approve) {
        await recordAttendance(tx, {
          eventId: id,
          userId,
          kind: 'JOINED',
          actor: 'HOST',
        });
      }
      const notice = await tx.notification.create({
        data: {
          userId: attendee.userId,
          type: approve ? 'EVENT_RSVP_APPROVED' : 'EVENT_RSVP_REJECTED',
          data: JSON.stringify({
            eventId: event.id,
            eventTitle: fresh.title,
            approved: approve,
            // Host-authored and delivered to this guest only. It is not part
            // of the event card or any other member's view.
            reason,
          }),
        },
        select: { id: true, type: true, data: true, createdAt: true },
      });
      return { notice } as const;
    });
    if (result === 'full') {
      return res.status(409).json({
        success: false,
        code: 'EVENT_FULL',
        message: 'This event is full',
      });
    }
    if (result === 'hidden') {
      return res.status(404).json({ success: false, message: 'Event not found' });
    }
    if (result === 'cancelled') {
      return res.status(409).json({ success: false, message: 'This event was cancelled' });
    }
    if (result === 'decided') {
      return res.status(409).json({ success: false, message: 'This request has already been decided' });
    }
    if (result === 'blocked') {
      return res.status(403).json({
        success: false,
        code: 'EVENT_BLOCKED_ATTENDEE',
        message: 'This event is not available because someone attending is blocked',
      });
    }
    if (result === 'missing') {
      return res.status(403).json({ success: false, message: 'Only the host can decide attendance' });
    }

    emitNotificationFrame(getSocketIO(), attendee.userId, 'event_notification', result.notice);
    getSocketIO()?.to(attendee.userId).emit('event_changed', {
      eventId: event.id,
      kind: approve ? 'EVENT_RSVP_APPROVED' : 'EVENT_RSVP_REJECTED',
    });
    if (approve) emitEventChatChanged(event.id);
    await deliverRsvpNotice(attendee.userId, result.notice);
    await invalidatePublicCache();

    return res.status(200).json({
      success: true,
      data: { userId, status: approve ? 'APPROVED' : 'REJECTED', reason },
    });
  } catch (err) {
    next(err);
  }
}

/** Host decisions and check-ins on attendance records. */
export const attendeeHandlers = {
  async approveAttendee(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    return decideAttendee(req, res, next, true);
  },

  async declineAttendee(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    return decideAttendee(req, res, next, false);
  },

  /**
   * POST /api/v1/events/:id/attendees/:userId/remove
   * Takes an approved guest out. The row becomes REJECTED, so the guest loses
   * the private address and the chat and cannot simply join again.
   */
  async removeAttendee(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const parsed = attendeeDecisionSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: `Decision reason must be at most ${MAX_DECISION_REASON} characters`,
        });
      }
      const reason = parsed.data.reason?.trim() || null;
      const hostId = req.user!.id;
      const { id, userId } = req.params;
      const result = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id})::bigint)::text AS locked`;
        const event = await tx.event.findUnique({
          where: { id },
          select: {
            title: true,
            hostId: true,
            startsAt: true,
            endsAt: true,
            cancelledAt: true,
            hiddenAt: true,
            spotsLeft: true,
            joinPolicy: true,
          },
        });
        if (!event || event.hiddenAt) return 'missing' as const;
        if (event.hostId !== hostId) return 'forbidden' as const;
        if (event.cancelledAt || (event.endsAt ?? event.startsAt).getTime() <= Date.now()) {
          return 'closed' as const;
        }
        if (userId === hostId) return 'not_guest' as const;
        const removed = await tx.eventAttendee.updateMany({
          where: { eventId: id, userId, status: 'APPROVED' },
          data: {
            status: 'REJECTED',
            decidedAt: new Date(),
            decisionReason: reason,
            checkedInAt: null,
            checkedInBy: null,
          },
        });
        if (removed.count === 0) return 'not_guest' as const;
        await recordAttendance(tx, {
          eventId: id,
          userId,
          kind: 'CANCELLED',
          actor: 'HOST',
          leadMinutes: Math.max(0, Math.round((event.startsAt.getTime() - Date.now()) / 60_000)),
        });
        const notice = await tx.notification.create({
          data: {
            userId,
            type: 'EVENT_GUEST_REMOVED',
            data: JSON.stringify({ eventId: id, eventTitle: event.title, reason }),
          },
          select: { id: true, type: true, data: true, createdAt: true },
        });
        const promoted =
          event.spotsLeft != null
            ? await promoteNextWaitlisted(tx, id, event.title, {
                hostId,
                joinPolicy: event.joinPolicy,
              })
            : null;
        return { notice, promoted };
      });
      if (result === 'missing') {
        return res.status(404).json({ success: false, message: 'Event not found' });
      }
      if (result === 'forbidden') {
        return res.status(403).json({ success: false, message: 'Only the host can remove guests' });
      }
      if (result === 'closed') {
        return res.status(409).json({ success: false, message: 'This event is cancelled or has ended' });
      }
      if (result === 'not_guest') {
        return res.status(404).json({ success: false, message: 'Approved attendee not found' });
      }

      const io = getSocketIO();
      io?.in(userId).socketsLeave(`event_chat_${id}`);
      emitNotificationFrame(io, userId, 'event_notification', result.notice);
      io?.to(userId).emit('event_changed', { eventId: id, kind: 'EVENT_GUEST_REMOVED' });
      await notifyWaitlistPromotion(result.promoted, id);
      await invalidatePublicCache();
      return res.status(200).json({ success: true, data: { userId, status: 'REJECTED', reason } });
    } catch (err) {
      next(err);
    }
  },

  /** POST /api/v1/events/:id/attendees/:userId/checkin */
  async checkInAttendee(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const hostId = req.user!.id;
      const { id, userId } = req.params;
      const event = await prisma.event.findUnique({
        where: { id },
        select: { id: true, hostId: true, hiddenAt: true, cancelledAt: true },
      });
      if (!event || event.hiddenAt) {
        return res.status(404).json({ success: false, message: 'Event not found' });
      }
      if (event.hostId !== hostId) {
        return res.status(403).json({ success: false, message: 'Only the host can check in guests' });
      }
      if (event.cancelledAt) {
        return res.status(409).json({ success: false, message: 'This event was cancelled' });
      }

      const attendee = await prisma.eventAttendee.findUnique({
        where: { eventId_userId: { eventId: id, userId } },
        select: { status: true, checkedInAt: true },
      });
      if (!attendee || attendee.status !== 'APPROVED') {
        return res.status(404).json({ success: false, message: 'Approved attendee not found' });
      }

      const explicit = typeof req.body?.checkedIn === 'boolean' ? req.body.checkedIn : null;
      const nextCheckedIn = explicit !== null ? explicit : !attendee.checkedInAt;
      const checkedInAt = nextCheckedIn ? new Date() : null;

      await prisma.eventAttendee.update({
        where: { eventId_userId: { eventId: id, userId } },
        data: { checkedInAt, checkedInBy: nextCheckedIn ? hostId : null },
      });

      return res.status(200).json({
        success: true,
        data: {
          eventId: id,
          userId,
          checkedIn: nextCheckedIn,
          checkedInAt: checkedInAt ? checkedInAt.toISOString() : null,
        },
      });
    } catch (err) {
      next(err);
    }
  },
};
