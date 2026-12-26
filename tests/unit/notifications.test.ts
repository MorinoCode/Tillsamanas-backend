import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  eventCount: vi.fn(),
  emailDeleteMany: vi.fn(),
  txFindEvent: vi.fn(),
  txFindAttendees: vi.fn(),
  txFindRecentNotifications: vi.fn(),
  txCreateNotification: vi.fn(),
}));
const socket = vi.hoisted(() => ({ getSocketIO: vi.fn() }));
const outbox = vi.hoisted(() => ({ enqueueEmail: vi.fn() }));
const templates = vi.hoisted(() => ({
  eventCancelledEmail: vi.fn(),
  eventUpdatedEmail: vi.fn(),
}));
const audit = vi.hoisted(() => ({ recordSecurityEvent: vi.fn() }));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    $transaction: prismaMocks.transaction,
    event: { count: prismaMocks.eventCount },
    emailOutbox: { deleteMany: prismaMocks.emailDeleteMany },
  },
}));
vi.mock('../../src/modules/chat/chat.gateway', () => ({ getSocketIO: socket.getSocketIO }));
vi.mock('../../src/services/emailOutbox', () => ({ enqueueEmail: outbox.enqueueEmail }));
vi.mock('../../src/services/emailTemplates', () => ({
  eventCancelledEmail: templates.eventCancelledEmail,
  eventUpdatedEmail: templates.eventUpdatedEmail,
}));

import { notifyEventAttendees } from '../../src/services/notifications';

const attendee = {
  id: 'u2',
  email: 'guest@example.test',
  locale: 'sv',
  emailNotifications: true,
  deletedAt: null,
};

const event = {
  id: 'event-1',
  title: 'Fika',
  startsAt: new Date('2026-12-12T14:00:00Z'),
  venue: 'Kafé Kaka',
  privateVenue: 'Storgatan 12',
  city: 'Stockholm',
  hostId: 'host-1',
  updatedAt: new Date('2026-12-06T12:00:00Z'),
  cancelledReason: 'Too few guests',
};

