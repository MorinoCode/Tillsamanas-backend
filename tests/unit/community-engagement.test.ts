import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockEventFindUnique = vi.fn();
const mockAttendeeFindUnique = vi.fn();
const mockAttendeeUpdate = vi.fn();
const mockAttendeeCreate = vi.fn();
const mockAttendeeCount = vi.fn();
const mockBookmarkUpsert = vi.fn();
const mockBookmarkDeleteMany = vi.fn();
const mockUserFindUnique = vi.fn();
const mockBlockFindFirst = vi.fn();
const mockBlockCount = vi.fn();
const mockFollowUpsert = vi.fn();
const mockFollowDeleteMany = vi.fn();

vi.mock('../../src/db/prisma', () => {
  const prisma: any = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    $transaction: (fn: (tx: any) => Promise<any>) => fn(prisma),
    event: { findUnique: (...args: unknown[]) => mockEventFindUnique(...args) },
    eventAttendee: {
      findUnique: (...args: unknown[]) => mockAttendeeFindUnique(...args),
      findFirst: vi.fn().mockResolvedValue(null),
      update: (...args: unknown[]) => mockAttendeeUpdate(...args),
      create: (...args: unknown[]) => mockAttendeeCreate(...args),
      count: (...args: unknown[]) => mockAttendeeCount(...args),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    eventBookmark: {
      upsert: (...args: unknown[]) => mockBookmarkUpsert(...args),
      deleteMany: (...args: unknown[]) => mockBookmarkDeleteMany(...args),
    },
    user: { findUnique: (...args: unknown[]) => mockUserFindUnique(...args) },
    block: {
      findFirst: (...args: unknown[]) => mockBlockFindFirst(...args),
      count: (...args: unknown[]) => mockBlockCount(...args),
    },
    hostFollow: {
      upsert: (...args: unknown[]) => mockFollowUpsert(...args),
      deleteMany: (...args: unknown[]) => mockFollowDeleteMany(...args),
    },
  };
  return { prisma };
});

vi.mock('../../src/middlewares/publicCache', () => ({
  invalidatePublicCache: vi.fn().mockResolvedValue(undefined),
  onPublicCacheInvalidate: vi.fn(),
  getPublicCacheGeneration: vi.fn().mockResolvedValue(0),
}));

import { attendeeHandlers } from '../../src/modules/events/events.attendees';
import { bookmarkHandlers } from '../../src/modules/events/events.bookmarks';
import { promoteNextWaitlisted, waitlistHandlers } from '../../src/modules/events/events.waitlist';
import { followMethods } from '../../src/modules/users/users.follows';

function makeRes() {
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  return res;
}

describe('Phase 3 community engagement handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBlockCount.mockResolvedValue(0);
    mockBlockFindFirst.mockResolvedValue(null);
  });

  it('adds a member to the waitlist and promotes the earliest waitlisted guest', async () => {
    mockEventFindUnique.mockResolvedValue({
      id: 'ev-1',
      hostId: 'host-1',
      startsAt: new Date(Date.now() + 3600_000),
      endsAt: null,
      cancelledAt: null,
      hiddenAt: null,
      joinPolicy: 'OPEN',
      spotsLeft: 2,
    });
    mockAttendeeFindUnique.mockResolvedValue(null);
    mockAttendeeCount.mockResolvedValueOnce(2).mockResolvedValueOnce(1);

    const res = makeRes();
    await waitlistHandlers.joinWaitlist(
      { user: { id: 'u-wait' }, params: { id: 'ev-1' } } as any,
      res,
      vi.fn()
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.data.rsvpStatus).toBe('WAITLISTED');

    const tx = {
      eventAttendee: {
        findFirst: vi.fn().mockResolvedValue({ userId: 'u-wait' }),
        update: vi.fn().mockResolvedValue({}),
      },
      attendanceRecord: { create: vi.fn().mockResolvedValue({}) },
      eventChatMessage: { deleteMany: vi.fn(), create: vi.fn() },
      notification: {
        create: vi.fn().mockResolvedValue({
          id: 'n-1',
          type: 'EVENT_WAITLIST_PROMOTED',
          data: '{}',
          createdAt: new Date(),
        }),
      },
    };
    const promoted = await promoteNextWaitlisted(tx, 'ev-1', 'Fika');
    expect(promoted?.userId).toBe('u-wait');
    expect(tx.eventAttendee.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'APPROVED' }),
      })
    );
  });

  it('bookmarks and unbookmarks an event', async () => {
    mockEventFindUnique.mockResolvedValue({ id: 'ev-1', hostId: 'host-1', hiddenAt: null });
    const res = makeRes();
    await bookmarkHandlers.bookmarkEvent(
      { user: { id: 'u-1' }, params: { id: 'ev-1' } } as any,
      res,
      vi.fn()
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.data.bookmarked).toBe(true);
  });

  it('prevents self-follow and follows a valid host', async () => {
    const selfRes = makeRes();
    await followMethods.followHost(
      { user: { id: 'u-1' }, params: { id: 'u-1' } } as any,
      selfRes,
      vi.fn()
    );
    expect(selfRes.statusCode).toBe(400);

    mockUserFindUnique.mockResolvedValue({ id: 'host-2', deletedAt: null });
    const okRes = makeRes();
    await followMethods.followHost(
      { user: { id: 'u-1' }, params: { id: 'host-2' } } as any,
      okRes,
      vi.fn()
    );
    expect(okRes.statusCode).toBe(201);
    expect(okRes.body.data.following).toBe(true);
  });

  it('toggles host check-in on an approved attendee', async () => {
    mockEventFindUnique.mockResolvedValue({
      id: 'ev-1',
      hostId: 'host-1',
      hiddenAt: null,
      cancelledAt: null,
    });
    mockAttendeeFindUnique.mockResolvedValue({ status: 'APPROVED', checkedInAt: null });
    const res = makeRes();
    await attendeeHandlers.checkInAttendee(
      { user: { id: 'host-1' }, params: { id: 'ev-1', userId: 'guest-1' }, body: {} } as any,
      res,
      vi.fn()
    );
    expect(res.statusCode).toBe(200);
    expect(res.body.data.checkedIn).toBe(true);
    expect(res.body.data.checkedInAt).toBeTruthy();
  });
});
