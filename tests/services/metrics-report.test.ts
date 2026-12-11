import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const deps = vi.hoisted(() => ({
  getRedisClient: vi.fn(),
  getSocketIO: vi.fn(),
  httpCounters: vi.fn(),
  renderHistogramLines: vi.fn(),
  renderAuthMetricLines: vi.fn(),
  readOpsSnapshot: vi.fn(),
}));

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));
vi.mock('../../src/db/redis', () => ({ getRedisClient: deps.getRedisClient }));
vi.mock('../../src/modules/chat/chat.gateway', () => ({
  getSocketIO: deps.getSocketIO,
}));
vi.mock('../../src/middlewares/metrics', () => ({
  httpCounters: deps.httpCounters,
  renderHistogramLines: deps.renderHistogramLines,
}));
vi.mock('../../src/services/authMetrics', () => ({
  renderAuthMetricLines: deps.renderAuthMetricLines,
}));
vi.mock('../../src/services/opsStatus', () => ({
  readOpsSnapshot: deps.readOpsSnapshot,
}));

import { resetServiceDb, serviceDb } from './support/db';

async function load() {
  vi.resetModules();
  return import('../../src/services/metricsReport');
}

function snapshot() {
  return {
    pendingReports: 7,
    overdueReports: 3,
    urgentReports: 1,
    oldestPendingReportAt: new Date(Date.now() - 90_000),
    failedOutbox: 2,
    oldestFailedOutboxAt: new Date(Date.now() - 120_000),
    sent24h: 500,
    complaints24h: 2,
    complaintRate: 0.004,
    bounces24h: 10,
    bounceRate: 0.02,
    canaryLatestStatus: 'SENT',
    canaryLatestAt: new Date(Date.now() - 60_000),
    canaryLatestSentAt: new Date(Date.now() - 60_000),
  };
}

