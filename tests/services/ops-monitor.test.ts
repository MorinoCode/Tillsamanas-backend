import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  alertOps: vi.fn(),
  readOpsSnapshot: vi.fn(),
  opsSnapshot: vi.fn(),
  authCounters: vi.fn(),
  shouldAlertAuthRefreshFailure: vi.fn(),
  httpCounters: vi.fn(),
  httpHistogramTotals: vi.fn(),
  histogramDelta: vi.fn(),
  histogramQuantile: vi.fn(),
  getRedisClient: vi.fn(),
  pruneModeratorAuthEvents: vi.fn(),
  pruneModeratorSessions: vi.fn(),
  pruneModeratorMfaChallenges: vi.fn(),
  runRetention: vi.fn(),
  maybeAlertCanary: vi.fn(),
  pruneKnownDevices: vi.fn(),
  pruneEmailChangeRequests: vi.fn(),
  pruneSecurityEvents: vi.fn(),
  captureBackgroundError: vi.fn(),
}));

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));
vi.mock('../../src/services/emailOutbox', () => ({ alertOps: boundary.alertOps }));
vi.mock('../../src/services/opsStatus', () => ({
  COMPLAINT_WINDOW_MS: 24 * 60 * 60 * 1000,
  complaintRate: (sent: number, complaints: number) =>
    sent > 0 ? complaints / sent : 0,
  bounceRate: (sent: number, bounces: number) => (sent > 0 ? bounces / sent : 0),
  opsSnapshot: boundary.opsSnapshot,
  readOpsSnapshot: boundary.readOpsSnapshot,
}));
vi.mock('../../src/services/authMetrics', () => ({
  AUTH_REFRESH_FAILURE_RATE: 0.5,
  authCounters: boundary.authCounters,
  shouldAlertAuthRefreshFailure: boundary.shouldAlertAuthRefreshFailure,
}));
vi.mock('../../src/middlewares/metrics', () => ({
  httpCounters: boundary.httpCounters,
  httpHistogramTotals: boundary.httpHistogramTotals,
  histogramDelta: boundary.histogramDelta,
  histogramQuantile: boundary.histogramQuantile,
}));
vi.mock('../../src/db/redis', () => ({ getRedisClient: boundary.getRedisClient }));
vi.mock('../../src/services/moderatorAudit', () => ({
  pruneModeratorAuthEvents: boundary.pruneModeratorAuthEvents,
}));
vi.mock('../../src/services/moderatorSessions', () => ({
  pruneModeratorSessions: boundary.pruneModeratorSessions,
}));
vi.mock('../../src/services/moderatorMfaChallenges', () => ({
  pruneModeratorMfaChallenges: boundary.pruneModeratorMfaChallenges,
}));
vi.mock('../../src/services/retention', () => ({
  runRetention: boundary.runRetention,
}));
vi.mock('../../src/services/emailCanary', () => ({
  maybeAlertCanary: boundary.maybeAlertCanary,
}));
vi.mock('../../src/services/devices', () => ({
  pruneKnownDevices: boundary.pruneKnownDevices,
}));
vi.mock('../../src/services/emailChange', () => ({
  pruneEmailChangeRequests: boundary.pruneEmailChangeRequests,
}));
vi.mock('../../src/services/securityAudit', () => ({
  pruneSecurityEvents: boundary.pruneSecurityEvents,
}));
vi.mock('../../src/services/errorTracking', () => ({
  captureBackgroundError: boundary.captureBackgroundError,
}));

import { resetServiceDb, serviceDb } from './support/db';

const NOW = Date.parse('2026-12-06T12:00:00Z');

function zeroCounters() {
  return { requests: 0, serverErrors: 0, socketAuthFailures: 0, socketDisconnects: 0 };
}

function zeroAuthCounters() {
  return {
    refreshRotated: 0,
    refreshReplayed: 0,
    refreshRejected: 0,
    refreshReuse: 0,
    unauthorized: 0,
    csrfRejected: 0,
    tokenMismatch: 0,
    reuseDetected: 0,
  };
}

function zeroSnapshot() {
  return {
    pendingReports: 0,
    overdueReports: 0,
    urgentReports: 0,
    oldestPendingReportAt: null,
    failedOutbox: 0,
    oldestFailedOutboxAt: null,
    sent24h: 0,
    complaints24h: 0,
    complaintRate: 0,
    bounces24h: 0,
    bounceRate: 0,
    canaryLatestStatus: null,
    canaryLatestAt: null,
    canaryLatestSentAt: null,
  };
}

