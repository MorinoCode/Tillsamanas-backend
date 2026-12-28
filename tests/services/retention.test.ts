import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));

import { config } from '../../src/config';
import { resetServiceDb, serviceDb } from './support/db';

function resetDb(): void {
  vi.clearAllMocks();
  resetServiceDb();
  for (const name of ['session', 'authToken', 'notification', 'emailOutbox'] as const) {
    const delegate = serviceDb[name];
    delegate.count.mockResolvedValue(0);
    delegate.deleteMany.mockResolvedValue({ count: 0 });
  }
  serviceDb.eventChatMessage.count.mockResolvedValue(0);
  serviceDb.eventChatMessage.updateMany.mockResolvedValue({ count: 0 });
}

async function loadRetention() {
  vi.resetModules();
  return import('../../src/services/retention');
}

describe('retention', () => {
  beforeEach(resetDb);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes the configured windows and rejects unsafe overrides', async () => {
    const { retentionWindows, runRetention } = await loadRetention();
    expect(retentionWindows()).toEqual(config.retention.windows);

    await expect(runRetention({ force: true, windows: { sessionDays: 0 } })).rejects.toThrow(
      'Retention window sessionDays must be a whole number from 1 to 3650 days.'
    );
    await expect(runRetention({ force: true, windows: { sentEmailDays: 1.5 } })).rejects.toThrow(
      'Retention window sentEmailDays must be a whole number from 1 to 3650 days.'
    );
    await expect(runRetention({ force: true, windows: { failedEmailDays: 3651 } })).rejects.toThrow(
      'Retention window failedEmailDays must be a whole number from 1 to 3650 days.'
    );
    await expect(
      runRetention({
        force: true,
        windows: { readNotificationDays: 30, unreadNotificationDays: 7 },
      })
    ).rejects.toThrow(
      'The unread notification window cannot be shorter than the read notification window.'
    );
    expect(serviceDb.$transaction).not.toHaveBeenCalled();
  });

  it('counts every class in dry-run mode and logs the summary', async () => {
    serviceDb.session.count.mockResolvedValue(2);
    serviceDb.authToken.count.mockResolvedValue(3);
    serviceDb.notification.count.mockResolvedValueOnce(4).mockResolvedValueOnce(5);
    serviceDb.emailOutbox.count.mockResolvedValueOnce(6).mockResolvedValueOnce(7);
    serviceDb.eventChatMessage.count.mockResolvedValue(8);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { runRetention } = await loadRetention();
    const now = Date.parse('2026-12-06T12:00:00Z');

    const report = await runRetention({
      force: true,
      dryRun: true,
      now,
      windows: { readNotificationDays: 2, unreadNotificationDays: 3 },
    });

    expect(report).toMatchObject({
      startedAt: new Date(now).toISOString(),
      dryRun: true,
      skipped: null,
      counts: {
        sessions: 2,
        authTokens: 3,
        readNotifications: 4,
        unreadNotifications: 5,
        sentEmail: 6,
        failedEmail: 7,
        deletedEventMessages: 8,
      },
      total: 35,
    });
    expect(report.finishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(info).toHaveBeenCalledWith(
      '[retention] dry-run total=35 sessions=2 authTokens=3 readNotifications=4 unreadNotifications=5 sentEmail=6 failedEmail=7 deletedEventMessages=8'
    );
    expect(serviceDb.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 120_000,
      maxWait: 10_000,
    });
    expect(serviceDb.session.deleteMany).not.toHaveBeenCalled();
    const where = serviceDb.session.count.mock.calls[0][0].where;
    expect(where.OR[0].revokedAt.lt).toBeInstanceOf(Date);
    expect(where.OR[1]).toMatchObject({ revokedAt: null });
  });

  it('deletes every class in a live run and logs the pruned counts', async () => {
    serviceDb.session.deleteMany.mockResolvedValue({ count: 1 });
    serviceDb.authToken.deleteMany.mockResolvedValue({ count: 2 });
    serviceDb.notification.deleteMany
      .mockResolvedValueOnce({ count: 3 })
      .mockResolvedValueOnce({ count: 4 });
    serviceDb.emailOutbox.deleteMany
      .mockResolvedValueOnce({ count: 5 })
      .mockResolvedValueOnce({ count: 6 });
    serviceDb.eventChatMessage.updateMany.mockResolvedValue({ count: 7 });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { runRetention } = await loadRetention();

    const report = await runRetention({ force: true, dryRun: false });

    expect(report).toMatchObject({ skipped: null, total: 28, dryRun: false });
    expect(info).toHaveBeenCalledWith(
      '[retention] pruned total=28 sessions=1 authTokens=2 readNotifications=3 unreadNotifications=4 sentEmail=5 failedEmail=6 deletedEventMessages=7'
    );
    const [blanked] = serviceDb.eventChatMessage.updateMany.mock.calls[0];
    expect(blanked).toMatchObject({
      where: { deletedAt: { lt: expect.any(Date) }, text: { not: '' } },
      data: { text: '' },
    });
    const sentWhere = serviceDb.emailOutbox.deleteMany.mock.calls[0][0].where;
    expect(sentWhere).toMatchObject({ status: 'SENT' });
    expect(sentWhere.OR[1]).toMatchObject({ sentAt: null });
    const failedWhere = serviceDb.emailOutbox.deleteMany.mock.calls[1][0].where;
    expect(failedWhere).toMatchObject({ status: 'FAILED' });
  });

  it('does not log a live run that pruned nothing, and honours quiet mode', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { runRetention } = await loadRetention();

    await expect(runRetention({ force: true, dryRun: false })).resolves.toMatchObject({
      total: 0,
    });
    expect(info).not.toHaveBeenCalled();

    await expect(
      runRetention({ force: true, dryRun: true, quiet: true })
    ).resolves.toMatchObject({ total: 0 });
    expect(info).not.toHaveBeenCalled();
  });

  it('logs a zero-total dry run without a misleading summary', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { runRetention } = await loadRetention();

    await expect(
      runRetention({ force: true, dryRun: true, quiet: false })
    ).resolves.toMatchObject({ total: 0 });

    expect(info).toHaveBeenCalledWith('[retention] dry-run total=0');
  });

  it('skips a locked replica without starting the interval clock', async () => {
    serviceDb.$queryRaw.mockResolvedValue([{ locked: false }]);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { runRetention } = await loadRetention();

    const locked = await runRetention({ dryRun: true, quiet: false });
    expect(locked).toMatchObject({ skipped: 'locked', total: 0 });
    expect(info).toHaveBeenCalledWith(
      '[retention] skipped: another replica holds the advisory lock'
    );

    serviceDb.$queryRaw.mockResolvedValue([{ locked: true }]);
    const retry = await runRetention({ dryRun: true, quiet: true });
    expect(retry.skipped).toBeNull();
    expect(serviceDb.$transaction).toHaveBeenCalledTimes(2);
  });

  it('runs at most once a day per process unless forced', async () => {
    const { runRetention } = await loadRetention();
    const now = Date.parse('2026-12-06T12:00:00Z');

    const first = await runRetention({ force: true, dryRun: true, quiet: true, now });
    const second = await runRetention({ dryRun: true, quiet: true, now: now + 1 });
    expect(first.skipped).toBeNull();
    expect(second).toMatchObject({ skipped: 'interval', total: 0 });
    expect(serviceDb.$transaction).toHaveBeenCalledTimes(1);
  });
});