beforeEach(() => {
  resetServiceDb();
  serviceDb.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
  deps.getRedisClient.mockReset().mockReturnValue(null);
  deps.getSocketIO.mockReset().mockReturnValue(null);
  deps.httpCounters.mockReset().mockReturnValue({
    requests: 42,
    serverErrors: 3,
    socketAuthFailures: 1,
    socketDisconnects: 5,
  });
  deps.renderHistogramLines.mockReset().mockReturnValue([
    '# HELP tillsamanas_http_request_duration_seconds test',
    'tillsamanas_http_request_duration_seconds_bucket 1',
  ]);
  deps.renderAuthMetricLines.mockReset().mockReturnValue([
    '# HELP tillsamanas_auth_401_total test',
    'tillsamanas_auth_401_total 4',
  ]);
  deps.readOpsSnapshot.mockReset().mockResolvedValue(snapshot());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('metrics report', () => {
  it('renders counters, sockets and every database-backed gauge', async () => {
    deps.getSocketIO.mockReturnValue({ engine: { clientsCount: 2 } });
    deps.getRedisClient.mockReturnValue({ ping: vi.fn().mockResolvedValue('PONG') });
    const { buildMetricsReport } = await load();

    const body = await buildMetricsReport();

    expect(body).toContain('tillsamanas_db_up 1');
    expect(body).toContain('tillsamanas_redis_up 1');
    expect(body).toContain('tillsamanas_http_requests_total 42');
    expect(body).toContain('tillsamanas_http_5xx_total 3');
    expect(body).toContain('tillsamanas_socket_auth_failures_total 1');
    expect(body).toContain('tillsamanas_socket_connections 2');
    expect(body).toContain('tillsamanas_socket_disconnects_total 5');
    expect(body).toContain('tillsamanas_auth_401_total 4');
    expect(body).toContain('tillsamanas_reports_pending 7');
    expect(body).toContain('tillsamanas_reports_overdue 3');
    expect(body).toContain('tillsamanas_reports_urgent 1');
    expect(body).toContain('tillsamanas_email_outbox_failed 2');
    expect(body).toContain('tillsamanas_email_sent_24h 500');
    expect(body).toContain('tillsamanas_email_complaints_24h 2');
    expect(body).toContain('tillsamanas_email_complaint_rate 0.004');
    expect(body).toContain('tillsamanas_email_bounces_24h 10');
    expect(body).toContain('tillsamanas_email_bounce_rate 0.02');
    expect(body).toMatch(/tillsamanas_email_canary_age_seconds \d+/);
    expect(body).toMatch(/tillsamanas_oldest_pending_report_seconds 9\d/);
    expect(body).toMatch(/tillsamanas_oldest_failed_email_seconds 12\d/);
    expect(body).toContain('tillsamanas_http_request_duration_seconds_bucket 1');
    expect(body.endsWith('\n')).toBe(true);
  });

  it('reports a down database without querying or inventing gauges', async () => {
    serviceDb.$queryRaw.mockRejectedValue(new Error('db down'));
    const { buildMetricsReport } = await load();

    const body = await buildMetricsReport();

    expect(body).toContain('tillsamanas_db_up 0');
    expect(body).toContain('tillsamanas_redis_up 0');
    expect(body).toContain('tillsamanas_socket_connections 0');
    expect(body).not.toContain('tillsamanas_reports_pending');
    expect(deps.readOpsSnapshot).not.toHaveBeenCalled();
  });

  it('reports no canary and no oldest rows with -1 and 0', async () => {
    deps.readOpsSnapshot.mockResolvedValue({
      ...snapshot(),
      canaryLatestSentAt: null,
      oldestPendingReportAt: null,
      oldestFailedOutboxAt: null,
    });
    const { buildMetricsReport } = await load();

    const body = await buildMetricsReport();
    expect(body).toContain('tillsamanas_email_canary_age_seconds -1');
    expect(body).toContain('tillsamanas_oldest_pending_report_seconds 0');
    expect(body).toContain('tillsamanas_oldest_failed_email_seconds 0');
  });

  it('reports Redis down when a configured ping rejects', async () => {
    deps.getRedisClient.mockReturnValue({
      ping: vi.fn().mockRejectedValue(new Error('redis down')),
    });
    const { buildMetricsReport } = await load();

    await expect(buildMetricsReport()).resolves.toContain('tillsamanas_redis_up 0');
  });

  it('reuses one outstanding database probe across concurrent scrapes', async () => {
    let settle!: (value: unknown) => void;
    serviceDb.$queryRaw.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      })
    );
    const { buildMetricsReport } = await load();

    const first = buildMetricsReport();
    const second = buildMetricsReport();
    expect(serviceDb.$queryRaw).toHaveBeenCalledTimes(1);

    settle([{ '?column?': 1 }]);
    await expect(first).resolves.toContain('tillsamanas_db_up 1');
    await expect(second).resolves.toContain('tillsamanas_db_up 1');
    expect(serviceDb.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('keeps a replacement probe when the abandoned one settles late', async () => {
    vi.useFakeTimers();
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    serviceDb.$queryRaw.mockReset();
    serviceDb.$queryRaw
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSecond = resolve;
        })
      );

    const { buildMetricsReport, PROBE_STALE_MS } = await load();
    const first = buildMetricsReport();
    await vi.advanceTimersByTimeAsync(PROBE_STALE_MS);
    const second = buildMetricsReport();
    expect(serviceDb.$queryRaw).toHaveBeenCalledTimes(2);

    resolveFirst([{ '?column?': 1 }]);
    await vi.advanceTimersByTimeAsync(0);
    const third = buildMetricsReport();
    expect(serviceDb.$queryRaw).toHaveBeenCalledTimes(2);

    resolveSecond([{ '?column?': 1 }]);
    await expect(first).resolves.toContain('tillsamanas_db_up 0');
    await expect(second).resolves.toContain('tillsamanas_db_up 1');
    await expect(third).resolves.toContain('tillsamanas_db_up 1');
  });

  it('times out a hung Redis ping instead of holding the scrape', async () => {
    vi.useFakeTimers();
    deps.getRedisClient.mockReturnValue({ ping: vi.fn().mockReturnValue(new Promise(() => {})) });
    const { buildMetricsReport, REDIS_PROBE_TIMEOUT_MS } = await load();

    const report = buildMetricsReport();
    await vi.advanceTimersByTimeAsync(REDIS_PROBE_TIMEOUT_MS);
    await expect(report).resolves.toContain('tillsamanas_redis_up 0');
  });
});
