import { prisma } from '../db/prisma';
import { getRedisClient } from '../db/redis';
import { getSocketIO } from '../modules/chat/chat.gateway';
import { httpCounters, renderHistogramLines } from '../middlewares/metrics';
import { renderAuthMetricLines } from './authMetrics';
import { readOpsSnapshot } from './opsStatus';
import { withTimeout } from '../utils/timeout';

/**
 * Bounds for the two external probes. A scrape must finish even when the
 * database or Redis hangs instead of refusing: without a deadline, a stuck
 * socket would hold the request until the scraper's own timeout and the
 * endpoint would look down exactly when it is most needed.
 */
export const DB_PROBE_TIMEOUT_MS = 1_500;
export const REDIS_PROBE_TIMEOUT_MS = 500;
// A half-open connection can leave a query unresolved forever. After this age
// the cached probe is abandoned and one fresh attempt is allowed; the old
// query is not cancelled, but at most one new attempt is queued per interval.
export const PROBE_STALE_MS = 30_000;

/**
 * A real round-trip, not an imported flag. Rejections are handled here so a
 * query that resolves after the deadline cannot become an unhandled rejection.
 *
 * Only one query may be outstanding: a hung database used to leave a queued
 * query behind on every scrape. Until the original query settles, subsequent
 * calls return the already-timed-out result instead of adding more pressure.
 */
let dbProbe: Promise<boolean> | null = null;
let dbProbeStartedAt = 0;

export function probeDatabase(): Promise<boolean> {
  if (dbProbe && Date.now() - dbProbeStartedAt < PROBE_STALE_MS) return dbProbe;
  const settled = prisma.$queryRaw`SELECT 1`.then(
    () => true,
    () => false
  );
  const bounded = withTimeout(settled, DB_PROBE_TIMEOUT_MS, false);
  dbProbe = bounded;
  dbProbeStartedAt = Date.now();
  void settled.then(() => {
    // A timeout resolves `bounded` first; keep the cache until the real query
    // finishes so the next scrape cannot start a second stuck connection.
    if (dbProbe === bounded) dbProbe = null;
  });
  return bounded;
}

async function probeRedis(): Promise<number> {
  const redis = getRedisClient();
  if (!redis) return 0;
  const ping = redis.ping().then(
    () => 1,
    () => 0
  );
  return withTimeout(ping, REDIS_PROBE_TIMEOUT_MS, 0);
}

/**
 * Prometheus text for `GET /api/metrics`.
 *
 * Counters and the histogram are process-local and always available. DB-derived
 * gauges are omitted when the probe fails, while `tillsamanas_db_up 0` records
 * why: the caller still gets HTTP 200 so a scrape never turns a database
 * incident into a monitoring blackout.
 */
