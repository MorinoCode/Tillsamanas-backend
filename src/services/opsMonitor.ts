import { prisma } from '../db/prisma';
import { alertOps } from './emailOutbox';
import {
  histogramDelta,
  histogramQuantile,
  httpCounters,
  httpHistogramTotals,
  type HistogramTotals,
} from '../middlewares/metrics';
import { getRedisClient } from '../db/redis';
import { config } from '../config';
import { pruneModeratorAuthEvents } from './moderatorAudit';
import { pruneModeratorSessions } from './moderatorSessions';
import { pruneModeratorMfaChallenges } from './moderatorMfaChallenges';
import { runRetention } from './retention';
import { captureBackgroundError } from './errorTracking';
import { INSTANCE_ID } from '../utils/instance';
import {
  COMPLAINT_WINDOW_MS,
  bounceRate,
  complaintRate,
  opsSnapshot,
  readOpsSnapshot,
} from './opsStatus';
import { maybeAlertCanary, type CanaryReason } from './emailCanary';
import {
  AUTH_REFRESH_FAILURE_RATE,
  authCounters,
  shouldAlertAuthRefreshFailure,
} from './authMetrics';
import { pruneKnownDevices } from './devices';
import { pruneEmailChangeRequests } from './emailChange';
import { pruneSecurityEvents } from './securityAudit';
import {
  ALERT_COOLDOWN_MS,
  LATENCY_ALERT_SECONDS,
  SERVER_ERROR_RATE,
  planAlerts,
  shouldAlertLatency,
  shouldAlertServerErrorRate,
} from './httpAlertPolicy';

// Keep the historical import surface for callers/tests that read the snapshot
// or complaint helpers from this module.
export { COMPLAINT_WINDOW_MS, complaintRate, opsSnapshot } from './opsStatus';

let lastComplaintCount = 0;
// Edge-trigger for the complaint-rate alert: the rate stays breached for the
// whole 24h window, so alerting on level would page every 15 minutes all day.
let lastComplaintAlertAt = 0;
let lastBounceCount = 0;
let lastBounceAlertAt = 0;
let lastCanaryReason: CanaryReason = 'healthy';
let lastCanaryAlertAt = 0;
let lastServerErrors = 0;
let lastSocketAuthFailures = 0;
let lastSocketDisconnects = 0;
let lastRequests = 0;
let lastHistogram: HistogramTotals | null = null;
// API reliability and safety/email are separate pages with separate cooldowns:
// a 5xx page must never suppress an urgent-report page 5 minutes later.
let lastApiAlertAt = 0;
let lastSafetyAlertAt = 0;
let lastOpsFailureAt = 0;
const SOCKET_DISCONNECT_SPIKE = 50;

/**
 * A rate is only meaningful with volume: one complaint among five sends is
 * 20%, but it is not evidence of a broken domain. 100 sends is a low bar that
 * still keeps a fresh deployment from paging on its first complaint.
 */
export const COMPLAINT_MIN_VOLUME = 100;
/** The rate only reads 24h; keep a month for incident review, not forever. */
export const COMPLAINT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const COMPLAINT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
let lastComplaintPruneAt = 0;

/** Bounce rate is judged over the same trailing day as complaints. */
export const BOUNCE_MIN_VOLUME = 100;
export const BOUNCE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const BOUNCE_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
let lastBouncePruneAt = 0;

/**
 * Pure so the threshold is testable without a database or a provider. Any
 * complaint is also alerted by the webhook; this is the separate rate signal
 * (0.1% by default) that catches a slow, systematic problem.
 */
export function complaintRateBreached(
  sent: number,
  complaints: number,
  threshold: number = config.emailComplaintRateAlert
): boolean {
  return sent >= COMPLAINT_MIN_VOLUME && complaints > 0 && complaintRate(sent, complaints) >= threshold;
}

/** At most one complaint-rate page per six hours while the breach continues. */
export const COMPLAINT_REALERT_MS = 6 * 60 * 60 * 1000;

/**
 * Edge-triggered on a rising complaint count, with a long re-alert interval.
 * Without the interval, every new complaint during one incident pages again;
 * without the edge, the level pages every 15 minutes for 24 hours.
 */
export function shouldAlertComplaintRate(input: {
  sent: number;
  complaints: number;
  lastAlertedCount: number;
  lastAlertAt: number;
  now?: number;
}): boolean {
  if (!complaintRateBreached(input.sent, input.complaints)) return false;
  if (input.complaints <= input.lastAlertedCount) return false;
  const now = input.now ?? Date.now();
  return input.lastAlertAt === 0 || now - input.lastAlertAt >= COMPLAINT_REALERT_MS;
}

/**
 * Bounce rate has the same volume floor as complaints: one bounce among five
 * sends is not evidence of a broken domain. Threshold is 2% by default and
 * only bounces recorded in the trailing 24h window count.
 */
