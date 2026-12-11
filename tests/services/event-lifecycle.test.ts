import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));

const boundary = vi.hoisted(() => ({
  invalidatePublicCache: vi.fn(),
  clearPendingEventReminders: vi.fn(),
  notifyEventAttendees: vi.fn(),
}));

vi.mock('../../src/middlewares/publicCache', () => ({
  invalidatePublicCache: boundary.invalidatePublicCache,
}));
vi.mock('../../src/services/emailOutbox', () => ({
  clearPendingEventReminders: boundary.clearPendingEventReminders,
}));
vi.mock('../../src/services/notifications', () => ({
  notifyEventAttendees: boundary.notifyEventAttendees,
}));

import { resetServiceDb, serviceDb } from './support/db';
import { cancelEventAndNotify } from '../../src/services/eventLifecycle';

const HOST = { name: 'Host', avatarUrl: null, isVerified: true, deletedAt: null };
const EVENT = {
  id: 'event-1',
  title: 'Picnic',
  cancelledAt: null,
  hiddenAt: null,
  host: HOST,
};

beforeEach(() => {
  resetServiceDb();
  boundary.invalidatePublicCache.mockReset().mockResolvedValue(undefined);
  boundary.clearPendingEventReminders.mockReset().mockResolvedValue(undefined);
  boundary.notifyEventAttendees.mockReset().mockResolvedValue(undefined);
  serviceDb.event.findUnique.mockResolvedValue(EVENT);
  serviceDb.event.update.mockResolvedValue({ ...EVENT, cancelledAt: new Date() });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('cancelEventAndNotify', () => {
  it('cancels, clears reminders, notifies attendees and invalidates the public cache', async () => {
    const result = await cancelEventAndNotify('event-1', 'storm');

    expect(result).toMatchObject({
      event: expect.objectContaining({ id: 'event-1' }),
      alreadyCancelled: false,
      notificationWarning: false,
    });
    expect(serviceDb.event.update).toHaveBeenCalledWith({
      where: { id: 'event-1' },
      data: { cancelledAt: expect.any(Date), cancelledReason: 'storm' },
      include: {
        host: { select: { name: true, avatarUrl: true, isVerified: true, deletedAt: true } },
      },
    });
    expect(boundary.invalidatePublicCache).toHaveBeenCalledTimes(1);
    expect(boundary.clearPendingEventReminders).toHaveBeenCalledWith('event-1');
    expect(boundary.notifyEventAttendees).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'event-1' }),
      'EVENT_CANCELLED',
      [],
      'storm'
    );
  });

  it('returns null for an event that vanished before the claim', async () => {
    serviceDb.event.findUnique.mockResolvedValue(null);
    await expect(cancelEventAndNotify('missing')).resolves.toBeNull();
    expect(serviceDb.event.update).not.toHaveBeenCalled();
  });

  it('does not revive a hidden or already cancelled event', async () => {
    serviceDb.event.findUnique.mockResolvedValue({ ...EVENT, hiddenAt: new Date() });
    await expect(cancelEventAndNotify('event-1')).resolves.toEqual({ hidden: true });

    serviceDb.event.findUnique.mockResolvedValue({ ...EVENT, cancelledAt: new Date() });
    await expect(cancelEventAndNotify('event-1')).resolves.toMatchObject({
      event: expect.objectContaining({ id: 'event-1' }),
      alreadyCancelled: true,
    });
    expect(serviceDb.event.update).not.toHaveBeenCalled();
    expect(boundary.clearPendingEventReminders).not.toHaveBeenCalled();
  });

  it('keeps the durable cancellation when reminders and notices both fail', async () => {
    boundary.clearPendingEventReminders.mockRejectedValue(new Error('queue down'));
    boundary.notifyEventAttendees.mockRejectedValue(new Error('socket down'));

    const result = await cancelEventAndNotify('event-1', null);

    expect(result).toMatchObject({
      event: expect.objectContaining({ id: 'event-1' }),
      alreadyCancelled: false,
      notificationWarning: true,
    });
    expect(console.error).toHaveBeenCalledWith(
      '[events] could not clear reminders for cancelled event event-1:',
      'queue down'
    );
    expect(console.error).toHaveBeenCalledWith(
      '[events] cancellation notice failed for event event-1:',
      'socket down'
    );
  });
});