export async function buildMetricsReport(): Promise<string> {
  const [dbUp, redisUp] = await Promise.all([probeDatabase(), probeRedis()]);
  const ops = dbUp ? await readOpsSnapshot() : null;
  const counters = httpCounters();
  const sockets = getSocketIO()?.engine.clientsCount ?? 0;
  const lines: string[] = [
    '# HELP tillsamanas_db_up Database reachable by this replica (real SELECT 1 probe).',
    '# TYPE tillsamanas_db_up gauge',
    `tillsamanas_db_up ${dbUp ? 1 : 0}`,
    '# HELP tillsamanas_redis_up Redis reachable (0 when Redis is intentionally disabled).',
    '# TYPE tillsamanas_redis_up gauge',
    `tillsamanas_redis_up ${redisUp}`,
    '# HELP tillsamanas_http_requests_total Total HTTP requests handled by this replica.',
    '# TYPE tillsamanas_http_requests_total counter',
    `tillsamanas_http_requests_total ${counters.requests}`,
    '# HELP tillsamanas_http_5xx_total Total HTTP 5xx responses on this replica.',
    '# TYPE tillsamanas_http_5xx_total counter',
    `tillsamanas_http_5xx_total ${counters.serverErrors}`,
    '# HELP tillsamanas_socket_auth_failures_total Socket credentials rejected as revoked or invalid.',
    '# TYPE tillsamanas_socket_auth_failures_total counter',
    `tillsamanas_socket_auth_failures_total ${counters.socketAuthFailures}`,
    '# HELP tillsamanas_socket_connections Active Socket.IO clients on this replica.',
    '# TYPE tillsamanas_socket_connections gauge',
    `tillsamanas_socket_connections ${sockets}`,
    '# HELP tillsamanas_socket_disconnects_total Authenticated socket disconnects on this replica.',
    '# TYPE tillsamanas_socket_disconnects_total counter',
    `tillsamanas_socket_disconnects_total ${counters.socketDisconnects}`,
    ...renderAuthMetricLines(),
    ...renderHistogramLines()
  ];

  if (ops) {
    lines.push(
      '# HELP tillsamanas_reports_pending Reports waiting for moderation.',
      '# TYPE tillsamanas_reports_pending gauge',
      `tillsamanas_reports_pending ${ops.pendingReports}`,
      '# HELP tillsamanas_reports_overdue Reports older than the first-response SLA.',
      '# TYPE tillsamanas_reports_overdue gauge',
      `tillsamanas_reports_overdue ${ops.overdueReports}`,
      '# HELP tillsamanas_reports_urgent SAFETY_RISK reports past the urgent window.',
      '# TYPE tillsamanas_reports_urgent gauge',
      `tillsamanas_reports_urgent ${ops.urgentReports}`,
      '# HELP tillsamanas_email_outbox_failed Emails whose retries were exhausted.',
      '# TYPE tillsamanas_email_outbox_failed gauge',
      `tillsamanas_email_outbox_failed ${ops.failedOutbox}`,
      '# HELP tillsamanas_email_sent_24h Emails a provider accepted in the last 24 hours.',
      '# TYPE tillsamanas_email_sent_24h gauge',
      `tillsamanas_email_sent_24h ${ops.sent24h}`,
      '# HELP tillsamanas_email_complaints_24h Spam complaints suppressed in the last 24 hours.',
      '# TYPE tillsamanas_email_complaints_24h gauge',
      `tillsamanas_email_complaints_24h ${ops.complaints24h}`,
      '# HELP tillsamanas_email_complaint_rate Complaint-to-sent ratio over 24h (0.001 = 0.1%).',
      '# TYPE tillsamanas_email_complaint_rate gauge',
      `tillsamanas_email_complaint_rate ${ops.complaintRate}`,
      '# HELP tillsamanas_email_bounces_24h Delivery bounces recorded in the last 24 hours.',
      '# TYPE tillsamanas_email_bounces_24h gauge',
      `tillsamanas_email_bounces_24h ${ops.bounces24h}`,
      '# HELP tillsamanas_email_bounce_rate Bounce-to-sent ratio over 24h (0.02 = 2%).',
      '# TYPE tillsamanas_email_bounce_rate gauge',
      `tillsamanas_email_bounce_rate ${ops.bounceRate}`,
      '# HELP tillsamanas_email_canary_age_seconds Age of the newest SENT canary; -1 when none has ever been accepted.',
      '# TYPE tillsamanas_email_canary_age_seconds gauge',
      ops.canaryLatestSentAt
        ? `tillsamanas_email_canary_age_seconds ${Math.max(
            0,
            Math.floor((Date.now() - ops.canaryLatestSentAt.getTime()) / 1000)
          )}`
        : 'tillsamanas_email_canary_age_seconds -1',
      '# HELP tillsamanas_oldest_pending_report_seconds Age of the oldest unread pending report.',
      '# TYPE tillsamanas_oldest_pending_report_seconds gauge',
      ops.oldestPendingReportAt
        ? `tillsamanas_oldest_pending_report_seconds ${Math.floor((Date.now() - ops.oldestPendingReportAt.getTime()) / 1000)}`
        : 'tillsamanas_oldest_pending_report_seconds 0',
      '# HELP tillsamanas_oldest_failed_email_seconds Age of the oldest FAILED outbox row.',
      '# TYPE tillsamanas_oldest_failed_email_seconds gauge',
      ops.oldestFailedOutboxAt
        ? `tillsamanas_oldest_failed_email_seconds ${Math.floor((Date.now() - ops.oldestFailedOutboxAt.getTime()) / 1000)}`
        : 'tillsamanas_oldest_failed_email_seconds 0'
    );
  }

  return `${lines.join('\n')}\n`;
}
