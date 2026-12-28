import type { NotificationType } from '@prisma/client';
import { prisma } from '../db/prisma';
import { getSocketIO } from '../modules/chat/chat.gateway';
import { enqueueEmail } from './emailOutbox';
import { eventCancelledEmail, eventUpdatedEmail, type EventChange } from './emailTemplates';
import { isLanguage } from './lang';
import { formatLocation } from '../utils/location';
import { formatWhen } from '../utils/stockholm';
import { emitNotificationFrame } from './notificationFrames';
import { eventEmailVenue } from './eventVisibility';

interface EventNoticeInput {
  id: string;
  title: string;
  startsAt: Date;
  venue: string;
  privateVenue?: string | null;
  privateVenueHistory?: string[] | null;
  city: string;
  hostId: string;
  updatedAt: Date;
  cancelledReason?: string | null;
}

// Repeated edits inside this window share one notice per attendee, so a host
// cannot flood the attendee list (or the mail outbox) by editing in a loop.
const UPDATE_NOTIFICATION_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * One persistent notice per attendee, plus a live socket event. Email is
 * queued separately so a provider outage can never block a cancellation; the
 * outbox retries it.
 */
export async function notifyEventAttendees(
  event: EventNoticeInput,
  type: Extract<NotificationType, 'EVENT_UPDATED' | 'EVENT_CANCELLED'>,
  changes: EventChange[] = [],
  reason?: string | null
): Promise<void> {
  const io = getSocketIO();
  const payload = {
    eventId: event.id,
    title: event.title,
    changes,
    cancelled: type === 'EVENT_CANCELLED',
    ...(reason ? { reason } : {}),
  };
  const data = JSON.stringify(payload);
  type Delivery = {
    user: {
      id: string;
      email: string | null;
      locale: string | null;
      emailNotifications: boolean;
      deletedAt: Date | null;
    };
    notice: { id: string; type: string; data: string; createdAt: Date };
  };
  const deliveries: Delivery[] = [];

  // A hide takes the same lock. It either wins before this block (and no
  // hidden-title notice is created) or waits until these rows exist and then
  // scrubs them. Creating notifications after releasing the event lock left a
  // window where hide had already scrubbed and this loop recreated the title.
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${event.id})::bigint)::text AS locked`;
    const fresh = await tx.event.findUnique({
      where: { id: event.id },
      select: { hiddenAt: true },
    });
    if (!fresh || fresh.hiddenAt) return;

    const attendees = await tx.eventAttendee.findMany({
      where: {
        eventId: event.id,
        userId: { not: event.hostId },
        status: 'APPROVED',
        // A host-blocked attendee must not get update/cancellation mail with
        // the event's private venue, even if a stale attendee row survived.
        user: {
          blocksMade: { none: { blockedId: event.hostId } },
          blocksReceived: { none: { blockerId: event.hostId } },
        },
      },
      select: {
        user: {
          select: {
            id: true,
            email: true,
            locale: true,
            emailNotifications: true,
            deletedAt: true,
          },
        },
      },
    });
    // Runs under the same event lock as the writes below. Resolve/dismiss and
    // hide serialize on this lock, so two edits cannot both pass the check.
    const recentUpdateUserIds = new Set<string>();
    if (type === 'EVENT_UPDATED') {
      const recent = await tx.notification.findMany({
        where: {
          type: 'EVENT_UPDATED',
          createdAt: { gte: new Date(Date.now() - UPDATE_NOTIFICATION_COOLDOWN_MS) },
          data: { contains: `"eventId":${JSON.stringify(event.id)}` },
        },
        select: { userId: true },
      });
      for (const row of recent) recentUpdateUserIds.add(row.userId);
    }
    for (const { user } of attendees) {
      if (user.deletedAt) continue;
      if (recentUpdateUserIds.has(user.id)) continue;
      const notification = await tx.notification.create({
        data: { userId: user.id, type, data },
        select: { id: true, type: true, data: true, createdAt: true },
      });
      deliveries.push({ user, notice: notification });
    }
  });

  const queuedDedupeKeys: string[] = [];

  for (const { user, notice } of deliveries) {
    // Emit after commit: an immediate client refetch must see the durable row.
    emitNotificationFrame(io, user.id, 'event_notification', notice);
    io?.to(user.id).emit('event_changed', { eventId: event.id, kind: type });

    // Lifecycle notices follow the general email preference. `eventReminders`
    // is only for the 24-hour reminder: opting out of reminders must not make
    // a cancellation disappear.
    if (!user.email || !user.emailNotifications) continue;

    const lang = isLanguage(user.locale) ? user.locale : 'fa';
    const when = formatWhen(event.startsAt, lang);
    const template =
      type === 'EVENT_CANCELLED'
        ? eventCancelledEmail(lang, event.title, when, reason ?? event.cancelledReason)
        : eventUpdatedEmail(
            lang,
            event.title,
            changes,
            when,
            formatLocation(eventEmailVenue(event, true), event.city, lang)
          );

    try {
      const dedupeKey = `${type.toLowerCase()}:${event.id}:${user.id}:${event.updatedAt.getTime()}`;
      await enqueueEmail({
        to: user.email,
        subject: template.subject,
        text: template.text,
        kind: type === 'EVENT_CANCELLED' ? 'event_cancelled' : 'event_updated',
        userId: user.id,
        locale: lang,
        dedupeKey,
      });
      queuedDedupeKeys.push(dedupeKey);
    } catch (mailError) {
      // The in-app notification is already durable; a mail-queue outage must
      // not suppress notices for the remaining attendees.
      console.error('[notifications] could not queue event email:', (mailError as Error).message);
    }
  }

  // Close the gap where hide scrubbed before these queue calls with ONE check
  // + ONE bulk delete instead of querying the event inside every loop iteration.
  if (queuedDedupeKeys.length > 0) {
    try {
      const hiddenAfter = await prisma.event.count({
        where: { id: event.id, hiddenAt: { not: null } },
      });
      if (hiddenAfter > 0) {
        await prisma.emailOutbox.deleteMany({
          where: {
            dedupeKey:
              queuedDedupeKeys.length === 1
                ? queuedDedupeKeys[0]
                : { in: queuedDedupeKeys },
            status: { in: ['PENDING', 'SENDING', 'FAILED'] },
          },
        });
      }
    } catch (mailError) {
      console.error('[notifications] could not verify hidden event state:', (mailError as Error).message);
    }
  }
}
