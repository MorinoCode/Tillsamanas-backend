import { Prisma } from '@prisma/client';
import { config } from '../config';
import { prisma } from '../db/prisma';

/**
 * Bounded data retention for operational rows.
 *
 * Safety evidence is deliberately outside this module: `Report` and
 * `ModerationAction` are kept until the safety owner approves a policy,
 * `EmailSuppression` is state rather than an event; `EmailComplaint` and
 * `EmailBounce` stay owned by `pruneOldComplaints()`/`pruneOldBounces()` in
 * opsMonitor so each rate keeps one source of truth. `ModeratorAuthEvent` keeps
 * its own explicit-expiry prune.
 *
 * Every predicate uses `lt cutoff`: a row exactly at the cutoff is kept, which
 * makes the boundary deterministic. Cutoffs use the API process clock, so every
 * replica must run NTP; the lock serializes runs but does not correct skew. The
 * whole run is one transaction guarded by `pg_try_advisory_xact_lock`, which is released
 * automatically on commit or rollback; a second replica skips rather than
 * deleting the same rows twice.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_INTERVAL_MS = DAY_MS;
const RETENTION_TRANSACTION_TIMEOUT_MS = 120_000;
/**
 * A deleted event message keeps its text this long, so a report made just
 * after the delete can still be reviewed. Then only the empty placeholder stays.
 */
const DELETED_MESSAGE_TEXT_DAYS = 30;

/**
 * Stable lock name. It is intentionally not derived from the configured
 * windows: changing a window (or rolling out a new version) must not let a
 * second replica run concurrently with an old one.
 */
export const RETENTION_LOCK_KEY = 'tillsamanas:retention:v1';

export type RetentionClass =
  | 'sessions'
  | 'authTokens'
  | 'readNotifications'
  | 'unreadNotifications'
  | 'sentEmail'
  | 'failedEmail'
  | 'deletedEventMessages';

export interface RetentionWindows {
  sessionDays: number;
  authTokenDays: number;
  readNotificationDays: number;
  unreadNotificationDays: number;
  sentEmailDays: number;
  failedEmailDays: number;
}

export interface RetentionReport {
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  /** `interval` means the daily timer already ran; `locked` another replica owns the run. */
  skipped: 'interval' | 'locked' | null;
  counts: Record<RetentionClass, number>;
  total: number;
}

export interface RunRetentionOptions {
  force?: boolean;
  dryRun?: boolean;
  now?: number;
  /** Test/CLI override; values are validated, never clamped. */
  windows?: Partial<RetentionWindows>;
  quiet?: boolean;
}

function zeroCounts(): Record<RetentionClass, number> {
  return {
    sessions: 0,
    authTokens: 0,
    readNotifications: 0,
    unreadNotifications: 0,
    sentEmail: 0,
    failedEmail: 0,
    deletedEventMessages: 0,
  };
}

export function retentionWindows(): RetentionWindows {
  return { ...config.retention.windows };
}

/**
 * Programmatic overrides are validated exactly like environment values. A
 * caller passing 0 must fail before opening a transaction, not turn the cutoff
 * into "now" and delete every row.
 */
function resolveWindows(overrides?: Partial<RetentionWindows>): RetentionWindows {
  const windows = { ...retentionWindows(), ...overrides };
  for (const [name, days] of Object.entries(windows)) {
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      throw new Error(`Retention window ${name} must be a whole number from 1 to 3650 days.`);
    }
  }
  if (windows.unreadNotificationDays < windows.readNotificationDays) {
    throw new Error(
      'The unread notification window cannot be shorter than the read notification window.'
    );
  }
  return windows;
}

function cutoffs(now: number, windows: RetentionWindows) {
  const at = (days: number) => new Date(now - days * DAY_MS);
  return {
    session: at(windows.sessionDays),
    authToken: at(windows.authTokenDays),
    readNotification: at(windows.readNotificationDays),
    unreadNotification: at(windows.unreadNotificationDays),
    sentEmail: at(windows.sentEmailDays),
    failedEmail: at(windows.failedEmailDays),
  };
}

