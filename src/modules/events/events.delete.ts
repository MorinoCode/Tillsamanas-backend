import { NextFunction, Response } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { invalidatePublicCache } from '../../middlewares/publicCache';
import { clearPendingEventReminders } from '../../services/emailOutbox';
import { eventPageUrls, isPublicEvent, pingIndexNow } from '../../services/indexNow';

/**
 * DELETE /api/v1/events/:id/permanent
 *
 * Removes the row for good, and only when no other member ever joined or
 * asked to join. Anything else has to be cancelled, so guests keep a record
 * and a reported event cannot disappear before a moderator sees it.
 */
export async function deleteEventPermanently(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const hostId = req.user!.id;
    const { id } = req.params;
    const outcome = await prisma.$transaction(async (tx) => {
      // The RSVP lock: a guest either joins first and blocks the delete, or
      // waits and finds no event.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id})::bigint)::text AS locked`;
      const event = await tx.event.findUnique({ where: { id } });
      if (!event) return { kind: 'missing' as const };
      if (event.hostId !== hostId) return { kind: 'forbidden' as const };
      const [guests, history, reports] = await Promise.all([
        tx.eventAttendee.count({ where: { eventId: id, userId: { not: hostId } } }),
        tx.attendanceRecord.count({ where: { eventId: id, userId: { not: hostId } } }),
        tx.report.count({
          where: { OR: [{ targetId: id }, { evidence: { path: ['message', 'eventId'], equals: id } }] },
        }),
      ]);
      if (event.hiddenAt || reports > 0) return { kind: 'moderation' as const };
      if (guests > 0 || history > 0) return { kind: 'guests' as const };
      // The relation is SET NULL, which would leave an invitation to nothing.
      await tx.invite.deleteMany({ where: { eventId: id, status: 'PENDING' } });
      await tx.notification.deleteMany({ where: { data: { contains: id } } });
      await tx.event.delete({ where: { id } });
      return { kind: 'deleted' as const, event };
    });

    if (outcome.kind === 'missing') {
      return res.status(404).json({ success: false, message: 'Event not found' });
    }
    if (outcome.kind === 'forbidden') {
      return res.status(403).json({ success: false, message: 'Only the host can delete this event' });
    }
    if (outcome.kind === 'moderation') {
      return res.status(409).json({
        success: false,
        code: 'EVENT_UNDER_MODERATION',
        message: 'This event is under moderation',
      });
    }
    if (outcome.kind === 'guests') {
      return res.status(409).json({
        success: false,
        code: 'EVENT_HAS_GUESTS',
        message: 'Someone joined or asked to join this event. Cancel it instead.',
      });
    }

    await invalidatePublicCache();
    try {
      await clearPendingEventReminders(id);
    } catch (error) {
      console.error('[events] could not clear reminders:', (error as Error).message);
    }
    if (isPublicEvent(outcome.event)) void pingIndexNow(eventPageUrls(id));
    return res.status(200).json({ success: true, data: { id } });
  } catch (err) {
    next(err);
  }
}
