import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMocks = vi.hoisted(() => ({
  reportCount: vi.fn(),
  reportFindFirst: vi.fn(),
  outboxCount: vi.fn(),
  outboxFindFirst: vi.fn(),
  complaintCount: vi.fn(),
  bounceCount: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    report: { count: prismaMocks.reportCount, findFirst: prismaMocks.reportFindFirst },
    emailOutbox: { count: prismaMocks.outboxCount, findFirst: prismaMocks.outboxFindFirst },
    emailComplaint: { count: prismaMocks.complaintCount },
    emailBounce: { count: prismaMocks.bounceCount },
  },
}));

async function loadOps() {
  vi.resetModules();
  return import('../../src/services/opsStatus');
}

function queueSnapshot() {
  prismaMocks.reportCount
    .mockResolvedValueOnce(5)
    .mockResolvedValueOnce(2)
    .mockResolvedValueOnce(1);
  prismaMocks.reportFindFirst.mockResolvedValue({ createdAt: new Date('2026-12-01T00:00:00Z') });
  prismaMocks.outboxCount.mockResolvedValueOnce(3).mockResolvedValueOnce(500);
  prismaMocks.outboxFindFirst
    .mockResolvedValueOnce({ createdAt: new Date('2026-12-02T00:00:00Z') })
    .mockResolvedValueOnce({ status: 'SENT', createdAt: new Date('2026-12-06T00:00:00Z'), sentAt: new Date('2026-12-06T00:01:00Z') })
    .mockResolvedValueOnce({ sentAt: new Date('2026-12-06T00:01:00Z') });
  prismaMocks.complaintCount.mockResolvedValue(1);
  prismaMocks.bounceCount.mockResolvedValue(10);
}

describe('opsSnapshot', () => {
  beforeEach(() => {
    queueSnapshot();
  });

  it('returns every signal and computes rates', async () => {
    const { opsSnapshot } = await loadOps();
    const snapshot = await opsSnapshot();
    expect(snapshot).toMatchObject({
      pendingReports: 5,
      overdueReports: 2,
      urgentReports: 1,
      failedOutbox: 3,
      sent24h: 500,
      complaints24h: 1,
      bounces24h: 10,
      canaryLatestStatus: 'SENT',
    });
    expect(snapshot.complaintRate).toBe(0.002);
    expect(snapshot.bounceRate).toBe(0.02);
    expect(snapshot.oldestPendingReportAt).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(snapshot.oldestFailedOutboxAt).toEqual(new Date('2026-12-02T00:00:00Z'));
    expect(snapshot.canaryLatestSentAt).toEqual(new Date('2026-12-06T00:01:00Z'));
  });

  it('handles an empty database without dividing by zero', async () => {
    prismaMocks.reportCount.mockReset().mockResolvedValue(0);
    prismaMocks.reportFindFirst.mockReset().mockResolvedValue(null);
    prismaMocks.outboxCount.mockReset().mockResolvedValue(0);
    prismaMocks.outboxFindFirst.mockReset().mockResolvedValue(null);
    prismaMocks.complaintCount.mockReset().mockResolvedValue(0);
    prismaMocks.bounceCount.mockReset().mockResolvedValue(0);
    const { opsSnapshot } = await loadOps();
    await expect(opsSnapshot()).resolves.toMatchObject({
      complaintRate: 0,
      bounceRate: 0,
      oldestPendingReportAt: null,
      oldestFailedOutboxAt: null,
      canaryLatestStatus: null,
      canaryLatestSentAt: null,
    });
  });
});

describe('readOpsSnapshot', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    queueSnapshot();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('single-flights concurrent reads', async () => {
    let release!: (value: unknown) => void;
    const deferred = new Promise((resolve) => (release = resolve));
    prismaMocks.reportCount.mockReset();
    prismaMocks.reportCount.mockReturnValue(deferred as any);
    prismaMocks.reportFindFirst.mockResolvedValue(null);
    prismaMocks.outboxCount.mockResolvedValue(0);
    prismaMocks.outboxFindFirst.mockResolvedValue(null);
    prismaMocks.complaintCount.mockResolvedValue(0);
    prismaMocks.bounceCount.mockResolvedValue(0);

    const { readOpsSnapshot } = await loadOps();
    const first = readOpsSnapshot();
    const second = readOpsSnapshot();
    await vi.advanceTimersByTimeAsync(0);
    // One snapshot issues three report.count queries; a second read must not
    // issue another three.
    expect(prismaMocks.reportCount).toHaveBeenCalledTimes(3);
    release(0);
    await vi.advanceTimersByTimeAsync(0);
    await expect(first).resolves.toMatchObject({ pendingReports: 0 });
    await expect(second).resolves.toMatchObject({ pendingReports: 0 });
  });

  it('returns null when the deadline expires, then retries after the stale window', async () => {
    prismaMocks.reportCount.mockReset();
    prismaMocks.reportCount.mockImplementation(() => new Promise(() => undefined) as any);
    const { readOpsSnapshot } = await loadOps();
    const pending = readOpsSnapshot();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toBeNull();

    prismaMocks.reportCount.mockReset().mockResolvedValue(1);
    prismaMocks.reportFindFirst.mockResolvedValue(null);
    prismaMocks.outboxCount.mockResolvedValue(0);
    prismaMocks.outboxFindFirst.mockResolvedValue(null);
    prismaMocks.complaintCount.mockResolvedValue(0);
    prismaMocks.bounceCount.mockResolvedValue(0);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(readOpsSnapshot()).resolves.toMatchObject({ pendingReports: 1 });
  });

  it('keeps a fresh snapshot when the abandoned one resolves late', async () => {
    let releaseFirst!: (value: unknown) => void;
    let releaseSecond!: (value: unknown) => void;
    const firstQuery = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const secondQuery = new Promise((resolve) => {
      releaseSecond = resolve;
    });
    prismaMocks.reportCount.mockReset().mockReturnValue(firstQuery as any);
    prismaMocks.reportFindFirst.mockResolvedValue(null);
    prismaMocks.outboxCount.mockResolvedValue(0);
    prismaMocks.outboxFindFirst.mockResolvedValue(null);
    prismaMocks.complaintCount.mockResolvedValue(0);
    prismaMocks.bounceCount.mockResolvedValue(0);

    const { readOpsSnapshot, SNAPSHOT_STALE_MS } = await loadOps();
    const first = readOpsSnapshot();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_STALE_MS);

    prismaMocks.reportCount.mockReset().mockReturnValue(secondQuery as any);
    const second = readOpsSnapshot();
    expect(prismaMocks.reportCount).toHaveBeenCalledTimes(3);

    releaseFirst(0);
    await vi.advanceTimersByTimeAsync(0);
    const third = readOpsSnapshot();
    // The abandoned snapshot settling must not evict the replacement, so the
    // third read reuses it instead of issuing another three queries.
    expect(prismaMocks.reportCount).toHaveBeenCalledTimes(3);

    releaseSecond(1);
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toMatchObject({ pendingReports: 1 });
    await expect(third).resolves.toMatchObject({ pendingReports: 1 });
  });

  it('turns a rejected snapshot into null', async () => {
    prismaMocks.reportCount.mockReset().mockRejectedValue(new Error('db down'));
    const { readOpsSnapshot } = await loadOps();
    await expect(readOpsSnapshot()).resolves.toBeNull();
  });
});
