import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));

const boundary = vi.hoisted(() => ({ cancelEventAndNotify: vi.fn() }));
vi.mock('../../src/services/eventLifecycle', () => ({
  cancelEventAndNotify: boundary.cancelEventAndNotify,
}));

import { resetServiceDb, serviceDb } from './support/db';
import { cancelUpcomingEventsForHost } from '../../src/services/accountDeletion';

beforeEach(() => {
  resetServiceDb();
  boundary.cancelEventAndNotify.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('cancelUpcomingEventsForHost', () => {
  it('uses the shared cancellation path and counts only durable cancellations', async () => {
    serviceDb.event.findMany.mockResolvedValue([{ id: 'e-null' }, { id: 'e-hidden' }, { id: 'e-warning' }, { id: 'e-ok' }]);
    boundary.cancelEventAndNotify
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ hidden: true })
      .mockResolvedValueOnce({
        event: { id: 'e-warning' },
        alreadyCancelled: false,
        notificationWarning: true,
      })
      .mockResolvedValueOnce({
        event: { id: 'e-ok' },
        alreadyCancelled: false,
        notificationWarning: false,
      });

    await expect(cancelUpcomingEventsForHost('host-1')).resolves.toBe(2);

    expect(serviceDb.event.findMany).toHaveBeenCalledWith({
      where: {
        hostId: 'host-1',
        cancelledAt: null,
        startsAt: { gt: expect.any(Date) },
      },
      select: { id: true },
    });
    expect(boundary.cancelEventAndNotify.mock.calls.map(([id]) => id)).toEqual([
      'e-null',
      'e-hidden',
      'e-warning',
      'e-ok',
    ]);
    expect(console.error).toHaveBeenCalledWith(
      '[account] hosted event e-null disappeared before cancellation'
    );
    expect(console.error).toHaveBeenCalledWith(
      '[account] cancellation notice incomplete for event e-warning'
    );
  });

  it('returns zero without calling the cancellation path when nothing is upcoming', async () => {
    serviceDb.event.findMany.mockResolvedValue([]);
    await expect(cancelUpcomingEventsForHost('host-1')).resolves.toBe(0);
    expect(boundary.cancelEventAndNotify).not.toHaveBeenCalled();
  });
});
