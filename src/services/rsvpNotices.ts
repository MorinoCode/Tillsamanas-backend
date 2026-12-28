import { config } from '../config';
import { prisma } from '../db/prisma';
import { enqueueEmail, kickEmailOutbox } from './emailOutbox';
import { rsvpEmail, type RsvpMailKind } from './emailTemplates';
import { captureBackgroundError } from './errorTracking';
import { isLanguage, webPath } from './lang';
import { sendPushToUser } from './pushNotifications';
import { formatWhen } from '../utils/stockholm';

const MAIL_KIND: Record<string, RsvpMailKind | undefined> = {
  EVENT_RSVP_REQUESTED: 'requested',
  EVENT_RSVP_APPROVED: 'approved',
  EVENT_RSVP_REJECTED: 'rejected',
  EVENT_WAITLIST_PROMOTED: 'promoted',
};

/**
 * Takes one committed RSVP notification outside the site: an email (when the
 * member allows them) and a push to their browsers. The in-app row is already
 * durable, so a failure here is reported and never reaches the request.
 */
export async function deliverRsvpNotice(
  userId: string,
  notice: { id: string; type: string; data: string }
): Promise<void> {
  try {
    const kind = MAIL_KIND[notice.type];
    if (!kind) return;
    const data = JSON.parse(notice.data) as {
      eventId: string;
      eventTitle: string;
      requesterId?: string;
      requesterName?: string;
      reason?: string | null;
    };

    // Hiding an event takes the same lock and then removes its queued mail, so
    // either the hide is visible here or it removes the row queued below.
    const push = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${data.eventId})::bigint)::text AS locked`;
      const [event, user] = await Promise.all([
        tx.event.findUnique({
          where: { id: data.eventId },
          select: { startsAt: true, hiddenAt: true, cancelledAt: true },
        }),
        tx.user.findUnique({
          where: { id: userId },
          select: { email: true, locale: true, emailNotifications: true, deletedAt: true },
        }),
      ]);
      if (!event || event.hiddenAt || event.cancelledAt || !user || user.deletedAt) return null;

      const lang = isLanguage(user.locale) ? user.locale : 'fa';
      const path = `${webPath(lang, '/my-events')}?event=${encodeURIComponent(data.eventId)}`;
      const mail = rsvpEmail(lang, kind, {
        title: data.eventTitle,
        name: data.requesterName,
        when: formatWhen(event.startsAt, lang),
        reason: data.reason,
        url: `${config.publicWebUrl}${path}`,
      });
      if (user.email && user.emailNotifications) {
        await enqueueEmail(
          {
            to: user.email,
            subject: mail.subject,
            text: mail.text,
            kind: 'event_rsvp',
            userId,
            locale: lang,
            // Hide matches the event prefix; erasure matches the requester.
            dedupeKey: `event-rsvp:${data.eventId}:${data.requesterId ?? userId}:${notice.id}`,
          },
          { client: tx }
        );
      }
      return { title: 'Tillsamanas', body: mail.subject, url: path };
    });
    if (!push) return;
    kickEmailOutbox();
    // Not awaited: a slow push service must not hold the member's request.
    void sendPushToUser(userId, push);
  } catch (err) {
    captureBackgroundError(err, 'rsvp-notice');
    console.error('[notifications] could not deliver RSVP notice:', (err as Error).message);
  }
}
