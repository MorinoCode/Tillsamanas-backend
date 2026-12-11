import { prisma } from '../db/prisma';
import { cancelEventAndNotify } from './eventLifecycle';

/**
 * Before the profile is anonymised, every upcoming event the member hosts is
 * cancelled and its attendees are told. The event rows stay as history; this is
 * the difference between "I left" and "the gathering vanished from everyone
 * else's calendar with no explanation".
 */
export async function cancelUpcomingEventsForHost(hostId: string): Promise<number> {
  const events = await prisma.event.findMany({
    where: {
      hostId,
      cancelledAt: null,
      startsAt: { gt: new Date() },
    },
    select: { id: true },
  });

  let cancelled = 0;
  for (const event of events) {
    // The shared path clears reminders as well as notifying attendees. Host
    // deletion used to cancel the row only, which could still send a queued
    // "tomorrow" reminder for an event that no longer exists.
    const result = await cancelEventAndNotify(event.id);
    if (!result) {
      // The event vanished between the scan and the claim; there is nothing
      // left to cancel, so the account deletion can continue.
      console.error(`[account] hosted event ${event.id} disappeared before cancellation`);
      continue;
    }
    if ('hidden' in result) {
      // A moderated event is already non-public; account deletion must not
      // resurrect it just to cancel it.
      continue;
    }
    if (result.notificationWarning) {
      console.error(`[account] cancellation notice incomplete for event ${event.id}`);
    }
    cancelled += 1;
  }
  return cancelled;
}