function summarize(counts: Record<RetentionClass, number>): string {
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${name}=${count}`)
    .join(' ');
}

let lastRunAt = 0;

/**
 * Runs once per day per process unless `force` is set. The advisory lock is
 * the cross-replica guarantee; the interval only avoids six pointless
 * transactions a day per replica.
 */
export async function runRetention(options: RunRetentionOptions = {}): Promise<RetentionReport> {
  const now = options.now ?? Date.now();
  const dryRun = options.dryRun ?? config.retention.dryRun;
  const windows = resolveWindows(options.windows);
  const startedAt = new Date(now).toISOString();

  const skippedReport = (skipped: 'interval' | 'locked'): RetentionReport => ({
    startedAt,
    finishedAt: new Date().toISOString(),
    dryRun,
    skipped,
    counts: zeroCounts(),
    total: 0,
  });

  if (!options.force && now - lastRunAt < RETENTION_INTERVAL_MS) {
    return skippedReport('interval');
  }

  const cut = cutoffs(now, windows);
  const sessionWhere: Prisma.SessionWhereInput = {
    OR: [
      { revokedAt: { lt: cut.session } },
      // A session that was never revoked but expired before the window can
      // never be used again. A recently revoked row is kept even if its expiry
      // is older, so recent security evidence is not discarded.
      { revokedAt: null, expiresAt: { lt: cut.session } },
    ],
  };
  const authTokenWhere: Prisma.AuthTokenWhereInput = {
    OR: [
      { usedAt: { lt: cut.authToken } },
      { usedAt: null, expiresAt: { lt: cut.authToken } },
    ],
  };
  const readNotificationWhere: Prisma.NotificationWhereInput = {
    readAt: { not: null, lt: cut.readNotification },
  };
  const unreadNotificationWhere: Prisma.NotificationWhereInput = {
    readAt: null,
    createdAt: { lt: cut.unreadNotification },
  };
  const sentEmailWhere: Prisma.EmailOutboxWhereInput = {
    status: 'SENT',
    OR: [
      { sentAt: { lt: cut.sentEmail } },
      // A SENT row without sentAt is a legacy/bug row. Without the fallback it
      // would be immortal; the row still has to be past the window by createdAt.
      { sentAt: null, createdAt: { lt: cut.sentEmail } },
    ],
  };
  const failedEmailWhere: Prisma.EmailOutboxWhereInput = {
    status: 'FAILED',
    // FAILED is terminal only after MAX_ATTEMPTS and posts an ops alert; 180
    // days is the outer bound documented in DATA_RETENTION.md, not a per-row
    // hold. A specific investigation must set RETENTION_DRY_RUN=1 or export the
    // row before the window closes.
    createdAt: { lt: cut.failedEmail },
  };

  const deletedMessageWhere: Prisma.EventChatMessageWhereInput = {
    deletedAt: { lt: new Date(now - DELETED_MESSAGE_TEXT_DAYS * DAY_MS) },
    text: { not: '' },
  };

  const result = await prisma.$transaction(
    async (tx) => {
      const lock = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext(${RETENTION_LOCK_KEY})::bigint) AS locked
      `;
      if (!lock[0]?.locked) {
        return { skipped: 'locked' as const, counts: zeroCounts() };
      }

      const counts = zeroCounts();
      if (dryRun) {
        counts.sessions = await tx.session.count({ where: sessionWhere });
        counts.authTokens = await tx.authToken.count({ where: authTokenWhere });
        counts.readNotifications = await tx.notification.count({ where: readNotificationWhere });
        counts.unreadNotifications = await tx.notification.count({ where: unreadNotificationWhere });
        counts.sentEmail = await tx.emailOutbox.count({ where: sentEmailWhere });
        counts.failedEmail = await tx.emailOutbox.count({ where: failedEmailWhere });
        counts.deletedEventMessages = await tx.eventChatMessage.count({ where: deletedMessageWhere });
      } else {
        counts.sessions = (await tx.session.deleteMany({ where: sessionWhere })).count;
        counts.authTokens = (await tx.authToken.deleteMany({ where: authTokenWhere })).count;
        counts.readNotifications = (await tx.notification.deleteMany({ where: readNotificationWhere }))
          .count;
        counts.unreadNotifications = (
          await tx.notification.deleteMany({ where: unreadNotificationWhere })
        ).count;
        counts.sentEmail = (await tx.emailOutbox.deleteMany({ where: sentEmailWhere })).count;
        counts.failedEmail = (await tx.emailOutbox.deleteMany({ where: failedEmailWhere })).count;
        counts.deletedEventMessages = (
          await tx.eventChatMessage.updateMany({ where: deletedMessageWhere, data: { text: '' } })
        ).count;
      }
      return { skipped: null, counts };
    },
    { timeout: RETENTION_TRANSACTION_TIMEOUT_MS, maxWait: 10_000 }
  );

  // Mark the daily interval only when this process actually acquired the lock
  // and completed. A lock-skipped replica must retry on the next tick: the
  // holder could die before commit, and the surviving replica must not wait a
  // full day for work that never happened.
  if (result.skipped === null) {
    lastRunAt = now;
  }
  const total = Object.values(result.counts).reduce((sum, count) => sum + count, 0);

  if (!options.quiet) {
    if (result.skipped === 'locked') {
      console.info('[retention] skipped: another replica holds the advisory lock');
    } else if (dryRun) {
      console.info(`[retention] dry-run total=${total}${total > 0 ? ` ${summarize(result.counts)}` : ''}`);
    } else if (total > 0) {
      console.info(`[retention] pruned total=${total} ${summarize(result.counts)}`);
    }
  }

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    dryRun,
    skipped: result.skipped,
    counts: result.counts,
    total,
  };
}
