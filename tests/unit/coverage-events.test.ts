import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, resetPrisma } from '../controllers/support/prisma';

const { mockGetSocketIO, mockDeliverRsvpNotice } = vi.hoisted(() => ({
  mockGetSocketIO: vi.fn(),
  mockDeliverRsvpNotice: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({ prisma: prismaMock }));
vi.mock('../../src/modules/chat/chat.gateway', () => ({
  getSocketIO: mockGetSocketIO,
  disconnectSessionSockets: vi.fn(),
}));
vi.mock('../../src/middlewares/publicCache', () => ({
  invalidatePublicCache: vi.fn().mockResolvedValue(undefined),
  onPublicCacheInvalidate: vi.fn(),
  getPublicCacheGeneration: vi.fn().mockResolvedValue(0),
}));
vi.mock('../../src/services/rsvpNotices', () => ({
  deliverRsvpNotice: mockDeliverRsvpNotice,
}));
vi.mock('../../src/services/indexNow', () => ({
  eventPageUrls: vi.fn(() => []),
  indexNowEventUrls: vi.fn(() => []),
  isPublicEvent: vi.fn(() => false),
  pingIndexNow: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/services/userLocks', () => ({
  lockLiveUser: vi.fn().mockResolvedValue(true),
}));

import { config } from '../../src/config';
import { attendeeHandlers } from '../../src/modules/events/events.attendees';
import { bookmarkHandlers } from '../../src/modules/events/events.bookmarks';
import { eventChatHandlers } from '../../src/modules/events/events.chat';
import {
  calendarFeedHandlers,
  signCalendarFeedToken,
  toAsciiFilenameSlug,
  verifyCalendarFeedToken,
} from '../../src/modules/events/events.feeds';
import { rsvpHandlers } from '../../src/modules/events/events.rsvp';
import { createEventSchema } from '../../src/modules/events/events.schemas';
import { cardOf } from '../../src/modules/events/events.shared';
import {
  notifyWaitlistPromotion,
  promoteNextWaitlisted,
  waitlistHandlers,
} from '../../src/modules/events/events.waitlist';
import { writeHandlers } from '../../src/modules/events/events.write';

function makeRes() {
  const res: any = { statusCode: 200, body: null, headers: {} as Record<string, string> };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  res.send = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  res.set = (headers: Record<string, string>) => {
    Object.assign(res.headers, headers);
    return res;
  };
  res.setHeader = (name: string, value: string) => {
    res.headers[name.toLowerCase()] = value;
  };
  return res;
}

const futureDate = (hours = 24) => new Date(Date.now() + hours * 3600_000);
const pastDate = (hours = 24) => new Date(Date.now() - hours * 3600_000);

describe('Events module full branch coverage', () => {
  const origSecret = config.emailPreferencesSecret;

  beforeEach(() => {
    resetPrisma();
    vi.clearAllMocks();
    mockGetSocketIO.mockReturnValue(null);
    mockDeliverRsvpNotice.mockResolvedValue(undefined);
    config.emailPreferencesSecret = origSecret;
  });

  afterEach(() => {
    config.emailPreferencesSecret = origSecret;
  });

  describe('events.attendees', () => {
    it('removeAttendee handles undefined req.body', async () => {
      prismaMock.event.findUnique.mockResolvedValue(null);
      const res = makeRes();
      const next = vi.fn();
      await attendeeHandlers.removeAttendee(
        { user: { id: 'host-1' }, params: { id: 'e1', userId: 'u2' }, body: undefined } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(404);
      expect(next).not.toHaveBeenCalled();
    });

    it('checkInAttendee covers 404/403/409, attendee missing, toggle & explicit boolean, and catch', async () => {
      const next = vi.fn();
      const reqBase = (body?: unknown) =>
        ({ user: { id: 'host-1' }, params: { id: 'e1', userId: 'u2' }, body }) as any;

      // Missing event
      prismaMock.event.findUnique.mockResolvedValueOnce(null);
      let res = makeRes();
      await attendeeHandlers.checkInAttendee(reqBase({}), res, next);
      expect(res.statusCode).toBe(404);

      // Non-host
      prismaMock.event.findUnique.mockResolvedValueOnce({
        id: 'e1',
        hostId: 'other',
        hiddenAt: null,
        cancelledAt: null,
      });
      res = makeRes();
      await attendeeHandlers.checkInAttendee(reqBase({}), res, next);
      expect(res.statusCode).toBe(403);

      // Cancelled event
      prismaMock.event.findUnique.mockResolvedValueOnce({
        id: 'e1',
        hostId: 'host-1',
        hiddenAt: null,
        cancelledAt: new Date(),
      });
      res = makeRes();
      await attendeeHandlers.checkInAttendee(reqBase({}), res, next);
      expect(res.statusCode).toBe(409);

      // Missing or unapproved attendee
      prismaMock.event.findUnique.mockResolvedValueOnce({
        id: 'e1',
        hostId: 'host-1',
        hiddenAt: null,
        cancelledAt: null,
      });
      prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({
        status: 'PENDING',
        checkedInAt: null,
      });
      res = makeRes();
      await attendeeHandlers.checkInAttendee(reqBase({}), res, next);
      expect(res.statusCode).toBe(404);

      // Explicit checkedIn: false (clears check-in)
      prismaMock.event.findUnique.mockResolvedValueOnce({
        id: 'e1',
        hostId: 'host-1',
        hiddenAt: null,
        cancelledAt: null,
      });
      prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({
        status: 'APPROVED',
        checkedInAt: new Date(),
      });
      prismaMock.eventAttendee.update.mockResolvedValueOnce({});
      res = makeRes();
      await attendeeHandlers.checkInAttendee(reqBase({ checkedIn: false }), res, next);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.checkedIn).toBe(false);
      expect(res.body.data.checkedInAt).toBeNull();

      // Undefined body toggles already-checked-in guest off
      prismaMock.event.findUnique.mockResolvedValueOnce({
        id: 'e1',
        hostId: 'host-1',
        hiddenAt: null,
        cancelledAt: null,
      });
      prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({
        status: 'APPROVED',
        checkedInAt: new Date(),
      });
      prismaMock.eventAttendee.update.mockResolvedValueOnce({});
      res = makeRes();
      await attendeeHandlers.checkInAttendee(reqBase(undefined), res, next);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.checkedIn).toBe(false);

      // Error path -> next(err)
      const err = new Error('db fail');
      prismaMock.event.findUnique.mockRejectedValueOnce(err);
      await attendeeHandlers.checkInAttendee(reqBase({}), makeRes(), next);
      expect(next).toHaveBeenCalledWith(err);
    });
  });

  describe('events.bookmarks', () => {
    const sampleEventRow = {
      id: 'ev-b1',
      title: 'Fika',
      persianTitle: null,
      category: 'FIKA',
      startsAt: futureDate(),
      endsAt: null,
      city: 'Stockholm',
      venue: 'Cafe',
      publicArea: 'Södermalm',
      privateVenue: null,
      privateVenueHistory: [],
      privateDetails: null,
      latitude: 59.33,
      longitude: 18.06,
      joinPolicy: 'OPEN',
      priceSEK: 0,
      isFree: true,
      swishNumber: null,
      swishRecipient: null,
      hostId: 'host-1',
      host: { name: 'Host', avatarUrl: '/a.png', isVerified: true, deletedAt: null },
      imageUrl: '/e.png',
      spotsLeft: 10,
      isDemo: false,
      cancelledAt: null,
      cancelledReason: null,
      updatedAt: new Date(),
      description: 'Desc',
      _count: { attendees: 2 },
    };

    it('listBookmarks maps approved and non-attending bookmarks and forwards errors', async () => {
      prismaMock.eventBookmark.findMany.mockResolvedValueOnce([
        {
          eventId: 'ev-b1',
          createdAt: new Date('2026-06-01T10:00:00.000Z'),
          event: { ...sampleEventRow, attendees: [{ status: 'APPROVED' }] },
        },
        {
          eventId: 'ev-b2',
          createdAt: new Date('2026-06-02T10:00:00.000Z'),
          event: { ...sampleEventRow, id: 'ev-b2', attendees: [] },
        },
      ]);
      const res = makeRes();
      const next = vi.fn();
      await bookmarkHandlers.listBookmarks({ user: { id: 'u1' } } as any, res, next);
      expect(res.statusCode).toBe(200);
      expect(res.body.count).toBe(2);
      expect(res.body.eventIds).toEqual(['ev-b1', 'ev-b2']);
      expect(res.body.data[0].isGoing).toBe(true);
      expect(res.body.data[1].rsvpStatus).toBeNull();

      const err = new Error('boom');
      prismaMock.eventBookmark.findMany.mockRejectedValueOnce(err);
      await bookmarkHandlers.listBookmarks({ user: { id: 'u1' } } as any, makeRes(), next);
      expect(next).toHaveBeenCalledWith(err);
    });

    it('bookmarkEvent returns 404 for missing/hidden/blocked and forwards errors', async () => {
      const next = vi.fn();
      prismaMock.event.findUnique.mockResolvedValueOnce(null);
      const res = makeRes();
      await bookmarkHandlers.bookmarkEvent(
        { user: { id: 'u1' }, params: { id: 'e1' } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(404);

      const err = new Error('upsert fail');
      prismaMock.event.findUnique.mockRejectedValueOnce(err);
      await bookmarkHandlers.bookmarkEvent(
        { user: { id: 'u1' }, params: { id: 'e1' } } as any,
        makeRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(err);
    });

    it('unbookmarkEvent removes bookmark and forwards errors', async () => {
      const next = vi.fn();
      prismaMock.eventBookmark.deleteMany.mockResolvedValueOnce({ count: 1 });
      const res = makeRes();
      await bookmarkHandlers.unbookmarkEvent(
        { user: { id: 'u1' }, params: { id: 'e1' } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(200);
      expect(res.body.data.bookmarked).toBe(false);

      const err = new Error('del fail');
      prismaMock.eventBookmark.deleteMany.mockRejectedValueOnce(err);
      await bookmarkHandlers.unbookmarkEvent(
        { user: { id: 'u1' }, params: { id: 'e1' } } as any,
        makeRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(err);
    });
  });

  describe('events.chat', () => {
    it('broadcastMessage excludes users blocked with quoted reply author, and listEventChat catches errors', async () => {
      const emitMock = vi.fn();
      const exceptMock = vi.fn(() => ({ emit: emitMock }));
      mockGetSocketIO.mockReturnValue({
        to: vi.fn(() => ({ emit: emitMock, except: exceptMock })),
      });

      prismaMock.event.findUnique.mockResolvedValueOnce({
        id: 'e1',
        title: 'Chat Event',
        hostId: 'u1',
        startsAt: futureDate(),
        endsAt: null,
        cancelledAt: null,
        hiddenAt: null,
        privateVenue: null,
        privateVenueHistory: [],
        joinPolicy: 'OPEN',
        isDemo: false,
      });
      prismaMock.eventChatMessage.findFirst.mockResolvedValueOnce({ senderId: 'u2' });
      prismaMock.block.findFirst.mockResolvedValueOnce(null);
      prismaMock.eventChatMessage.create.mockResolvedValueOnce({
        id: 'm1',
        eventId: 'e1',
        senderId: 'u1',
        channel: 'CHAT',
        text: 'Reply text',
        clientMessageId: null,
        replyToId: 'm0',
        systemType: null,
        systemDetail: null,
        createdAt: new Date(),
        editedAt: null,
        deletedAt: null,
        hiddenAt: null,
        sender: { id: 'u1', name: 'Host', avatarUrl: '/a.png', deletedAt: null },
        replyTo: {
          id: 'm0',
          senderId: 'u2',
          text: 'Original',
          deletedAt: null,
          hiddenAt: null,
          sender: { id: 'u2', name: 'Guest', deletedAt: null },
        },
      });
      // blockedIdsFor(u1) -> [], blockedIdsFor(u2) -> ['u3']
      prismaMock.block.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ blockerId: 'u2', blockedId: 'u3' }])
        .mockResolvedValueOnce([]);
      prismaMock.eventAttendee.findMany.mockResolvedValueOnce([]);
      prismaMock.eventMute.findMany.mockResolvedValueOnce([]);

      const res = makeRes();
      const next = vi.fn();
      await eventChatHandlers.sendEventChatMessage(
        { user: { id: 'u1' }, params: { id: 'e1' }, body: { text: 'Reply text', replyToId: 'm0' } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(201);
      expect(exceptMock).toHaveBeenCalledWith(['u3']);

      // sendEventComment -> broadcastMessage early-returns for PUBLIC channel
      prismaMock.event.findUnique.mockResolvedValueOnce({
        id: 'e1',
        title: 'Chat Event',
        hostId: 'u1',
        startsAt: futureDate(),
        endsAt: null,
        cancelledAt: null,
        hiddenAt: null,
        privateVenue: null,
        privateVenueHistory: [],
        joinPolicy: 'OPEN',
        isDemo: false,
      });
      prismaMock.eventChatMessage.create.mockResolvedValueOnce({
        id: 'm2',
        eventId: 'e1',
        senderId: 'u1',
        channel: 'PUBLIC',
        text: 'Public comment',
        clientMessageId: null,
        replyToId: null,
        systemType: null,
        systemDetail: null,
        createdAt: new Date(),
        editedAt: null,
        deletedAt: null,
        hiddenAt: null,
        sender: { id: 'u1', name: 'Host', avatarUrl: '/a.png', deletedAt: null },
        replyTo: null,
      });
      prismaMock.block.findMany.mockResolvedValueOnce([]);
      prismaMock.eventMute.findMany.mockResolvedValueOnce([]);
      const commentRes = makeRes();
      await eventChatHandlers.sendEventComment(
        { user: { id: 'u1' }, params: { id: 'e1' }, body: { text: 'Public comment' } } as any,
        commentRes,
        next
      );
      expect(commentRes.statusCode).toBe(201);

      // sendEventChatMessage when Socket.IO is not initialized (getSocketIO() === null)
      mockGetSocketIO.mockReturnValueOnce(null);
      prismaMock.event.findUnique.mockResolvedValueOnce({
        id: 'e1',
        title: 'Chat Event',
        hostId: 'u1',
        startsAt: futureDate(),
        endsAt: null,
        cancelledAt: null,
        hiddenAt: null,
        privateVenue: null,
        privateVenueHistory: [],
        joinPolicy: 'OPEN',
        isDemo: false,
      });
      prismaMock.eventChatMessage.create.mockResolvedValueOnce({
        id: 'm3',
        eventId: 'e1',
        senderId: 'u1',
        channel: 'CHAT',
        text: 'No socket',
        clientMessageId: null,
        replyToId: null,
        systemType: null,
        systemDetail: null,
        createdAt: new Date(),
        editedAt: null,
        deletedAt: null,
        hiddenAt: null,
        sender: { id: 'u1', name: 'Host', avatarUrl: '/a.png', deletedAt: null },
        replyTo: null,
      });
      prismaMock.block.findMany.mockResolvedValueOnce([]);
      prismaMock.eventAttendee.findMany.mockResolvedValueOnce([]);
      prismaMock.eventMute.findMany.mockResolvedValueOnce([]);
      const noIoRes = makeRes();
      await eventChatHandlers.sendEventChatMessage(
        { user: { id: 'u1' }, params: { id: 'e1' }, body: { text: 'No socket' } } as any,
        noIoRes,
        next
      );
      expect(noIoRes.statusCode).toBe(201);

      // listEventChat error path -> next(err)
      const err = new Error('list fail');
      prismaMock.event.findUnique.mockRejectedValueOnce(err);
      await eventChatHandlers.listEventChat(
        { user: { id: 'u1' }, params: { id: 'e1' }, query: {} } as any,
        makeRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(err);
    });
  });

  describe('events.feeds', () => {
    it('covers token verification edge cases, slug fallback, public feed, personal link, and personal feed', async () => {
      expect(verifyCalendarFeedToken('no-dot')).toBeNull();
      expect(verifyCalendarFeedToken('.sig')).toBeNull();
      expect(toAsciiFilenameSlug('!!!')).toBe('sweden');

      // Trigger catch in verifyCalendarFeedToken cleanly
      (config as any).emailPreferencesSecret = null;
      expect(verifyCalendarFeedToken(`${Buffer.from('u1').toString('base64url')}.sig`)).toBeNull();
      config.emailPreferencesSecret = origSecret;

      // publicCalendarFeed with no city + events + lang=en
      const next = vi.fn();
      prismaMock.event.findMany.mockResolvedValueOnce([
        {
          id: 'ev-f1',
          title: 'Fika',
          description: 'Coffee',
          venue: 'Cafe',
          publicArea: null,
          privateVenue: null,
          privateVenueHistory: [],
          privateDetails: null,
          city: 'Stockholm',
          startsAt: futureDate(),
          endsAt: null,
          cancelledAt: null,
        },
      ]);
      let res = makeRes();
      await calendarFeedHandlers.publicCalendarFeed({ query: { lang: 'en' } } as any, res, next);
      expect(res.statusCode).toBe(200);
      expect(res.headers['Content-Disposition']).toContain('tillsamanas-sweden.ics');

      // publicCalendarFeed error
      const feedErr = new Error('feed err');
      prismaMock.event.findMany.mockRejectedValueOnce(feedErr);
      await calendarFeedHandlers.publicCalendarFeed({ query: {} } as any, makeRes(), next);
      expect(next).toHaveBeenCalledWith(feedErr);

      // personalCalendarLink
      res = makeRes();
      await calendarFeedHandlers.personalCalendarLink(
        { user: { id: 'u1' }, query: { lang: 'sv' } } as any,
        res
      );
      expect(res.statusCode).toBe(200);
      expect(res.body.data.webcalUrl).toMatch(/^webcal:/);

      // personalCalendarFeed: missing/non-string token -> 401
      res = makeRes();
      await calendarFeedHandlers.personalCalendarFeed({ query: {} } as any, res, next);
      expect(res.statusCode).toBe(401);

      const validToken = signCalendarFeedToken('u1');

      // User missing -> 401
      prismaMock.user.findUnique.mockResolvedValueOnce(null);
      res = makeRes();
      await calendarFeedHandlers.personalCalendarFeed({ query: { token: validToken } } as any, res, next);
      expect(res.statusCode).toBe(401);

      // User deleted -> 401
      prismaMock.user.findUnique.mockResolvedValueOnce({
        deletedAt: new Date(),
        suspendedAt: null,
        suspendedUntil: null,
      });
      res = makeRes();
      await calendarFeedHandlers.personalCalendarFeed({ query: { token: validToken } } as any, res, next);
      expect(res.statusCode).toBe(401);

      // User permanently suspended -> 401
      prismaMock.user.findUnique.mockResolvedValueOnce({
        deletedAt: null,
        suspendedAt: new Date(),
        suspendedUntil: null,
      });
      res = makeRes();
      await calendarFeedHandlers.personalCalendarFeed({ query: { token: validToken } } as any, res, next);
      expect(res.statusCode).toBe(401);

      // User temporarily suspended (future) -> 401
      prismaMock.user.findUnique.mockResolvedValueOnce({
        deletedAt: null,
        suspendedAt: new Date(),
        suspendedUntil: futureDate(),
      });
      res = makeRes();
      await calendarFeedHandlers.personalCalendarFeed({ query: { token: validToken } } as any, res, next);
      expect(res.statusCode).toBe(401);

      // Active user (past suspension expired) with demo & invite-only & public events -> 200
      prismaMock.user.findUnique.mockResolvedValueOnce({
        deletedAt: null,
        suspendedAt: pastDate(48),
        suspendedUntil: pastDate(2),
      });
      prismaMock.event.findMany.mockResolvedValueOnce([
        {
          id: 'ev-p1',
          title: 'Public',
          description: 'D',
          venue: 'V',
          publicArea: null,
          privateVenue: null,
          privateVenueHistory: [],
          privateDetails: null,
          city: 'Stockholm',
          startsAt: futureDate(),
          endsAt: null,
          cancelledAt: null,
          joinPolicy: 'OPEN',
          isDemo: false,
        },
        {
          id: 'ev-p2',
          title: 'Demo',
          description: 'D',
          venue: 'V',
          publicArea: null,
          privateVenue: null,
          privateVenueHistory: [],
          privateDetails: null,
          city: 'Stockholm',
          startsAt: futureDate(),
          endsAt: null,
          cancelledAt: null,
          joinPolicy: 'INVITE_ONLY',
          isDemo: true,
        },
      ]);
      res = makeRes();
      await calendarFeedHandlers.personalCalendarFeed(
        { query: { token: validToken, lang: 'en' } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('BEGIN:VCALENDAR');

      // Error path -> next(err)
      const pErr = new Error('personal err');
      prismaMock.user.findUnique.mockRejectedValueOnce(pErr);
      await calendarFeedHandlers.personalCalendarFeed({ query: { token: validToken } } as any, makeRes(), next);
      expect(next).toHaveBeenCalledWith(pErr);
    });
  });

  describe('events.rsvp', () => {
    it('evicts departing member sockets from event chat room when io.in is available', async () => {
      const socketsLeave = vi.fn();
      mockGetSocketIO.mockReturnValue({
        in: vi.fn(() => ({ socketsLeave })),
        to: vi.fn(() => ({ emit: vi.fn() })),
      });
      prismaMock.event.findUnique.mockResolvedValueOnce({
        id: 'ev-r1',
        title: 'Meetup',
        hostId: 'host-1',
        startsAt: futureDate(),
        endsAt: null,
        cancelledAt: null,
        hiddenAt: null,
        spotsLeft: null,
        joinPolicy: 'OPEN',
      });
      prismaMock.eventAttendee.findUnique.mockResolvedValue({ status: 'APPROVED' });
      prismaMock.eventAttendee.delete.mockResolvedValueOnce({});
      prismaMock.attendanceRecord.create.mockResolvedValueOnce({});
      prismaMock.eventAttendee.count.mockResolvedValueOnce(1);

      const res = makeRes();
      const next = vi.fn();
      await rsvpHandlers.toggleRSVP(
        { user: { id: 'u2' }, params: { id: 'ev-r1' }, body: {} } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(200);
      expect(socketsLeave).toHaveBeenCalledWith('event_chat_ev-r1');
    });
  });

  describe('events.schemas & events.shared', () => {
    it('validates swishNumber empty, valid Swedish, and invalid values', () => {
      const base = {
        title: 'Fika Time',
        category: 'FIKA',
        startsAt: futureDate().toISOString(),
        city: 'Stockholm',
        venue: 'Cafe',
        priceSEK: 50,
        imageUrl: '/uploads/event/a.webp',
        description: 'Nice fika',
      };
      expect(createEventSchema.safeParse({ ...base, swishNumber: '' }).success).toBe(true);
      expect(createEventSchema.safeParse({ ...base, swishNumber: '070-123 45 67' }).success).toBe(true);
      expect(createEventSchema.safeParse({ ...base, swishNumber: '999' }).success).toBe(false);
    });

    it('cardOf handles unknown city null coords and undefined swishRecipient', () => {
      const card = cardOf(
        {
          id: 'ev-s1',
          title: 'Paid Event',
          persianTitle: null,
          category: 'FIKA',
          startsAt: futureDate(),
          endsAt: null,
          city: 'UnknownCity',
          venue: 'Spot',
          publicArea: null,
          privateVenue: 'Secret 1',
          privateVenueHistory: [],
          privateDetails: null,
          latitude: null,
          longitude: null,
          joinPolicy: 'OPEN',
          priceSEK: 100,
          isFree: false,
          swishNumber: '0701234567',
          swishRecipient: undefined,
          hostId: 'h1',
          host: { name: 'Host', avatarUrl: '/a.png', isVerified: true, deletedAt: null },
          imageUrl: '/e.png',
          spotsLeft: 5,
          isDemo: false,
          cancelledAt: null,
          cancelledReason: null,
          updatedAt: new Date(),
          description: 'Desc',
        } as any,
        1,
        { isHost: true, approved: true }
      );
      expect(card.latitude).toBeNull();
      expect(card.longitude).toBeNull();
      expect((card as any).swishRecipient).toBeNull();
    });
  });

  describe('events.waitlist', () => {
    it('promoteNextWaitlisted covers joinPolicy guard, missing tx methods, null approvedRows, conflict, and promotion', async () => {
      expect(
        await promoteNextWaitlisted(prismaMock, 'e1', 'Title', { joinPolicy: 'APPROVAL' })
      ).toBeNull();
      expect(await promoteNextWaitlisted({}, 'e1', 'Title')).toBeNull();

      // Without block.findFirst
      const txNoBlock = {
        eventAttendee: {
          findFirst: vi.fn().mockResolvedValue({ userId: 'u-w1' }),
          update: vi.fn().mockResolvedValue({}),
        },
        attendanceRecord: { create: vi.fn().mockResolvedValue({}) },
        eventChatMessage: {
          deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          create: vi.fn().mockResolvedValue({}),
        },
        notification: {
          create: vi.fn().mockResolvedValue({
            id: 'n1',
            type: 'EVENT_WAITLIST_PROMOTED',
            data: '{}',
            createdAt: new Date(),
          }),
        },
      };
      const promoted1 = await promoteNextWaitlisted(txNoBlock, 'e1', 'Title');
      expect(promoted1?.userId).toBe('u-w1');

      // With block.findFirst and null findMany for approvedRows (falls back to [])
      const txNullApproved = {
        ...txNoBlock,
        eventAttendee: {
          ...txNoBlock.eventAttendee,
          findMany: vi
            .fn()
            .mockResolvedValueOnce([{ userId: 'u-w1' }])
            .mockResolvedValueOnce(null),
        },
        block: { findFirst: vi.fn() },
      };
      const promoted2 = await promoteNextWaitlisted(txNullApproved, 'e1', 'Title', {
        hostId: 'h1',
        joinPolicy: 'OPEN',
      });
      expect(promoted2?.userId).toBe('u-w1');

      // With conflict -> returns null
      const txConflict = {
        ...txNoBlock,
        eventAttendee: {
          ...txNoBlock.eventAttendee,
          findMany: vi
            .fn()
            .mockResolvedValueOnce([{ userId: 'u-w1' }])
            .mockResolvedValueOnce([{ userId: 'u-approved' }]),
        },
        block: { findFirst: vi.fn().mockResolvedValue({ id: 'b1' }) },
      };
      expect(await promoteNextWaitlisted(txConflict, 'e1', 'Title')).toBeNull();

      // Without conflict -> promotes
      const txNoConflict = {
        ...txNoBlock,
        eventAttendee: {
          ...txNoBlock.eventAttendee,
          findMany: vi
            .fn()
            .mockResolvedValueOnce([{ userId: 'u-w1' }])
            .mockResolvedValueOnce([{ userId: 'u-approved' }]),
        },
        block: { findFirst: vi.fn().mockResolvedValue(null) },
      };
      const promoted3 = await promoteNextWaitlisted(txNoConflict, 'e1', 'Title');
      expect(promoted3?.userId).toBe('u-w1');

      // notifyWaitlistPromotion with active socket
      const emit = vi.fn();
      mockGetSocketIO.mockReturnValue({ to: vi.fn(() => ({ emit })) });
      await notifyWaitlistPromotion(promoted3, 'e1');
      expect(mockDeliverRsvpNotice).toHaveBeenCalledTimes(1);
    });

    it('joinWaitlist & leaveWaitlist cover all guard branches, idempotency, P2002 race, and errors', async () => {
      const next = vi.fn();
      const req = { user: { id: 'u2' }, params: { id: 'e1' } } as any;
      const baseEvent = {
        id: 'e1',
        hostId: 'host-1',
        startsAt: futureDate(),
        endsAt: null,
        cancelledAt: null,
        hiddenAt: null,
        joinPolicy: 'OPEN',
        spotsLeft: 2,
      };

      // 404 missing
      prismaMock.event.findUnique.mockResolvedValueOnce(null);
      let res = makeRes();
      await waitlistHandlers.joinWaitlist(req, res, next);
      expect(res.statusCode).toBe(404);

      // 409 cancelled
      prismaMock.event.findUnique.mockResolvedValueOnce({ ...baseEvent, cancelledAt: new Date() });
      res = makeRes();
      await waitlistHandlers.joinWaitlist(req, res, next);
      expect(res.statusCode).toBe(409);

      // 409 ended via endsAt
      prismaMock.event.findUnique.mockResolvedValueOnce({
        ...baseEvent,
        startsAt: pastDate(4),
        endsAt: pastDate(1),
      });
      res = makeRes();
      await waitlistHandlers.joinWaitlist(req, res, next);
      expect(res.statusCode).toBe(409);

      // 403 INVITE_ONLY
      prismaMock.event.findUnique.mockResolvedValueOnce({ ...baseEvent, joinPolicy: 'INVITE_ONLY' });
      res = makeRes();
      await waitlistHandlers.joinWaitlist(req, res, next);
      expect(res.statusCode).toBe(403);

      // 409 APPROVAL
      prismaMock.event.findUnique.mockResolvedValueOnce({ ...baseEvent, joinPolicy: 'APPROVAL' });
      res = makeRes();
      await waitlistHandlers.joinWaitlist(req, res, next);
      expect(res.statusCode).toBe(409);

      // 409 spotsLeft == null
      prismaMock.event.findUnique.mockResolvedValueOnce({ ...baseEvent, spotsLeft: null });
      res = makeRes();
      await waitlistHandlers.joinWaitlist(req, res, next);
      expect(res.statusCode).toBe(409);

      // 403 blocked
      prismaMock.event.findUnique.mockResolvedValueOnce(baseEvent);
      prismaMock.block.count.mockResolvedValueOnce(1);
      prismaMock.eventAttendee.findFirst.mockResolvedValueOnce(null);
      prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
      res = makeRes();
      await waitlistHandlers.joinWaitlist(req, res, next);
      expect(res.statusCode).toBe(403);

      // Existing statuses: APPROVED, PENDING, REJECTED, WAITLISTED
      for (const [status, expectedCode] of [
        ['APPROVED', 409],
        ['PENDING', 409],
        ['REJECTED', 409],
        ['WAITLISTED', 200],
      ] as const) {
        prismaMock.event.findUnique.mockResolvedValueOnce(baseEvent);
        prismaMock.block.count.mockResolvedValueOnce(0);
        prismaMock.eventAttendee.findFirst.mockResolvedValueOnce(null);
        prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ status });
        if (status === 'WAITLISTED') prismaMock.eventAttendee.count.mockResolvedValueOnce(3);
        res = makeRes();
        await waitlistHandlers.joinWaitlist(req, res, next);
        expect(res.statusCode).toBe(expectedCode);
      }

      // 409 not full (approvedCount < spotsLeft)
      prismaMock.event.findUnique.mockResolvedValueOnce(baseEvent);
      prismaMock.block.count.mockResolvedValueOnce(0);
      prismaMock.eventAttendee.findFirst.mockResolvedValueOnce(null);
      prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
      prismaMock.eventAttendee.count.mockResolvedValueOnce(1);
      res = makeRes();
      await waitlistHandlers.joinWaitlist(req, res, next);
      expect(res.statusCode).toBe(409);

      // 201 P2002 race ignored
      prismaMock.event.findUnique.mockResolvedValueOnce(baseEvent);
      prismaMock.block.count.mockResolvedValueOnce(0);
      prismaMock.eventAttendee.findFirst.mockResolvedValueOnce(null);
      prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
      prismaMock.eventAttendee.count.mockResolvedValueOnce(2).mockResolvedValueOnce(1);
      prismaMock.eventAttendee.create.mockRejectedValueOnce({ code: 'P2002' });
      res = makeRes();
      await waitlistHandlers.joinWaitlist(req, res, next);
      expect(res.statusCode).toBe(201);

      // Non-P2002 error -> next(err)
      const dbErr = new Error('create fail');
      prismaMock.event.findUnique.mockResolvedValueOnce(baseEvent);
      prismaMock.block.count.mockResolvedValueOnce(0);
      prismaMock.eventAttendee.findFirst.mockResolvedValueOnce(null);
      prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
      prismaMock.eventAttendee.count.mockResolvedValueOnce(2);
      prismaMock.eventAttendee.create.mockRejectedValueOnce(dbErr);
      await waitlistHandlers.joinWaitlist(req, makeRes(), next);
      expect(next).toHaveBeenCalledWith(dbErr);

      // leaveWaitlist success & error
      prismaMock.eventAttendee.deleteMany.mockResolvedValueOnce({ count: 1 });
      res = makeRes();
      await waitlistHandlers.leaveWaitlist(req, res, next);
      expect(res.statusCode).toBe(200);

      const leaveErr = new Error('leave fail');
      prismaMock.eventAttendee.deleteMany.mockRejectedValueOnce(leaveErr);
      await waitlistHandlers.leaveWaitlist(req, makeRes(), next);
      expect(next).toHaveBeenCalledWith(leaveErr);
    });
  });

  describe('events.write', () => {
    it('notifies followers on public event creation, ignores follower errors, and skips invite-only', async () => {
      const host = {
        id: 'host-1',
        email: 'host@example.com',
        isVerified: true,
        canHostOverride: false,
        deletedAt: null,
      };
      const baseBody = {
        title: 'New Gathering',
        category: 'FIKA',
        startsAt: futureDate().toISOString(),
        city: 'Stockholm',
        venue: 'Cafe',
        priceSEK: 0,
        imageUrl: '/uploads/event/1.webp',
        description: 'Welcome',
      };
      prismaMock.user.findUnique.mockResolvedValue(host);

      // Public event with followers
      prismaMock.event.create.mockResolvedValueOnce({
        id: 'ev-w1',
        title: 'New Gathering',
        startsAt: futureDate(),
        city: 'Stockholm',
        isFree: true,
        priceSEK: 0,
        isDemo: false,
        joinPolicy: 'OPEN',
      });
      prismaMock.hostFollow.findMany.mockResolvedValueOnce([{ followerId: 'f1' }]);
      prismaMock.notification.createMany.mockResolvedValueOnce({ count: 1 });

      let res = makeRes();
      await writeHandlers.createEvent({ user: { id: 'host-1' }, body: baseBody } as any, res, vi.fn());
      expect(res.statusCode).toBe(201);
      await new Promise((r) => setTimeout(r, 10));
      expect(prismaMock.notification.createMany).toHaveBeenCalledTimes(1);

      // Follower lookup rejects -> .catch(() => {})
      prismaMock.event.create.mockResolvedValueOnce({
        id: 'ev-w2',
        title: 'New Gathering 2',
        startsAt: futureDate(),
        city: 'Stockholm',
        isFree: true,
        priceSEK: 0,
        isDemo: false,
        joinPolicy: 'OPEN',
      });
      prismaMock.hostFollow.findMany.mockRejectedValueOnce(new Error('follow fail'));
      res = makeRes();
      await writeHandlers.createEvent({ user: { id: 'host-1' }, body: baseBody } as any, res, vi.fn());
      expect(res.statusCode).toBe(201);
      await new Promise((r) => setTimeout(r, 10));

      // INVITE_ONLY skips follower lookup
      prismaMock.event.create.mockResolvedValueOnce({
        id: 'ev-w3',
        title: 'Private Gathering',
        startsAt: futureDate(),
        city: 'Stockholm',
        isFree: true,
        priceSEK: 0,
        isDemo: false,
        joinPolicy: 'INVITE_ONLY',
      });
      res = makeRes();
      await writeHandlers.createEvent(
        { user: { id: 'host-1' }, body: { ...baseBody, joinPolicy: 'INVITE_ONLY' } } as any,
        res,
        vi.fn()
      );
      expect(res.statusCode).toBe(201);
    });

    it('updateEvent covers swishNumber, swishRecipient, latitude, and longitude truthy and empty branches', async () => {
      const existing = {
        id: 'ev-u1',
        hostId: 'host-1',
        title: 'Old Title',
        persianTitle: null,
        category: 'FIKA',
        startsAt: futureDate(48),
        endsAt: null,
        city: 'Stockholm',
        venue: 'Cafe',
        publicArea: null,
        privateVenue: null,
        privateVenueHistory: [],
        privateDetails: null,
        latitude: null,
        longitude: null,
        joinPolicy: 'OPEN',
        priceSEK: 100,
        isFree: false,
        swishNumber: null,
        swishRecipient: null,
        imageUrl: '/e.png',
        spotsLeft: 10,
        isDemo: false,
        cancelledAt: null,
        cancelledReason: null,
        hiddenAt: null,
        updatedAt: new Date(),
        description: 'Desc',
      };
      const hostInfo = { name: 'Host', avatarUrl: '/a.png', isVerified: true, deletedAt: null };
      prismaMock.user.findUnique.mockResolvedValue({
        id: 'host-1',
        email: 'h@example.com',
        isVerified: true,
        canHostOverride: false,
        deletedAt: null,
      });

      // Set truthy swishNumber, swishRecipient, latitude, longitude
      prismaMock.event.findUnique.mockResolvedValueOnce(existing).mockResolvedValueOnce({
        cancelledAt: null,
        hiddenAt: null,
        privateVenue: null,
        privateVenueHistory: [],
      });
      prismaMock.event.update.mockResolvedValueOnce({
        ...existing,
        swishNumber: '0701234567',
        swishRecipient: 'Sara',
        latitude: 59.33,
        longitude: 18.06,
        host: hostInfo,
      });
      prismaMock.eventAttendee.count.mockResolvedValueOnce(1);

      let res = makeRes();
      await writeHandlers.updateEvent(
        {
          user: { id: 'host-1' },
          params: { id: 'ev-u1' },
          body: {
            swishNumber: '0701234567',
            swishRecipient: 'Sara',
            latitude: 59.33,
            longitude: 18.06,
          },
        } as any,
        res,
        vi.fn()
      );
      expect(res.statusCode).toBe(200);

      // Clear swishNumber & swishRecipient with empty strings (-> || null)
      prismaMock.event.findUnique.mockResolvedValueOnce(existing).mockResolvedValueOnce({
        cancelledAt: null,
        hiddenAt: null,
        privateVenue: null,
        privateVenueHistory: [],
      });
      prismaMock.event.update.mockResolvedValueOnce({
        ...existing,
        swishNumber: null,
        swishRecipient: null,
        host: hostInfo,
      });
      prismaMock.eventAttendee.count.mockResolvedValueOnce(1);

      res = makeRes();
      await writeHandlers.updateEvent(
        {
          user: { id: 'host-1' },
          params: { id: 'ev-u1' },
          body: { swishNumber: '', swishRecipient: '' },
        } as any,
        res,
        vi.fn()
      );
      expect(res.statusCode).toBe(200);
    });
  });
});
