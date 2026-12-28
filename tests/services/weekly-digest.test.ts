import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));
vi.mock('../../src/services/emailOutbox', () => ({ kickEmailOutbox: vi.fn() }));

import { resetServiceDb, serviceDb } from './support/db';

// Thursday 14 January 2027, 10:30 in Stockholm.
const THURSDAY = new Date('2027-01-14T09:30:00Z');

function event(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Event ${id}`,
    persianTitle: `رویداد ${id}`,
    category: 'FIKA',
    startsAt: new Date('2027-01-16T18:00:00Z'),
    city: 'Stockholm',
    venue: 'Park',
    publicArea: 'Park',
    privateVenue: null,
    privateVenueHistory: [],
    hostId: 'host',
    spotsLeft: null,
    _count: { attendees: 0 },
    ...overrides,
  };
}

function member(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    email: `${id}@example.test`,
    locale: 'en',
    city: 'Stockholm',
    interests: '[]',
    ...overrides,
  };
}

/** A fresh module, because a finished week is remembered per process. */
async function digests() {
  vi.resetModules();
  return import('../../src/services/weeklyDigest');
}

const queued = () => serviceDb.emailOutbox.createMany.mock.calls.flatMap((call: any) => call[0].data);

beforeEach(() => {
  vi.clearAllMocks();
  resetServiceDb();
  serviceDb.event.findMany.mockResolvedValue([event('e1')]);
  serviceDb.user.findMany.mockResolvedValue([member('u1')]);
  serviceDb.block.findMany.mockResolvedValue([]);
  serviceDb.eventAttendee.findMany.mockResolvedValue([]);
  serviceDb.emailOutbox.createMany.mockResolvedValue({ count: 1 });
});

describe('weekly digest', () => {
  it.each([
    ['Wednesday', '2027-01-13T12:00:00Z'],
    ['Thursday before ten', '2027-01-14T08:59:00Z'],
    ['Thursday night', '2027-01-14T20:00:00Z'],
  ])('sends nothing on %s', async (_when, now) => {
    const { createWeeklyDigests } = await digests();
    expect(await createWeeklyDigests(new Date(now))).toBe(0);
    expect(serviceDb.event.findMany).not.toHaveBeenCalled();
  });

  it('mails members who asked for it once a week', async () => {
    const { createWeeklyDigests } = await digests();
    expect(await createWeeklyDigests(THURSDAY)).toBe(1);
    expect(serviceDb.user.findMany.mock.calls[0][0].where).toMatchObject({
      weeklyDigest: true,
      emailNotifications: true,
      isVerified: true,
      isDemo: false,
      deletedAt: null,
      city: { in: ['Stockholm'] },
    });
    expect(serviceDb.event.findMany.mock.calls[0][0].where).toMatchObject({
      hiddenAt: null,
      cancelledAt: null,
      isDemo: false,
      joinPolicy: { not: 'INVITE_ONLY' },
    });
    const [row] = queued();
    expect(row).toMatchObject({
      to: 'u1@example.test',
      kind: 'weekly_digest',
      dedupeKey: 'weekly-digest:2027-01-13:u1',
    });
    expect(row.text).toContain('/en/events/e1');
    expect(row.text).toContain('/en/events?city=Stockholm');

    expect(await createWeeklyDigests(THURSDAY)).toBe(0);
    expect(serviceDb.event.findMany).toHaveBeenCalledTimes(1);
  });

  it('puts events that match the interests first', async () => {
    serviceDb.event.findMany.mockResolvedValue([event('party', { category: 'PARTY' }), event('walk', { category: 'SPORTS' })]);
    serviceDb.user.findMany.mockResolvedValue([member('u1', { interests: '["Nature & Hiking"]' })]);
    const { createWeeklyDigests } = await digests();
    await createWeeklyDigests(THURSDAY);
    const { text } = queued()[0];
    expect(text.indexOf('Event walk')).toBeLessThan(text.indexOf('Event party'));
  });

  it('leaves out full, own, answered, blocked and other-city events, and empty mails', async () => {
    serviceDb.event.findMany.mockResolvedValue([
      event('full', { spotsLeft: 2, _count: { attendees: 2 } }),
      event('own', { hostId: 'u1' }),
      event('answered'),
      event('blocked', { hostId: 'foe' }),
      event('away', { city: 'Malmö' }),
    ]);
    serviceDb.block.findMany.mockResolvedValue([{ blockerId: 'foe', blockedId: 'u1' }]);
    serviceDb.eventAttendee.findMany.mockResolvedValue([{ userId: 'u1', eventId: 'answered' }]);
    const { createWeeklyDigests } = await digests();
    expect(await createWeeklyDigests(THURSDAY)).toBe(0);
    expect(serviceDb.emailOutbox.createMany).not.toHaveBeenCalled();
  });
});
