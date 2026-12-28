import { prisma } from '../db/prisma';
import { invalidatePublicCache } from '../middlewares/publicCache';
import { clearPendingEventReminders } from './emailOutbox';
import { emitEventChatChanged, postEventSystemMessage } from './eventSystemMessages';
import { notifyEventAttendees } from './notifications';

const HOST_SELECT = {
  select: { name: true, avatarUrl: true, isVerified: true, deletedAt: true },
} as const;

/**
 * Cancels an event and performs both side effects every cancellation needs:
 * drop queued reminders for the cancelled instant, then tell attendees in-app
 * and over the socket (mail is queued by the notification service).
 *
 * The claim runs under the same per-event advisory lock as edit and RSVP. A
 * concurrent edit therefore either finishes before the cancellation or sees
 * `cancelledAt` and refuses; a concurrent RSVP either joins before the
 * cancellation (and is notified) or sees the cancelled row. Two DELETE
 * requests produce one cancellation, one guest notification and one email.
 *
 * The durable cancellation is the only part that may throw. A reminder or
 * notification failure is reported to the caller as a warning, because rolling
 * the cancellation back would leave people travelling to an event that is not
 * happening.
 */
export async function cancelEventAndNotify(eventId: string, reason?: string | null) {
  const claimed = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${eventId})::bigint)::text AS locked`;

    const existing = await tx.event.findUnique({
      where: { id: eventId },
      include: { host: HOST_SELECT },
    });
    if (!existing) return null;

    if (existing.cancelledAt) {
      return { event: existing, alreadyCancelled: true, notificationWarning: false };
    }
    // Re-check under the same row lock as edit/RSVP. A moderator can hide the
    // event after the controller's early read but before this transaction.
    if (existing.hiddenAt) {
      return { hidden: true as const };
    }

    // The lock is held until this transaction commits, so a simultaneous
    // cancellation/RSVP/edit is serialized after the cancelled row is visible.
    const event = await tx.event.update({
      where: { id: eventId },
      data: { cancelledAt: new Date(), cancelledReason: reason?.trim() || null },
      include: { host: HOST_SELECT },
    });
    await postEventSystemMessage(tx, {
      eventId,
      senderId: event.hostId,
      type: 'EVENT_CANCELLED',
    });
    return { event, alreadyCancelled: false, notificationWarning: false };
  });

  if (!claimed) return null;
  if ('hidden' in claimed) return claimed;
  if (claimed.alreadyCancelled) return claimed;

  emitEventChatChanged(eventId);

  // A cancelled event must leave the anonymous feed immediately, not after the
  // public cache's TTL.
  await invalidatePublicCache();

  let warning = false;

  try {
    await clearPendingEventReminders(eventId);
  } catch (err) {
    warning = true;
    console.error(
      `[events] could not clear reminders for cancelled event ${eventId}:`,
      (err as Error).message
    );
  }

  try {
    await notifyEventAttendees(claimed.event, 'EVENT_CANCELLED', [], reason);
  } catch (err) {
    warning = true;
    // The cancellation itself is durable; a failed notice must not make the
    // host retry a DELETE that is already applied.
    console.error(
      `[events] cancellation notice failed for event ${eventId}:`,
      (err as Error).message
    );
  }

  return { event: claimed.event, alreadyCancelled: false, notificationWarning: warning };
}