async function load() {
  vi.resetModules();
  const { config } = await import('../../src/config');
  const ops = await import('../../src/services/opsMonitor');
  return { config, ops };
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(2);
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  resetServiceDb();
  serviceDb.emailComplaint.deleteMany.mockResolvedValue({ count: 0 });
  serviceDb.emailBounce.deleteMany.mockResolvedValue({ count: 0 });
  for (const fn of Object.values(boundary)) {
    if (typeof fn === 'function' && 'mockReset' in fn) fn.mockReset();
  }
  boundary.httpCounters.mockReturnValue(zeroCounters());
  boundary.authCounters.mockReturnValue(zeroAuthCounters());
  boundary.shouldAlertAuthRefreshFailure.mockReturnValue(false);
  boundary.httpHistogramTotals.mockReturnValue({ buckets: [], sum: 0, count: 0 });
  boundary.histogramDelta.mockReturnValue({ buckets: [], sum: 0, count: 0 });
  boundary.histogramQuantile.mockReturnValue(null);
  boundary.readOpsSnapshot.mockResolvedValue(zeroSnapshot());
  boundary.alertOps.mockResolvedValue(undefined);
  boundary.maybeAlertCanary.mockResolvedValue({
    reason: 'healthy',
    alerted: false,
    lastAlertAt: 0,
  });
  boundary.getRedisClient.mockReturnValue(null);
  for (const name of [
    'pruneModeratorAuthEvents',
    'pruneModeratorSessions',
    'pruneModeratorMfaChallenges',
    'runRetention',
    'pruneKnownDevices',
    'pruneEmailChangeRequests',
    'pruneSecurityEvents',
  ] as const) {
    boundary[name].mockResolvedValue(0);
  }
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ops policies', () => {
  it('formats absent, infinite and finite latency', async () => {
    const { ops } = await load();
    expect(ops.formatLatency(null)).toBe('n/a');
    expect(ops.formatLatency(Number.POSITIVE_INFINITY)).toBe('>10s');
    expect(ops.formatLatency(1.2345)).toBe('1235ms');
  });

  it('requires volume, at least one complaint and the configured rate', async () => {
    const { ops, config } = await load();
    config.emailComplaintRateAlert = 0.001;
    expect(ops.complaintRateBreached(99, 1)).toBe(false);
    expect(ops.complaintRateBreached(100, 0)).toBe(false);
    expect(ops.complaintRateBreached(100, 1)).toBe(true);
    expect(ops.complaintRateBreached(100, 1, 0.02)).toBe(false);

    const now = NOW;
    expect(
      ops.shouldAlertComplaintRate({
        sent: 100,
        complaints: 1,
        lastAlertedCount: 0,
        lastAlertAt: 0,
        now,
      })
    ).toBe(true);
    expect(
      ops.shouldAlertComplaintRate({
        sent: 100,
        complaints: 1,
        lastAlertedCount: 1,
        lastAlertAt: 0,
        now,
      })
    ).toBe(false);
    expect(
      ops.shouldAlertComplaintRate({
        sent: 100,
        complaints: 1,
        lastAlertedCount: 0,
        lastAlertAt: now - 1,
        now,
      })
    ).toBe(false);
    expect(
      ops.shouldAlertComplaintRate({
        sent: 100,
        complaints: 1,
        lastAlertedCount: 0,
        lastAlertAt: now - ops.COMPLAINT_REALERT_MS,
        now,
      })
    ).toBe(true);
    expect(
      ops.shouldAlertComplaintRate({
        sent: 99,
        complaints: 1,
        lastAlertedCount: 0,
        lastAlertAt: 0,
        now,
      })
    ).toBe(false);
  });

  it('applies the same edge and cooldown policy to bounces', async () => {
    const { ops, config } = await load();
    config.emailBounceRateAlert = 0.02;
    expect(ops.bounceRateBreached(99, 2)).toBe(false);
    expect(ops.bounceRateBreached(100, 0)).toBe(false);
    expect(ops.bounceRateBreached(100, 2)).toBe(true);
    expect(ops.bounceRateBreached(100, 1, 0.02)).toBe(false);

    const now = NOW;
    expect(
      ops.shouldAlertBounceRate({
        sent: 100,
        bounces: 2,
        lastAlertedCount: 0,
        lastAlertAt: 0,
        now,
      })
    ).toBe(true);
    expect(
      ops.shouldAlertBounceRate({
        sent: 100,
        bounces: 2,
        lastAlertedCount: 2,
        lastAlertAt: 0,
        now,
      })
    ).toBe(false);
    expect(
      ops.shouldAlertBounceRate({
        sent: 100,
        bounces: 2,
        lastAlertedCount: 0,
        lastAlertAt: now,
        now,
      })
    ).toBe(false);
    expect(
      ops.shouldAlertBounceRate({
        sent: 100,
        bounces: 2,
        lastAlertedCount: 0,
        lastAlertAt: now - ops.BOUNCE_REALERT_MS,
        now,
      })
    ).toBe(true);
  });

  it('prunes complaint and bounce evidence at most daily unless forced', async () => {
    const { ops } = await load();
    serviceDb.emailComplaint.deleteMany
      .mockResolvedValueOnce({ count: 4 })
      .mockResolvedValueOnce({ count: 5 });
    serviceDb.emailBounce.deleteMany
      .mockResolvedValueOnce({ count: 2 })
      .mockResolvedValueOnce({ count: 3 });

    await expect(ops.pruneOldComplaints(NOW)).resolves.toBe(4);
    await expect(ops.pruneOldComplaints(NOW + 1)).resolves.toBe(0);
    await expect(ops.pruneOldComplaints(NOW + 2, true)).resolves.toBe(5);
    await expect(ops.pruneOldBounces(NOW)).resolves.toBe(2);
    await expect(ops.pruneOldBounces(NOW + 1)).resolves.toBe(0);
    await expect(ops.pruneOldBounces(NOW + 2, true)).resolves.toBe(3);

    const where = serviceDb.emailComplaint.deleteMany.mock.calls[0][0].where;
    expect(where.createdAt.lt).toEqual(new Date(NOW - ops.COMPLAINT_RETENTION_MS));
  });
});

