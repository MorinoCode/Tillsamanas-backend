import { config } from '../config';
import type { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';
import { sendMail } from './mailer';
import { eventReminderEmail, memberMailFooter } from './emailTemplates';
import { isLanguage } from './lang';
import { formatLocation } from '../utils/location';
import { formatWhen } from '../utils/stockholm';
import { eventEmailVenue } from './eventVisibility';
import { preferencesUrl, unsubscribeUrl } from './emailTokens';
import { captureBackgroundError } from './errorTracking';
import type { Language } from './lang';

/**
 * Durable email queue.
 *
 * Notifications and reminders must survive a restart and must not be sent
 * twice when two API replicas run the worker. Every row has a logical
 * dedupeKey with a unique index, and a worker claims a row with a conditional
 * UPDATE before touching the provider.
 */

const LEASE_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const IMMEDIATE_BATCH = 20;

/**
 * Immediate drains are serialized through this chain. Every enqueue appends
 * one drain instead of starting its own, so two near-simultaneous enqueues
 * cannot read and claim the same oldest row. The drain keeps taking full
 * batches until the queue is short; the timed worker remains the safety net.
 */
let outboxKick: Promise<void> = Promise.resolve();

type EmailOutboxClient = Pick<typeof prisma, 'emailOutbox'>;

export async function enqueueEmail(
  input: {
    to: string;
    subject: string;
    text: string;
    kind: string;
    dedupeKey: string;
    userId?: string;
    /** Language of the body, so the footer matches it. */
    locale?: string | null;
    nextAttemptAt?: Date;
  },
  options: {
    /**
     * Database client for the insert. Pass the transaction client to make the
     * row roll back with the rest of the work; the immediate drain is then
     * left to the caller via `kickEmailOutbox()` after the transaction commits.
     */
    client?: EmailOutboxClient;
  } = {}
): Promise<boolean> {
  // The unique dedupeKey is the idempotency guarantee. `skipDuplicates` makes
  // a scheduler retry a quiet no-op instead of a caught P2002 that Prisma logs
  // as an error on every normal re-check.
  const client = options.client ?? prisma;
  const inserted = await client.emailOutbox.createMany({
    data: [
      {
        to: input.to,
        subject: input.subject,
        text: input.text,
        kind: input.kind,
        userId: input.userId,
        locale: isLanguage(input.locale) ? input.locale : null,
        dedupeKey: input.dedupeKey,
        nextAttemptAt: input.nextAttemptAt ?? new Date(),
      },
    ],
    skipDuplicates: true,
  });
  if (inserted.count === 0) return false;

  // Make security and test mail visible immediately; the timed worker remains
  // the safety net for failures, leases and rows another replica claimed. A
  // transaction client is skipped because its row is invisible until commit.
  if (!options.client) kickEmailOutbox();
  return true;
}

/**
 * One immediate drain at a time. Keep taking full batches while rows are due so
 * a backlog cannot hold a new security mail behind more than one batch; a
 * short final batch means the queue is empty. The timed worker remains the
 * safety net for failures, leases and rows another replica has claimed.
 */
async function drainEmailOutbox(): Promise<void> {
  for (;;) {
    const batch = await processEmailOutbox(IMMEDIATE_BATCH);
    if (batch < IMMEDIATE_BATCH) return;
  }
}

/**
 * Starts one serialized immediate drain. Call it after a transaction that
 * queued mail through a transaction client commits, because rows are invisible
 * until then.
 */
export function kickEmailOutbox(): void {
  outboxKick = outboxKick
    .then(drainEmailOutbox)
    .catch((err) => {
      captureBackgroundError(err, 'email-outbox:kick');
      console.error('[mail] immediate outbox kick failed:', (err as Error).message);
    });
}

function backoffMs(attempts: number): number {
  return Math.min(60 * 60 * 1000, 2 ** attempts * 60 * 1000);
}

/**
 * The one list of kinds that are a subscription. It drives the visible footer,
 * the RFC 8058 headers and the opt-out cleanup, so a new kind cannot ship with
 * one of them and miss the others.
 */
export const MEMBER_MAIL_KINDS = [
  'event_reminder',
  'event_updated',
  'event_cancelled',
  'event_rsvp',
  'weekly_digest',
  'invite_received',
  'invite_accepted',
] as const;

function memberKind(kind: string): boolean {
  return (MEMBER_MAIL_KINDS as readonly string[]).includes(kind);
}

/**
 * Member-facing mail gets a visible preference link, a visible unsubscribe
 * link, and the RFC 8058 one-click headers. Security mail (verification,
 * password reset, account deletion) and team alerts get none of these: they
 * are transactional, not a subscription, and must always be delivered.
 *
 * One unsubscribe token is minted per send and used for both the header and
 * the visible link; minting two would just be two valid capabilities.
 */
function memberSend(row: {
  userId: string | null;
  kind: string;
  locale: string | null;
  text: string;
  to: string;
}): { text: string; headers?: Record<string, string> } {
  if (!row.userId || !memberKind(row.kind)) return { text: row.text };
  const lang = isLanguage(row.locale) ? row.locale : 'en';
  const unsubscribeHref = unsubscribeUrl(row.userId, row.to);
  return {
    text: `${row.text}\n\n${memberMailFooter(lang, preferencesUrl(row.userId, row.to), unsubscribeHref)}`,
    headers: {
      // RFC 8058: the https URI and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
      // must both be present. A mail client POSTs `List-Unsubscribe=One-Click`
      // to the URI and accepts any 2xx. The URI belongs in a header, never in
      // body copy, so a plain-text renderer cannot mangle it.
      'List-Unsubscribe': `<${unsubscribeHref}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

export async function alertOps(subject: string, text: string): Promise<void> {
  console.error(`[ops][ALERT] ${subject}\n${text}`);
  if (!config.opsAlertWebhookUrl) return;
  try {
    await fetch(config.opsAlertWebhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subject, text }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch (err) {
    console.error('[ops] alert webhook failed:', (err as Error).message);
  }
}

export async function processEmailOutbox(limit = 20): Promise<number> {
  // Reclaim a row whose worker died mid-send. The lease is longer than any
  // provider timeout, so a live worker is never stolen from.
  await prisma.emailOutbox.updateMany({
    where: { status: 'SENDING', nextAttemptAt: { lt: new Date() } },
    data: { status: 'PENDING', nextAttemptAt: new Date() },
  });

  const nextBatch = (kind: Prisma.StringFilter) =>
    prisma.emailOutbox.findMany({
      where: { status: 'PENDING', nextAttemptAt: { lte: new Date() }, kind },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
  // Thursday's weekly emails can be thousands of rows. They go only when nothing
  // else waits, so a password reset is never stuck behind them.
  const urgent = await nextBatch({ not: 'weekly_digest' });
  const due = urgent.length > 0 ? urgent : await nextBatch({ equals: 'weekly_digest' });

  let sent = 0;
  for (const row of due) {
    const claim = await prisma.emailOutbox.updateMany({
      where: { id: row.id, status: 'PENDING' },
      data: { status: 'SENDING', nextAttemptAt: new Date(Date.now() + LEASE_MS) },
    });
    if (claim.count === 0) continue;

    try {
      // A visibility change or an opt-out may delete the row after this worker
      // claimed it but before the provider call. Re-check the claim so a hidden
      // event's queued mail is not sent from a stale snapshot.
      const stillClaimed = await prisma.emailOutbox.count({
        where: { id: row.id, status: 'SENDING' },
      });
      if (stillClaimed === 0) continue;
      const mail = memberSend(row);
      await sendMail({
        to: row.to,
        subject: row.subject,
        text: mail.text,
        ...(mail.headers ? { headers: mail.headers } : {}),
      });
      const markedSent = await prisma.emailOutbox.updateMany({
        where: { id: row.id, status: 'SENDING' },
        data: { status: 'SENT', sentAt: new Date(), lastError: null },
      });
      if (markedSent.count > 0) sent += 1;
    } catch (err) {
      const attempts = row.attempts + 1;
      const failed = attempts >= MAX_ATTEMPTS;
      const markedFailed = await prisma.emailOutbox.updateMany({
        where: { id: row.id, status: 'SENDING' },
        data: {
          status: failed ? 'FAILED' : 'PENDING',
          attempts,
          nextAttemptAt: new Date(Date.now() + backoffMs(attempts)),
          lastError: (err as Error).message.slice(0, 1000),
        },
      });
      captureBackgroundError(err, 'email-outbox:send');
      console.error(`[mail] outbox ${row.id} failed (attempt ${attempts}):`, (err as Error).message);
      if (failed && markedFailed.count > 0) {
        await alertOps(
          `Email outbox permanently failed (${row.kind})`,
          `Outbox ${row.id} to ${row.to} failed after ${attempts} attempts: ${(err as Error).message}`
        );
      }
    }
  }
  return sent;
}

/**
 * Finds events starting in roughly 24 hours and enqueues one reminder per
 * attendee. The unique dedupeKey makes the scan safe to run every minute, on
 * every replica.
 */
export async function createDueEventReminders(now = new Date()): Promise<number> {
  const from = new Date(now.getTime() + 23 * 60 * 60 * 1000);
  const to = new Date(now.getTime() + 25 * 60 * 60 * 1000);

  const events = await prisma.event.findMany({
    where: {
      cancelledAt: null,
      hiddenAt: null,
      startsAt: { gte: from, lte: to },
    },
    select: {
      id: true,
      title: true,
      startsAt: true,
      hostId: true,
      venue: true,
      privateVenue: true,
      privateVenueHistory: true,
      city: true,
      attendees: {
        where: { status: 'APPROVED' },
        select: {
          user: {
            select: {
              id: true,
              email: true,
              locale: true,
              emailNotifications: true,
              eventReminders: true,
              deletedAt: true,
            },
          },
        },
      },
    },
  });

  // A block between the host and an attendee stops reminder mail too: the
  // reminder carries the host's exact (possibly private) venue.
  const hostIds = [...new Set(events.map((event) => event.hostId))];
  const blocks =
    hostIds.length === 0
      ? []
      : await prisma.block.findMany({
          where: {
            OR: [{ blockerId: { in: hostIds } }, { blockedId: { in: hostIds } }],
          },
          select: { blockerId: true, blockedId: true },
        });
  const blockedPairs = new Set(
    blocks.map((block) => `${block.blockerId}:${block.blockedId}`)
  );

  const rows: Array<{
    to: string;
    subject: string;
    text: string;
    kind: string;
    userId: string;
    locale: Language;
    dedupeKey: string;
    nextAttemptAt: Date;
  }> = [];
  const nextAttemptAt = new Date();
  for (const event of events) {
    for (const { user } of event.attendees) {
      if (user.deletedAt || !user.email || !user.emailNotifications || !user.eventReminders) {
        continue;
      }
      if (
        blockedPairs.has(`${event.hostId}:${user.id}`) ||
        blockedPairs.has(`${user.id}:${event.hostId}`)
      ) {
        continue;
      }
      const lang = isLanguage(user.locale) ? user.locale : 'fa';
      const when = formatWhen(event.startsAt, lang);
      const icsUrl = `${config.publicApiUrl}/events/${event.id}/calendar.ics`;
      const location = formatLocation(eventEmailVenue(event, true), event.city, lang);
      const template = eventReminderEmail(lang, event.title, when, location, icsUrl);
      rows.push({
        to: user.email,
        subject: template.subject,
        text: template.text,
        kind: 'event_reminder',
        userId: user.id,
        locale: lang,
        // The start instant is part of the key: a rescheduled event deserves a
        // new reminder, while re-running the scan for the same time does not.
        dedupeKey: `event-reminder:${event.id}:${user.id}:${event.startsAt.getTime()}`,
        nextAttemptAt,
      });
    }
  }

  let insertedAny = false;
  for (let offset = 0; offset < rows.length; offset += 500) {
    const inserted = await prisma.emailOutbox.createMany({
      data: rows.slice(offset, offset + 500),
      skipDuplicates: true,
    });
    if (inserted.count > 0) insertedAny = true;
  }
  if (insertedAny) kickEmailOutbox();
  return rows.length;
}

let timer: NodeJS.Timeout | null = null;

/**
 * A reminder for the old instant or a cancelled event is worse than no mail.
 * Called before lifecycle notifications so the worker cannot send a stale
 * "tomorrow" after the host corrected or cancelled the gathering.
 */
export async function clearPendingEventReminders(eventId: string): Promise<number> {
  const result = await prisma.emailOutbox.deleteMany({
    where: {
      status: { in: ['PENDING', 'SENDING'] },
      OR: [
        { kind: 'event_reminder', dedupeKey: { startsWith: `event-reminder:${eventId}:` } },
        // A queued weekly email may still advertise the old event.
        { kind: 'weekly_digest', text: { contains: eventId } },
      ],
    },
  });
  return result.count;
}

/**
 * Removes queued mail for a member who just opted out. `remindersOnly` is for
 * turning off event reminders alone; turning off email notifications clears
 * every member-facing kind. Rows already SENT (or being sent) are untouched.
 */
export async function clearPendingMemberMail(
  email: string,
  remindersOnly: boolean
): Promise<number> {
  const result = await prisma.emailOutbox.deleteMany({
    where: {
      to: { equals: email, mode: 'insensitive' },
      status: { in: ['PENDING', 'SENDING'] },
      ...(remindersOnly
        ? { kind: 'event_reminder' }
        : { kind: { in: [...MEMBER_MAIL_KINDS] } }),
    },
  });
  return result.count;
}

/** Removes a queued weekly email for a member who just turned it off. */
export async function clearPendingDigest(userId: string): Promise<void> {
  await prisma.emailOutbox.deleteMany({
    where: { userId, kind: 'weekly_digest', status: { in: ['PENDING', 'SENDING'] } },
  });
}

/**
 * Removes unsent event mail (reminder, update, cancellation, RSVP answer) for a blocked
 * member. Matches the owner id as well as the address, case-insensitively, so
 * legacy mixed-case rows and rows without an address are covered too.
 */
export async function clearPendingEventMail(
  userId: string,
  email: string | null,
  client: EmailOutboxClient = prisma
): Promise<number> {
  const result = await client.emailOutbox.deleteMany({
    where: {
      status: { in: ['PENDING', 'SENDING'] },
      kind: {
        in: ['event_reminder', 'event_updated', 'event_cancelled', 'event_rsvp', 'weekly_digest'],
      },
      OR: [
        { userId },
        ...(email
          ? [{ to: { equals: email, mode: 'insensitive' as const } }]
          : []),
      ],
    },
  });
  return result.count;
}

export function startEmailWorker(scheduled: () => Promise<unknown> = async () => 0): () => void {
  if (!config.emailWorker) {
    console.info('[mail] worker disabled (EMAIL_WORKER=off)');
    return () => {};
  }

  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      await processEmailOutbox();
      await createDueEventReminders();
      await scheduled();
    } catch (err) {
      // The worker must never take the API down; the next tick retries.
      console.error('[mail] worker tick failed:', (err as Error).message);
    }
  };

  void tick();
  timer = setInterval(tick, 30_000);
  // Never keep a test process alive just because the mail worker exists.
  timer.unref();

  return () => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  };
}