describe('notifyEventAttendees', () => {
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));

  beforeEach(() => {
    socket.getSocketIO.mockReturnValue({ to });
    prismaMocks.transaction.mockImplementation(async (fn: any) =>
      fn({
        $queryRaw: vi.fn().mockResolvedValue([{ locked: '1' }]),
        event: { findUnique: prismaMocks.txFindEvent },
        eventAttendee: { findMany: prismaMocks.txFindAttendees },
        notification: {
          findMany: prismaMocks.txFindRecentNotifications,
          create: prismaMocks.txCreateNotification,
        },
      })
    );
    prismaMocks.txFindEvent.mockResolvedValue({ hiddenAt: null });
    prismaMocks.txFindAttendees.mockResolvedValue([{ user: attendee }]);
    prismaMocks.txFindRecentNotifications.mockResolvedValue([]);
    prismaMocks.txCreateNotification.mockResolvedValue({
      id: 'notice-1',
      type: 'EVENT_CANCELLED',
      data: '{}',
      createdAt: new Date('2026-12-06T12:01:00Z'),
    });
    prismaMocks.eventCount.mockResolvedValue(1);
    prismaMocks.emailDeleteMany.mockResolvedValue({ count: 1 });
    outbox.enqueueEmail.mockResolvedValue({ id: 'mail-1' });
    templates.eventCancelledEmail.mockReturnValue({ subject: 'Cancelled', text: 'Cancelled body' });
    templates.eventUpdatedEmail.mockReturnValue({ subject: 'Updated', text: 'Updated body' });
  });

  it('does nothing when the event is gone or hidden', async () => {
    prismaMocks.txFindEvent.mockResolvedValueOnce(null);
    await notifyEventAttendees(event, 'EVENT_CANCELLED');
    expect(prismaMocks.txCreateNotification).not.toHaveBeenCalled();

    prismaMocks.txFindEvent.mockResolvedValueOnce({ hiddenAt: new Date() });
    await notifyEventAttendees(event, 'EVENT_CANCELLED');
    expect(prismaMocks.txCreateNotification).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('creates one durable notice, emits title-free frames and queues email', async () => {
    await notifyEventAttendees(event, 'EVENT_CANCELLED', [], 'Host cancelled');

    expect(prismaMocks.txCreateNotification.mock.calls[0][0].data).toMatchObject({
      userId: 'u2',
      type: 'EVENT_CANCELLED',
    });
    expect(prismaMocks.txFindAttendees).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          eventId: 'event-1',
          userId: { not: 'host-1' },
          status: 'APPROVED',
          user: {
            blocksMade: { none: { blockedId: 'host-1' } },
            blocksReceived: { none: { blockerId: 'host-1' } },
          },
        },
      })
    );
    expect(emit).toHaveBeenCalledWith('event_notification', {
      id: 'notice-1',
      type: 'EVENT_CANCELLED',
      createdAt: '2026-12-06T12:01:00.000Z',
    });
    expect(emit).toHaveBeenCalledWith('event_changed', {
      eventId: 'event-1',
      kind: 'EVENT_CANCELLED',
    });
    expect(templates.eventCancelledEmail).toHaveBeenCalledWith(
      'sv',
      'Fika',
      expect.any(String),
      'Host cancelled'
    );
    expect(outbox.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'guest@example.test',
        kind: 'event_cancelled',
        locale: 'sv',
        dedupeKey: 'event_cancelled:event-1:u2:1796558400000',
      })
    );
    expect(prismaMocks.emailDeleteMany).toHaveBeenCalled();
  });

  it('uses the stored cancellation reason and the default locale', async () => {
    prismaMocks.txFindAttendees.mockResolvedValue([
      { user: { ...attendee, locale: 'de', emailNotifications: true } },
    ]);
    await notifyEventAttendees(event, 'EVENT_CANCELLED');
    expect(templates.eventCancelledEmail).toHaveBeenCalledWith(
      'fa',
      'Fika',
      expect.any(String),
      'Too few guests'
    );
  });

  it('uses the update template with the private venue for authorised mail', async () => {
    await notifyEventAttendees(
      event,
      'EVENT_UPDATED',
      [{ label: 'time', from: '14:00', to: '15:00' }] as never
    );
    expect(templates.eventUpdatedEmail).toHaveBeenCalledWith(
      'sv',
      'Fika',
      [{ label: 'time', from: '14:00', to: '15:00' }],
      expect.any(String),
      'Storgatan 12, Stockholm'
    );
    expect(outbox.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'event_updated', dedupeKey: expect.stringContaining('event_updated') })
    );
  });

  it('suppresses repeated update notices for an attendee inside the cooldown window', async () => {
    prismaMocks.txFindRecentNotifications.mockResolvedValue([{ userId: 'u2' }]);
    await notifyEventAttendees(
      event,
      'EVENT_UPDATED',
      [{ label: 'title', from: 'Old', to: 'New' }] as never
    );

    expect(prismaMocks.txFindRecentNotifications).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: 'EVENT_UPDATED',
          data: { contains: '"eventId":"event-1"' },
          createdAt: { gte: expect.any(Date) },
        }),
        select: { userId: true },
      })
    );
    expect(prismaMocks.txCreateNotification).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(outbox.enqueueEmail).not.toHaveBeenCalled();
  });

  it('skips deleted users and members who opted out of email', async () => {
    prismaMocks.txFindAttendees.mockResolvedValue([
      { user: { ...attendee, id: 'deleted', deletedAt: new Date() } },
      { user: { ...attendee, id: 'quiet', emailNotifications: false } },
      { user: { ...attendee, id: 'no-address', email: null } },
    ]);
    await notifyEventAttendees(event, 'EVENT_CANCELLED');
    expect(emit).toHaveBeenCalledTimes(4);
    expect(outbox.enqueueEmail).not.toHaveBeenCalled();
  });

  it('keeps the durable notice when queueing the email fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    outbox.enqueueEmail.mockRejectedValue(new Error('mail down'));
    await expect(notifyEventAttendees(event, 'EVENT_CANCELLED')).resolves.toBeUndefined();
    expect(emit).toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('deletes a queued copy when the event was hidden after the queue call', async () => {
    prismaMocks.eventCount.mockResolvedValue(1);
    await notifyEventAttendees(event, 'EVENT_CANCELLED');
    expect(prismaMocks.emailDeleteMany).toHaveBeenCalledWith({
      where: {
        dedupeKey: 'event_cancelled:event-1:u2:1796558400000',
        status: { in: ['PENDING', 'SENDING', 'FAILED'] },
      },
    });
  });

  it('works without a socket server', async () => {
    socket.getSocketIO.mockReturnValue(null);
    await expect(notifyEventAttendees(event, 'EVENT_CANCELLED')).resolves.toBeUndefined();
    expect(prismaMocks.txCreateNotification).toHaveBeenCalled();
  });
});