export function bounceRateBreached(
  sent: number,
  bounces: number,
  threshold: number = config.emailBounceRateAlert
): boolean {
  return sent >= BOUNCE_MIN_VOLUME && bounces > 0 && bounceRate(sent, bounces) >= threshold;
}

export const BOUNCE_REALERT_MS = 6 * 60 * 60 * 1000;

export function shouldAlertBounceRate(input: {
  sent: number;
  bounces: number;
  lastAlertedCount: number;
  lastAlertAt: number;
  now?: number;
}): boolean {
  if (!bounceRateBreached(input.sent, input.bounces)) return false;
  if (input.bounces <= input.lastAlertedCount) return false;
  const now = input.now ?? Date.now();
  return input.lastAlertAt === 0 || now - input.lastAlertAt >= BOUNCE_REALERT_MS;
}

/**
 * Complaint events are append-only for the rate, not an archive. Prune once a
 * day; `force` exists so the retention rule can be tested without waiting.
 */
export async function pruneOldComplaints(now = Date.now(), force = false): Promise<number> {
  if (!force && now - lastComplaintPruneAt < COMPLAINT_PRUNE_INTERVAL_MS) return 0;
  lastComplaintPruneAt = now;
  const result = await prisma.emailComplaint.deleteMany({
    where: { createdAt: { lt: new Date(now - COMPLAINT_RETENTION_MS) } },
  });
  return result.count;
}

/** Bounce events follow the same 30-day event-log retention as complaints. */
export async function pruneOldBounces(now = Date.now(), force = false): Promise<number> {
  if (!force && now - lastBouncePruneAt < BOUNCE_PRUNE_INTERVAL_MS) return 0;
  lastBouncePruneAt = now;
  const result = await prisma.emailBounce.deleteMany({
    where: { createdAt: { lt: new Date(now - BOUNCE_RETENTION_MS) } },
  });
  return result.count;
}

/** The +Inf bucket means "slower than 10s", not a number to print. */
export function formatLatency(seconds: number | null): string {
  if (seconds === null) return 'n/a';
  if (!Number.isFinite(seconds)) return '>10s';
  return `${Math.round(seconds * 1000)}ms`;
}

