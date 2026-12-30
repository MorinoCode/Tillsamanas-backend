import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, resetPrisma } from '../controllers/support/prisma';

vi.mock('../../src/db/prisma', async () => {
  const support = await import('../controllers/support/prisma');
  return { prisma: support.prismaMock };
});
vi.mock('../../src/modules/chat/chat.gateway', () => ({
  getSocketIO: () => null,
}));

import { isBlockedPair } from '../../src/modules/events/events.shared';
import { readHandlers } from '../../src/modules/events/events.read';
import { createDueEventReminders } from '../../src/services/emailOutbox';
import { notifyEventAttendees } from '../../src/services/notifications';
import { followMethods } from '../../src/modules/users/users.follows';
import { discoveryMethods } from '../../src/modules/users/users.discovery.controller';
import { MAX_NEARBY_OFFSET } from '../../src/modules/users/users.shared';

function makeRes() {
  const res: any = { statusCode: 200, body: null };
  res.setHeader = vi.fn();
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  return res;
}

describe('database query & N+1 optimizations', () => {
  beforeEach(() => {
    resetPrisma();
    vi.clearAllMocks();
  });

  it('short-circuits isBlockedPair for identical user ids without querying the database', async () => {
    await expect(isBlockedPair('u1', 'u1')).resolves.toBe(false);
    expect(prismaMock.block.count).not.toHaveBeenCalled();
  });

  it('omits the attendees + user join on anonymous GET /events/:id reads', async () => {
    prismaMock.event.findUnique.mockResolvedValue({
      id: 'e1',
      title: 'Fika',
      persianTitle: null,
      category: 'CAFE',
      startsAt: new Date('2027-01-10T14:00:00Z'),
      endsAt: null,
      city: 'Stockholm',
      venue: 'Södermalm',
      priceSEK: 0,
      isFree: true,
      imageUrl: '/img.webp',
      spotsLeft: 20,
      description: 'Welcome',
      createdAt: new Date('2026-12-01T10:00:00Z'),
      updatedAt: new Date('2026-12-01T10:00:00Z'),
      cancelledAt: null,
      cancelledReason: null,
      hiddenAt: null,
      isDemo: false,
      hostId: 'h1',
      joinPolicy: 'OPEN',
      publicArea: 'Södermalm',
      privateVenue: null,
      privateVenueHistory: [],
      privateDetails: null,
      swishNumber: null,
      swishRecipient: null,
      latitude: 59.31,
      longitude: 18.07,
      host: { name: 'Host', avatarUrl: '/a.webp', isVerified: true, deletedAt: null },
      _count: { attendees: 12 },
    });

    const res = makeRes();
    await readHandlers.getEventById({ params: { id: 'e1' } } as any, res, vi.fn());

    expect(res.statusCode).toBe(200);
    const call = prismaMock.event.findUnique.mock.calls[0][0];
    expect(call.select.attendees).toBeUndefined();
    expect(res.body.data.attendeeCount).toBe(12);
  });

  it('batches reminder inserts into one createMany call across multiple attendees', async () => {
    const startsAt = new Date('2027-01-11T14:00:00Z');
    prismaMock.event.findMany.mockResolvedValue([
      {
        id: 'e1',
        title: 'Nowruz',
        startsAt,
        hostId: 'h1',
        venue: 'City Hall',
        privateVenue: null,
        privateVenueHistory: [],
        city: 'Stockholm',
        attendees: [
          {
            user: {
              id: 'u1',
              email: 'a@example.test',
              locale: 'fa',
              emailNotifications: true,
              eventReminders: true,
              deletedAt: null,
            },
          },
          {
            user: {
              id: 'u2',
              email: 'b@example.test',
              locale: 'sv',
              emailNotifications: true,
              eventReminders: true,
              deletedAt: null,
            },
          },
        ],
      },
    ]);
    prismaMock.block.findMany.mockResolvedValue([]);
    prismaMock.emailOutbox.createMany.mockResolvedValue({ count: 2 });
    prismaMock.emailOutbox.findMany.mockResolvedValue([]);

    const queued = await createDueEventReminders(new Date('2027-01-10T14:00:00Z'));
    expect(queued).toBe(2);
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.emailOutbox.createMany.mock.calls[0][0].data).toHaveLength(2);
  });

  it('checks event hidden state only once after queueing emails for multiple attendees', async () => {
    const attendeeA = {
      id: 'u1',
      email: 'a@example.test',
      locale: 'sv',
      emailNotifications: true,
      deletedAt: null,
    };
    const attendeeB = {
      id: 'u2',
      email: 'b@example.test',
      locale: 'en',
      emailNotifications: true,
      deletedAt: null,
    };
    prismaMock.event.findUnique.mockResolvedValue({ hiddenAt: null });
    prismaMock.eventAttendee.findMany.mockResolvedValue([
      { user: attendeeA },
      { user: attendeeB },
    ]);
    prismaMock.notification.create
      .mockResolvedValueOnce({
        id: 'n1',
        type: 'EVENT_CANCELLED',
        data: '{}',
        createdAt: new Date(),
      })
      .mockResolvedValueOnce({
        id: 'n2',
        type: 'EVENT_CANCELLED',
        data: '{}',
        createdAt: new Date(),
      });
    prismaMock.emailOutbox.createMany.mockResolvedValue({ count: 1 });
    prismaMock.emailOutbox.findMany.mockResolvedValue([]);
    prismaMock.event.count.mockResolvedValue(1);
    prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 2 });

    await notifyEventAttendees(
      {
        id: 'e1',
        title: 'Fika',
        startsAt: new Date('2027-01-11T14:00:00Z'),
        venue: 'Kafé',
        city: 'Stockholm',
        hostId: 'h1',
        updatedAt: new Date('2027-01-01T10:00:00Z'),
      },
      'EVENT_CANCELLED'
    );

    expect(prismaMock.event.count).toHaveBeenCalledTimes(1);
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.emailOutbox.deleteMany.mock.calls[0][0].where.dedupeKey).toEqual({
      in: expect.arrayContaining([
        expect.stringContaining('event_cancelled:e1:u1:'),
        expect.stringContaining('event_cancelled:e1:u2:'),
      ]),
    });
  });

  it('bounds listFollowing queries with keyset pagination and clamps extreme getNearby offsets', async () => {
    prismaMock.hostFollow.findMany.mockResolvedValue([]);
    const resFollow = makeRes();
    await followMethods.listFollowing({ user: { id: 'u1' } } as any, resFollow, vi.fn());
    expect(prismaMock.hostFollow.findMany.mock.calls[0][0].take).toBe(101);

    prismaMock.user.findUnique.mockResolvedValue({
      latitude: 59.33,
      longitude: 18.06,
      email: 'u1@example.com',
    });
    prismaMock.block.findMany.mockResolvedValue([]);
    prismaMock.user.findMany.mockResolvedValue([]);
    const resNearby = makeRes();
    await discoveryMethods.getNearby(
      { user: { id: 'u1' }, query: { offset: '9999999' } } as any,
      resNearby,
      vi.fn()
    );
    expect(resNearby.body.offset).toBe(MAX_NEARBY_OFFSET);
  });
});