describe('ops monitor tick', () => {
  it('runs every maintenance job on a quiet tick', async () => {
    const { ops, config } = await load();
    config.moderationConsoleUrl = 'https://mod.example.test';

    const stop = ops.startOpsMonitor();
    await flush();

    expect(boundary.readOpsSnapshot).toHaveBeenCalledTimes(1);
    expect(boundary.maybeAlertCanary).toHaveBeenCalledWith({
      latestStatus: null,
      latestAt: null,
      latestSentAt: null,
      lastReason: 'healthy',
      lastAlertAt: 0,
      instanceId: expect.any(String),
    });
    for (const name of [
      'pruneModeratorAuthEvents',
      'pruneModeratorSessions',
      'pruneModeratorMfaChallenges',
      'runRetention',
      'pruneKnownDevices',
      'pruneEmailChangeRequests',
      'pruneSecurityEvents',
    ] as const) {
      expect(boundary[name]).toHaveBeenCalled();
    }
    expect(serviceDb.emailComplaint.deleteMany).toHaveBeenCalled();
    expect(serviceDb.emailBounce.deleteMany).toHaveBeenCalled();
    expect(boundary.alertOps).not.toHaveBeenCalled();
    stop();
  });

  it('pages API reliability and safety independently with full context', async () => {
    const { ops, config } = await load();
    config.moderationConsoleUrl = 'https://mod.example.test';
    config.safetySlaOwner = 'owner';
    config.safetySlaBackup = 'backup';
    config.safetyEscalationEmail = 'escalate@example.test';
    config.safetyFirstResponseHours = 4;
    config.safetyUrgentResponseHours = 1;
    config.emailComplaintRateAlert = 0.001;
    config.emailBounceRateAlert = 0.02;

    boundary.httpCounters
      .mockReturnValueOnce(zeroCounters())
      .mockReturnValue({
        requests: 100,
        serverErrors: 20,
        socketAuthFailures: 2,
        socketDisconnects: 50,
      });
    boundary.httpHistogramTotals
      .mockReturnValueOnce({ buckets: [], sum: 0, count: 0 })
      .mockReturnValue({ buckets: [], sum: 300, count: 100 });
    boundary.histogramDelta.mockReturnValue({ buckets: [], sum: 300, count: 100 });
    boundary.histogramQuantile.mockReturnValue(3);
    boundary.readOpsSnapshot.mockResolvedValue({
      pendingReports: 4,
      overdueReports: 3,
      urgentReports: 1,
      oldestPendingReportAt: new Date('2026-12-01T00:00:00Z'),
      failedOutbox: 2,
      oldestFailedOutboxAt: new Date('2026-12-02T00:00:00Z'),
      sent24h: 1000,
      complaints24h: 10,
      complaintRate: 0.01,
      bounces24h: 30,
      bounceRate: 0.03,
      canaryLatestStatus: 'FAILED',
      canaryLatestAt: new Date('2026-12-06T10:00:00Z'),
      canaryLatestSentAt: new Date('2026-12-05T10:00:00Z'),
    });
    boundary.maybeAlertCanary.mockResolvedValue({
      reason: 'failed',
      alerted: true,
      lastAlertAt: NOW,
    });
    boundary.getRedisClient.mockReturnValue({
      ping: vi.fn().mockRejectedValue(new Error('redis down')),
    });

    const stop = ops.startOpsMonitor();
    await flush();

    expect(boundary.alertOps).toHaveBeenCalledTimes(4);
    const subjects = boundary.alertOps.mock.calls.map((call) => call[0]);
    expect(subjects).toEqual([
      'Email complaint rate above threshold',
      'Email bounce rate above threshold',
      'Tillsamanas API reliability needs attention',
      'Tillsamanas safety/email operations need attention',
    ]);
    const complaintText = boundary.alertOps.mock.calls[0][1];
    expect(complaintText).toContain('Complaint rate 1.000% (10/1000 in 24h');
    expect(complaintText).toContain('New complaints since the last alert: 10');
    const bounceText = boundary.alertOps.mock.calls[1][1];
    expect(bounceText).toContain('Bounce rate 3.000% (30/1000 in 24h');
    expect(bounceText).toContain('New bounces since the last alert: 30');

    const apiText = boundary.alertOps.mock.calls[2][1];
    expect(apiText).toContain('HTTP 5xx rate 20.0% (20/100 in interval');
    expect(apiText).toContain('HTTP p95 latency 3000ms');
    expect(apiText).toContain('Rejected socket credentials: 2');
    expect(apiText).toContain('Socket disconnect spike: 50 in one interval');
    expect(apiText).toContain('Redis is configured but not responding');
    expect(apiText).toContain('Instance:');

    const safetyText = boundary.alertOps.mock.calls[3][1];
    expect(safetyText).toContain('Overdue pending reports: 3');
    expect(safetyText).toContain('SAFETY_RISK reports past the urgent window: 1');
    expect(safetyText).toContain('FAILED outbox rows: 2');
    expect(safetyText).toContain('Pending reports: 4');
    expect(safetyText).toContain('Oldest pending report: 2026-12-01T00:00:00.000Z');
    expect(safetyText).toContain('Safety console: https://mod.example.test');
    expect(safetyText).toContain('https://mod.example.test?queue=overdue');
    expect(safetyText).toContain('https://mod.example.test?queue=urgent');
    expect(safetyText).toContain('SLA owner: owner (backup: backup)');
    expect(safetyText).toContain('escalation: escalate@example.test');
    expect(safetyText).toContain('first response 4h, urgent 1h');
    expect(safetyText).toContain('Oldest failed email: 2026-12-02T00:00:00.000Z');
    stop();
  });

  it('pages when refresh failures dominate a measured interval', async () => {
    const { ops } = await load();
    boundary.authCounters
      .mockReturnValueOnce(zeroAuthCounters())
      .mockReturnValue({
        ...zeroAuthCounters(),
        refreshRotated: 5,
        refreshRejected: 20,
      });
    boundary.shouldAlertAuthRefreshFailure.mockReturnValue(true);

    const stop = ops.startOpsMonitor();
    await flush();

    expect(boundary.shouldAlertAuthRefreshFailure).toHaveBeenCalledWith({
      succeeded: 5,
      rejected: 20,
      lastAlertAt: 0,
      now: NOW,
    });
    expect(boundary.alertOps).toHaveBeenCalledTimes(1);
    const [subject, text] = boundary.alertOps.mock.calls[0];
    expect(subject).toBe('Tillsamanas API reliability needs attention');
    expect(text).toContain('Refresh failures 80.0% (20/25 in interval, threshold 50%)');
    stop();
  });

  it('prints an infinite latency as >10s and rate with no requests as 100%', async () => {
    const { ops } = await load();
    boundary.httpCounters
      .mockReturnValueOnce(zeroCounters())
      .mockReturnValue({
        requests: 0,
        serverErrors: 10,
        socketAuthFailures: 0,
        socketDisconnects: 0,
      });
    boundary.httpHistogramTotals
      .mockReturnValueOnce({ buckets: [], sum: 0, count: 0 })
      .mockReturnValue({ buckets: [], sum: 0, count: 100 });
    boundary.histogramDelta.mockReturnValue({ buckets: [], sum: 0, count: 100 });
    boundary.histogramQuantile.mockReturnValue(Number.POSITIVE_INFINITY);

    const stop = ops.startOpsMonitor();
    await flush();

    expect(boundary.alertOps).toHaveBeenCalledTimes(1);
    const text = boundary.alertOps.mock.calls[0][1];
    expect(text).toContain('HTTP 5xx rate 100.0% (10/0 in interval');
    expect(text).toContain('HTTP p95 latency >10s');
    stop();
  });

  it('still pages the API when the operations snapshot is unavailable', async () => {
    const { ops } = await load();
    boundary.readOpsSnapshot.mockResolvedValue(null);
    boundary.httpCounters
      .mockReturnValueOnce(zeroCounters())
      .mockReturnValue({
        requests: 100,
        serverErrors: 20,
        socketAuthFailures: 0,
        socketDisconnects: 0,
      });

    const stop = ops.startOpsMonitor();
    await flush();

    expect(boundary.alertOps).toHaveBeenCalledTimes(1);
    const [subject, text] = boundary.alertOps.mock.calls[0];
    expect(subject).toBe('Tillsamanas API reliability needs attention');
    expect(text).toContain('Operations snapshot unavailable');
    expect(boundary.maybeAlertCanary).not.toHaveBeenCalled();
    expect(boundary.pruneModeratorAuthEvents).toHaveBeenCalled();
    stop();
  });

  it('logs a failed maintenance job and continues with the rest', async () => {
    const { ops } = await load();
    boundary.pruneModeratorAuthEvents.mockRejectedValue(new Error('prune failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const stop = ops.startOpsMonitor();
    await flush();

    expect(boundary.captureBackgroundError).toHaveBeenCalledWith(
      expect.any(Error),
      'moderator-auth'
    );
    expect(error).toHaveBeenCalledWith(
      '[ops] moderator-auth maintenance failed:',
      'prune failed'
    );
    expect(boundary.runRetention).toHaveBeenCalled();
    stop();
  });

  it('pages a failed tick at most once per cooldown', async () => {
    const { ops } = await load();
    boundary.readOpsSnapshot.mockRejectedValue(new Error('db down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const stop = ops.startOpsMonitor();
    await flush();
    expect(boundary.alertOps).toHaveBeenCalledTimes(1);
    expect(boundary.alertOps.mock.calls[0][0]).toBe(
      'Tillsamanas operations check failed'
    );
    expect(boundary.alertOps.mock.calls[0][1]).toContain('db down');
    expect(error).toHaveBeenCalledWith(
      '[ops] monitor tick failed:',
      'db down'
    );

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(boundary.readOpsSnapshot).toHaveBeenCalledTimes(2);
    expect(boundary.alertOps).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(boundary.readOpsSnapshot).toHaveBeenCalledTimes(4);
    expect(boundary.alertOps).toHaveBeenCalledTimes(2);
    stop();
  });

  it('stops a maintenance run between jobs after shutdown', async () => {
    const { ops } = await load();
    let release!: (value: { count: number }) => void;
    serviceDb.emailComplaint.deleteMany.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      })
    );

    const stop = ops.startOpsMonitor();
    await flush();
    expect(serviceDb.emailComplaint.deleteMany).toHaveBeenCalled();
    stop();
    release({ count: 0 });
    await flush();

    expect(serviceDb.emailBounce.deleteMany).not.toHaveBeenCalled();
    expect(boundary.pruneModeratorAuthEvents).not.toHaveBeenCalled();
  });

  it('uses the current histogram when the boot baseline is unavailable', async () => {
    const { ops } = await load();
    boundary.httpHistogramTotals
      .mockReturnValueOnce(null as any)
      .mockReturnValue({ buckets: [], sum: 0, count: 0 });

    const stop = ops.startOpsMonitor();
    await flush();

    expect(boundary.histogramDelta).not.toHaveBeenCalled();
    expect(boundary.pruneModeratorAuthEvents).toHaveBeenCalled();
    stop();
  });

  it('renders unassigned safety contacts and omits absent timestamps', async () => {
    const { ops, config } = await load();
    const previous = {
      consoleUrl: config.moderationConsoleUrl,
      owner: config.safetySlaOwner,
      backup: config.safetySlaBackup,
      escalation: config.safetyEscalationEmail,
    };
    config.moderationConsoleUrl = 'https://mod.example.test';
    config.safetySlaOwner = '';
    config.safetySlaBackup = '';
    config.safetyEscalationEmail = '';
    boundary.readOpsSnapshot.mockResolvedValue({ ...zeroSnapshot(), failedOutbox: 1 });

    const stop = ops.startOpsMonitor();
    try {
      await flush();
      expect(boundary.alertOps).toHaveBeenCalledTimes(1);
      const text = boundary.alertOps.mock.calls[0][1];
      expect(text).toContain('FAILED outbox rows: 1');
      expect(text).toContain('SLA owner: unassigned');
      expect(text).toContain('escalation: not configured');
      expect(text).not.toContain('Oldest pending report');
      expect(text).not.toContain('queue=overdue');
      expect(text).not.toContain('queue=urgent');
      expect(text).not.toContain('Oldest failed email');
    } finally {
      stop();
      config.moderationConsoleUrl = previous.consoleUrl;
      config.safetySlaOwner = previous.owner;
      config.safetySlaBackup = previous.backup;
      config.safetyEscalationEmail = previous.escalation;
    }
  });

  it('does not start a second tick while one is waiting on the snapshot', async () => {
    const { ops } = await load();
    let release!: (value: ReturnType<typeof zeroSnapshot>) => void;
    boundary.readOpsSnapshot.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      })
    );

    const stop = ops.startOpsMonitor();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(boundary.readOpsSnapshot).toHaveBeenCalledTimes(1);

    release(zeroSnapshot());
    await flush();
    expect(boundary.readOpsSnapshot).toHaveBeenCalledTimes(1);
    stop();
  });

  it('resets rolling complaint and bounce counters when the window falls', async () => {
    const { ops, config } = await load();
    config.emailComplaintRateAlert = 0.001;
    config.emailBounceRateAlert = 0.02;
    boundary.readOpsSnapshot
      .mockResolvedValueOnce({
        ...zeroSnapshot(),
        sent24h: 1000,
        complaints24h: 10,
        complaintRate: 0.01,
        bounces24h: 30,
        bounceRate: 0.03,
      })
      .mockResolvedValueOnce({
        ...zeroSnapshot(),
        sent24h: 1000,
        complaints24h: 0,
        complaintRate: 0,
        bounces24h: 0,
        bounceRate: 0,
      })
      .mockResolvedValueOnce({
        ...zeroSnapshot(),
        sent24h: 1000,
        complaints24h: 6,
        complaintRate: 0.006,
        bounces24h: 21,
        bounceRate: 0.021,
      });

    const stop = ops.startOpsMonitor();
    await flush();
    expect(boundary.alertOps).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await flush();
    expect(boundary.readOpsSnapshot).toHaveBeenCalledTimes(2);
    expect(boundary.alertOps).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await flush();
    expect(boundary.readOpsSnapshot).toHaveBeenCalledTimes(3);
    expect(boundary.alertOps).toHaveBeenCalledTimes(4);
    expect(boundary.alertOps.mock.calls[2][1]).toContain(
      'New complaints since the last alert: 6'
    );
    expect(boundary.alertOps.mock.calls[3][1]).toContain(
      'New bounces since the last alert: 21'
    );
    stop();
  });

  it('contains a background-error reporter failure outside the maintenance loop', async () => {
    const { ops } = await load();
    boundary.pruneModeratorAuthEvents.mockRejectedValueOnce(new Error('prune failed'));
    boundary.captureBackgroundError.mockImplementationOnce(() => {
      throw new Error('reporter down');
    });

    const stop = ops.startOpsMonitor();
    await flush();

    expect(boundary.captureBackgroundError).toHaveBeenCalledWith(
      expect.any(Error),
      'ops-maintenance'
    );
    stop();
  });

  it('contains a failed operations alert webhook', async () => {
    const { ops } = await load();
    boundary.readOpsSnapshot.mockRejectedValueOnce(new Error('db down'));
    boundary.alertOps.mockRejectedValueOnce(new Error('webhook down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const stop = ops.startOpsMonitor();
    await expect(flush()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith('[ops] monitor tick failed:', 'db down');
    stop();
  });

  it('stops scheduling maintenance after shutdown', async () => {
    const { ops } = await load();
    const stop = ops.startOpsMonitor();
    stop();
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    expect(boundary.pruneModeratorAuthEvents).not.toHaveBeenCalled();
    expect(boundary.readOpsSnapshot).toHaveBeenCalledTimes(1);
  });
});
