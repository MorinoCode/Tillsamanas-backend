import { beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  enqueueEmail: vi.fn(),
  kickEmailOutbox: vi.fn(),
  sendPushToUser: vi.fn(async () => ({ attempted: 0, delivered: 0 })),
  captureBackgroundError: vi.fn(),
}));

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));
vi.mock('../../src/services/emailOutbox', () => ({
  enqueueEmail: boundary.enqueueEmail,
  kickEmailOutbox: boundary.kickEmailOutbox,
}));
vi.mock('../../src/services/pushNotifications', () => ({
  sendPushToUser: boundary.sendPushToUser,
}));
vi.mock('../../src/services/errorTracking', () => ({
  captureBackgroundError: boundary.captureBackgroundError,
}));

import { resetServiceDb, serviceDb } from './support/db';
import { deliverRsvpNotice } from '../../src/services/rsvpNotices';

const member = { email: 'host@example.test', locale: 'en', emailNotifications: true, deletedAt: null };
const event = { startsAt: new Date('2027-01-15T18:00:00Z'), hiddenAt: null, cancelledAt: null };

function notice(type: string, data: Record<string, unknown> = {}) {
  return { id: 'n1', type, data: JSON.stringify({ eventId: 'e1', eventTitle: 'Fika', ...data }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetServiceDb();
  serviceDb.event.findUnique.mockResolvedValue(event);
  serviceDb.user.findUnique.mockResolvedValue(member);
});

describe('deliverRsvpNotice', () => {
  it('tells the host who asked, by email and push', async () => {
    await deliverRsvpNotice(
      'host',
      notice('EVENT_RSVP_REQUESTED', { requesterId: 'u2', requesterName: 'Sara' })
    );

    const [mail, options] = boundary.enqueueEmail.mock.calls[0];
    expect(mail).toMatchObject({
      to: 'host@example.test',
      subject: 'Sara wants to join “Fika”',
      kind: 'event_rsvp',
      userId: 'host',
      dedupeKey: 'event-rsvp:e1:u2:n1',
    });
    expect(mail.text).toContain('/en/my-events?event=e1');
    expect(mail.text).toContain('7:00 PM');
    expect(options.client).toBeDefined();
    expect(boundary.kickEmailOutbox).toHaveBeenCalled();
    expect(boundary.sendPushToUser).toHaveBeenCalledWith('host', {
      title: 'Tillsamanas',
      body: 'Sara wants to join “Fika”',
      url: '/en/my-events?event=e1',
    });
  });

  it.each([
    ['fa', 'EVENT_RSVP_APPROVED', 'تأیید شد'],
    ['sv', 'EVENT_RSVP_REJECTED', 'godkändes inte'],
    ['en', 'EVENT_WAITLIST_PROMOTED', 'A place opened up'],
  ])('writes the answer in %s for %s', async (locale, type, expected) => {
    serviceDb.user.findUnique.mockResolvedValue({ ...member, locale });
    await deliverRsvpNotice('u2', notice(type, { reason: 'Bring a mug' }));
    const [mail] = boundary.enqueueEmail.mock.calls[0];
    expect(mail.subject).toContain(expected);
    expect(mail.text).toContain('Bring a mug');
    expect(mail.dedupeKey).toBe('event-rsvp:e1:u2:n1');
  });

  it('keeps the push but sends no mail once the member turned email off', async () => {
    serviceDb.user.findUnique.mockResolvedValue({ ...member, emailNotifications: false });
    await deliverRsvpNotice('u2', notice('EVENT_RSVP_APPROVED'));
    expect(boundary.enqueueEmail).not.toHaveBeenCalled();
    expect(boundary.sendPushToUser).toHaveBeenCalled();
  });

  it.each([
    ['a hidden event', { ...event, hiddenAt: new Date() }, member],
    ['a cancelled event', { ...event, cancelledAt: new Date() }, member],
    ['a deleted event', null, member],
    ['an erased member', event, { ...member, deletedAt: new Date() }],
  ])('stays silent for %s', async (_case, eventRow, userRow) => {
    serviceDb.event.findUnique.mockResolvedValue(eventRow);
    serviceDb.user.findUnique.mockResolvedValue(userRow);
    await deliverRsvpNotice('u2', notice('EVENT_RSVP_APPROVED'));
    expect(boundary.enqueueEmail).not.toHaveBeenCalled();
    expect(boundary.sendPushToUser).not.toHaveBeenCalled();
  });

  it('ignores other notices and never throws into the request', async () => {
    await deliverRsvpNotice('u2', notice('EVENT_CANCELLED'));
    expect(serviceDb.event.findUnique).not.toHaveBeenCalled();

    serviceDb.$transaction.mockRejectedValueOnce(new Error('db down'));
    await expect(deliverRsvpNotice('u2', notice('EVENT_RSVP_APPROVED'))).resolves.toBeUndefined();
    expect(boundary.captureBackgroundError).toHaveBeenCalled();
  });
});