export function startOpsMonitor(): () => void {
  let stopped = false;
  let running = false;
  let maintenanceRunning = false;
  // Interval latency is the difference between two cumulative snapshots; the
  // baseline is taken at boot so the first tick is not inflated by it.
  lastRequests = httpCounters().requests;
  lastHistogram = httpHistogramTotals();
  const authBaseline = authCounters();
  let lastAuthRejected = authBaseline.refreshRejected;
  let lastAuthSucceeded = authBaseline.refreshRotated + authBaseline.refreshReplayed;

  /**
   * Maintenance runs after the alert evaluation and is fire-and-forget with
   * its own guard: a slow delete or retention transaction must not delay the
   * 5xx/safety pages, and the five-minute interval must not stack another
   * prune on top of a stuck one.
   */
  const runMaintenance = () => {
    if (stopped || maintenanceRunning) return;
    maintenanceRunning = true;
    void (async () => {
      const jobs: Array<[string, () => Promise<unknown>]> = [
        ['complaints', () => pruneOldComplaints()],
        ['bounces', () => pruneOldBounces()],
        ['moderator-auth', () => pruneModeratorAuthEvents()],
        ['moderator-sessions', () => pruneModeratorSessions()],
        ['moderator-mfa', () => pruneModeratorMfaChallenges()],
        ['known-devices', () => pruneKnownDevices()],
        ['email-change-requests', () => pruneEmailChangeRequests()],
        ['security-events', () => pruneSecurityEvents()],
        ['retention', () => runRetention()],
      ];
      for (const [name, run] of jobs) {
        if (stopped) break;
        try {
          await run();
        } catch (err) {
          captureBackgroundError(err, name);
          console.error(`[ops] ${name} maintenance failed:`, (err as Error).message);
        }
      }
    })()
      .catch((err) => captureBackgroundError(err, 'ops-maintenance'))
      .finally(() => {
        maintenanceRunning = false;
      });
  };

  const tick = async () => {
    // A tick waits for a bounded snapshot (2s). If it still cannot finish, a
    // second interval must not start a parallel copy on top of it.
    if (stopped || running) return;
    running = true;
    try {
      const counters = httpCounters();
      const auth = authCounters();
      const intervalAuthRejected = Math.max(0, auth.refreshRejected - lastAuthRejected);
      const intervalAuthSucceeded = Math.max(
        0,
        auth.refreshRotated + auth.refreshReplayed - lastAuthSucceeded
      );
      lastAuthRejected = auth.refreshRejected;
      lastAuthSucceeded = auth.refreshRotated + auth.refreshReplayed;
      const intervalRequests = Math.max(0, counters.requests - lastRequests);
      lastRequests = counters.requests;
      const newServerErrors = counters.serverErrors - lastServerErrors;
      lastServerErrors = counters.serverErrors;
      const currentHistogram = httpHistogramTotals();
      const intervalHistogram = lastHistogram
        ? histogramDelta(lastHistogram, currentHistogram)
        : currentHistogram;
      lastHistogram = currentHistogram;
      const intervalP95 =
        intervalHistogram.count > 0 ? histogramQuantile(intervalHistogram, 0.95) : null;
      const tickNow = Date.now();
      const newSocketAuthFailures = counters.socketAuthFailures - lastSocketAuthFailures;
      lastSocketAuthFailures = counters.socketAuthFailures;
      const newSocketDisconnects = counters.socketDisconnects - lastSocketDisconnects;
      lastSocketDisconnects = counters.socketDisconnects;
      const snapshot = await readOpsSnapshot();
      const apiIssues: string[] = [];
      const safetyIssues: string[] = [];
      if (!snapshot) {
        // A database outage must still page the API on 5xx/latency; only the
        // DB-derived safety checks are unavailable for this tick.
        apiIssues.push(
          'Operations snapshot unavailable (timed out or failed); database-derived safety checks skipped'
        );
      }
      if (
        shouldAlertServerErrorRate({
          requests: intervalRequests,
          errors: newServerErrors,
          lastAlertAt: lastApiAlertAt,
          now: tickNow,
        })
      ) {
        const intervalRate =
          intervalRequests > 0 ? newServerErrors / intervalRequests : 1;
        apiIssues.push(
          `HTTP 5xx rate ${(intervalRate * 100).toFixed(1)}% ` +
            `(${newServerErrors}/${intervalRequests} in interval, ` +
            `threshold ${(SERVER_ERROR_RATE * 100).toFixed(0)}%)`
        );
      }
      if (
        shouldAlertLatency({
          requests: intervalHistogram.count,
          p95Seconds: intervalP95,
          lastAlertAt: lastApiAlertAt,
          now: tickNow,
        })
      ) {
        apiIssues.push(
          `HTTP p95 latency ${formatLatency(intervalP95)} ` +
            `(${intervalHistogram.count} requests in interval, ` +
            `threshold ${LATENCY_ALERT_SECONDS * 1000}ms)`
        );
      }
      if (newSocketAuthFailures > 0) {
        apiIssues.push(`Rejected socket credentials: ${newSocketAuthFailures}`);
      }
      if (newSocketDisconnects >= SOCKET_DISCONNECT_SPIKE) {
        apiIssues.push(`Socket disconnect spike: ${newSocketDisconnects} in one interval`);
      }
      if (
        shouldAlertAuthRefreshFailure({
          succeeded: intervalAuthSucceeded,
          rejected: intervalAuthRejected,
          lastAlertAt: lastApiAlertAt,
          now: tickNow,
        })
      ) {
        const attempts = intervalAuthSucceeded + intervalAuthRejected;
        apiIssues.push(
          `Refresh failures ${((intervalAuthRejected / attempts) * 100).toFixed(1)}% ` +
            `(${intervalAuthRejected}/${attempts} in interval, ` +
            `threshold ${AUTH_REFRESH_FAILURE_RATE * 100}%)`
        );
      }
      let complaintBreach = false;
      let bounceBreach = false;
      if (snapshot) {
        if (snapshot.overdueReports > 0) {
          safetyIssues.push(`Overdue pending reports: ${snapshot.overdueReports}`);
        }
        if (snapshot.urgentReports > 0) {
          safetyIssues.push(
            `SAFETY_RISK reports past the urgent window: ${snapshot.urgentReports}`
          );
        }
        if (snapshot.failedOutbox > 0) {
          safetyIssues.push(`FAILED outbox rows: ${snapshot.failedOutbox}`);
        }

        // The window rolls, so a falling count is not a new incident.
        if (snapshot.complaints24h < lastComplaintCount) {
          lastComplaintCount = snapshot.complaints24h;
        }
        if (snapshot.complaints24h === 0) lastComplaintAlertAt = 0;
        complaintBreach = shouldAlertComplaintRate({
          sent: snapshot.sent24h,
          complaints: snapshot.complaints24h,
          lastAlertedCount: lastComplaintCount,
          lastAlertAt: lastComplaintAlertAt,
        });

        if (snapshot.bounces24h < lastBounceCount) {
          lastBounceCount = snapshot.bounces24h;
        }
        if (snapshot.bounces24h === 0) lastBounceAlertAt = 0;
        bounceBreach = shouldAlertBounceRate({
          sent: snapshot.sent24h,
          bounces: snapshot.bounces24h,
          lastAlertedCount: lastBounceCount,
          lastAlertAt: lastBounceAlertAt,
        });
      }
      const redis = getRedisClient();
      if (redis) {
        try {
          await redis.ping();
        } catch {
          apiIssues.push('Redis is configured but not responding');
        }
      }
      if (snapshot && complaintBreach) {
        const newComplaints = snapshot.complaints24h - lastComplaintCount;
        lastComplaintCount = snapshot.complaints24h;
        lastComplaintAlertAt = Date.now();
        await alertOps(
          'Email complaint rate above threshold',
          [
            `Complaint rate ${(snapshot.complaintRate * 100).toFixed(3)}% ` +
              `(${snapshot.complaints24h}/${snapshot.sent24h} in 24h, ` +
              `threshold ${(config.emailComplaintRateAlert * 100).toFixed(3)}%)`,
            `New complaints since the last alert: ${newComplaints}`,
          ].join('\n')
        );
      }
      if (snapshot && bounceBreach) {
        const newBounces = snapshot.bounces24h - lastBounceCount;
        lastBounceCount = snapshot.bounces24h;
        lastBounceAlertAt = Date.now();
        await alertOps(
          'Email bounce rate above threshold',
          [
            `Bounce rate ${(snapshot.bounceRate * 100).toFixed(3)}% ` +
              `(${snapshot.bounces24h}/${snapshot.sent24h} in 24h, ` +
              `threshold ${(config.emailBounceRateAlert * 100).toFixed(3)}%)`,
            `New bounces since the last alert: ${newBounces}`,
          ].join('\n')
        );
      }
      if (snapshot) {
        const canary = await maybeAlertCanary({
          latestStatus: snapshot.canaryLatestStatus,
          latestAt: snapshot.canaryLatestAt,
          latestSentAt: snapshot.canaryLatestSentAt,
          lastReason: lastCanaryReason,
          lastAlertAt: lastCanaryAlertAt,
          instanceId: INSTANCE_ID,
        });
        lastCanaryReason = canary.reason;
        lastCanaryAlertAt = canary.lastAlertAt;
      }

      const alertNow = Date.now();
      const plan = planAlerts({
        apiIssues: apiIssues.length,
        safetyIssues: safetyIssues.length,
        lastApiAlertAt,
        lastSafetyAlertAt,
        now: alertNow,
      });
      if (plan.api) {
        lastApiAlertAt = alertNow;
        await alertOps(
          'Tillsamanas API reliability needs attention',
          [...apiIssues, `Instance: ${INSTANCE_ID}`].join('\n')
        );
      }
      // Independent of the API cooldown: an urgent report is never delayed by
      // an unrelated 5xx page that fired minutes earlier.
      if (plan.safety && snapshot) {
        lastSafetyAlertAt = alertNow;
        await alertOps(
          'Tillsamanas safety/email operations need attention',
          [
            ...safetyIssues,
            `Pending reports: ${snapshot.pendingReports}`,
            `Urgent reports (SAFETY_RISK past ${config.safetyUrgentResponseHours}h): ${snapshot.urgentReports}`,
            snapshot.oldestPendingReportAt
              ? `Oldest pending report: ${snapshot.oldestPendingReportAt.toISOString()}`
              : '',
            `Safety console: ${config.moderationConsoleUrl}`,
            snapshot.overdueReports > 0
              ? `Overdue queue: ${config.moderationConsoleUrl}?queue=overdue`
              : '',
            snapshot.urgentReports > 0
              ? `Urgent queue: ${config.moderationConsoleUrl}?queue=urgent`
              : '',
            `SLA owner: ${config.safetySlaOwner || 'unassigned'}` +
              (config.safetySlaBackup ? ` (backup: ${config.safetySlaBackup})` : '') +
              ` | escalation: ${config.safetyEscalationEmail || 'not configured'}` +
              ` | first response ${config.safetyFirstResponseHours}h, urgent ${config.safetyUrgentResponseHours}h`,
            snapshot.oldestFailedOutboxAt
              ? `Oldest failed email: ${snapshot.oldestFailedOutboxAt.toISOString()}`
              : '',
          ]
            .filter(Boolean)
            .join('\n')
        );
      }

      // Alerts are already sent; only now start pruning/retention.
      runMaintenance();
    } catch (err) {
      captureBackgroundError(err, 'ops-monitor');
      console.error('[ops] monitor tick failed:', (err as Error).message);
      if (Date.now() - lastOpsFailureAt >= ALERT_COOLDOWN_MS) {
        lastOpsFailureAt = Date.now();
        await alertOps(
          'Tillsamanas operations check failed',
          `Database or monitor failure: ${(err as Error).message}`
        ).catch(() => undefined);
      }
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(tick, 5 * 60 * 1000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
