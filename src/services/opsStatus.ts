import { prisma } from '../db/prisma';
import { withTimeout } from '../utils/timeout';
import {
  overduePendingReportWhere,
  unreadPendingReportWhere,
  urgentPendingReportWhere,
} from './reportSla';

/** The window mailbox providers use when they judge a sending domain. */
export const EMAIL_RATE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Kept as an alias for callers that specifically mean the complaint window. */
export const COMPLAINT_WINDOW_MS = EMAIL_RATE_WINDOW_MS;

/** A scrape or monitor tick must finish even when PostgreSQL is half-open. */
export const SNAPSHOT_TIMEOUT_MS = 2_000;
/** After this age an unresolved snapshot is abandoned and one fresh try runs. */
export const SNAPSHOT_STALE_MS = 30_000;

export function complaintRate(sent: number, complaints: number): number {
  return sent > 0 ? complaints / sent : 0;
}

export function bounceRate(sent: number, bounces: number): number {
  return sent > 0 ? bounces / sent : 0;
}

/**
 * One read of every database-backed operational signal. The scheduler and the
 * metrics endpoint share this function; keeping it out of `opsMonitor` means a
 * scrape does not import the scheduler, retention or alert code.
 */
export async function opsSnapshot() {
  const since = new Date(Date.now() - EMAIL_RATE_WINDOW_MS);
  const [
    pendingReports,
    overdueReports,
    urgentReports,
    oldestPendingReport,
    failedOutbox,
    oldestOutbox,
    sent24h,
    complaints24h,
    bounces24h,
    latestCanary,
    latestSentCanary,
  ] = await Promise.all([
    prisma.report.count({ where: { status: 'PENDING' } }),
    prisma.report.count({ where: overduePendingReportWhere() }),
    prisma.report.count({ where: urgentPendingReportWhere() }),
    prisma.report.findFirst({
      where: unreadPendingReportWhere(),
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    }),
    prisma.emailOutbox.count({ where: { status: 'FAILED' } }),
    prisma.emailOutbox.findFirst({
      where: { status: 'FAILED' },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    }),
    prisma.emailOutbox.count({ where: { status: 'SENT', sentAt: { gte: since } } }),
    prisma.emailComplaint.count({ where: { createdAt: { gte: since } } }),
    prisma.emailBounce.count({ where: { createdAt: { gte: since } } }),
    prisma.emailOutbox.findFirst({
      where: { kind: 'canary' },
      orderBy: { createdAt: 'desc' },
      select: { status: true, createdAt: true, sentAt: true },
    }),
    prisma.emailOutbox.findFirst({
      where: { kind: 'canary', status: 'SENT' },
      orderBy: { sentAt: 'desc' },
      select: { sentAt: true },
    }),
  ]);
  return {
    pendingReports,
    overdueReports,
    urgentReports,
    oldestPendingReportAt: oldestPendingReport?.createdAt ?? null,
    failedOutbox,
    oldestFailedOutboxAt: oldestOutbox?.createdAt ?? null,
    sent24h,
    complaints24h,
    complaintRate: complaintRate(sent24h, complaints24h),
    bounces24h,
    bounceRate: bounceRate(sent24h, bounces24h),
    canaryLatestStatus: latestCanary?.status ?? null,
    canaryLatestAt: latestCanary?.createdAt ?? null,
    canaryLatestSentAt: latestSentCanary?.sentAt ?? null,
  };
}

export type OpsSnapshot = Awaited<ReturnType<typeof opsSnapshot>>;

let request: Promise<OpsSnapshot | null> | null = null;
let requestStartedAt = 0;

/**
 * Bounded, single-flight snapshot shared by the scrape endpoint and the
 * scheduler. Without the cache a slow table queues eight queries per scrape;
 * without the deadline a half-open connection hangs the monitor and the
 * `db_up 0` state can never recover. A late query is not cancelled, but after
 * `SNAPSHOT_STALE_MS` exactly one fresh attempt is allowed.
 */
export async function readOpsSnapshot(): Promise<OpsSnapshot | null> {
  if (request && Date.now() - requestStartedAt < SNAPSHOT_STALE_MS) {
    return request;
  }
  const work = opsSnapshot().then(
    (value) => value,
    () => null
  );
  const bounded = withTimeout(work, SNAPSHOT_TIMEOUT_MS, null);
  request = bounded;
  requestStartedAt = Date.now();
  void work.then(() => {
    if (request === bounded) request = null;
  });
  return bounded;
}
