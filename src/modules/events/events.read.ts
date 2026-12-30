import { Response, NextFunction } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { eventCalendarIcs, type CalendarLanguage } from '../../services/ics';
import { eventIcsCopy, eventPrivateVenues } from '../../services/eventVisibility';
import {
  attendanceSummariesFor,
  type AttendanceSummary,
} from '../../services/attendanceHistory';
import {
  DEFAULT_EVENT_LIMIT,
  MAX_EVENT_LIMIT,
  SHARED_EVENT_CONTEXT_LIMIT,
} from './events.schemas';
import { eventWindow, type EventWindow } from '../../utils/stockholm';
import { cardOf, commaList, EVENT_CARD_SELECT, isBlockedPair } from './events.shared';
import {
  getOrLoadEventDetail,
  getOrLoadEventFeedPage,
  type CachedEventRow,
} from '../../services/eventFeedCache';
import { getBlockedIdsForViewer } from '../../services/nearbyCache';

/** `when=` as a known window; anything else means no date filter. */
function parseEventWindow(value: unknown): EventWindow | null {
  return value === 'today' || value === 'weekend' ? value : null;
}

/** Read-only calendar and detail handlers. */
export const readHandlers = {
  /**
   * The public calendar is upcoming-only. Cancelled events stay visible with a
   * clear status instead of disappearing, because an attendee who already saw
   * the event needs to learn that it will not happen.
   */
  async listEvents(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const currentUserId = req.user?.id;
      const { city, category, tab } = req.query;
      const scope = req.query.scope === 'past' ? 'past' : 'upcoming';
      const now = new Date();
      const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';

      const parsedLimit = parseInt(req.query.limit as string, 10);
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(MAX_EVENT_LIMIT, Math.max(1, parsedLimit))
        : DEFAULT_EVENT_LIMIT;

      const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
      let cursor: { startsAt: Date; id: string } | undefined;
      if (rawCursor) {
        const [instant, cursorId] = rawCursor.split('|');
        const startsAt = new Date(instant);
        if (!cursorId || Number.isNaN(startsAt.getTime())) {
          return res.status(400).json({ success: false, message: 'Invalid cursor' });
        }
        cursor = { startsAt, id: cursorId };
      }

      const feedFilters: Prisma.EventWhereInput[] = [
        { hiddenAt: null },
        scope === 'past'
          ? { OR: [{ endsAt: { lte: now } }, { endsAt: null, startsAt: { lt: now } }] }
          : { OR: [{ endsAt: { gt: now } }, { endsAt: null, startsAt: { gte: now } }] },
      ];
      const window = scope === 'upcoming' ? parseEventWindow(req.query.when) : null;
      if (window) {
        const { from, to } = eventWindow(window, now);
        // An event that began earlier but is still running belongs to the window.
        feedFilters.push(
          { startsAt: { lt: to } },
          { OR: [{ startsAt: { gte: from } }, { endsAt: { gt: from } }] }
        );
      }
      if (req.query.free === '1') {
        feedFilters.push({ OR: [{ isFree: true }, { priceSEK: 0 }] });
      }
      if (q) {
        // Search only public copy. Events with a private venue (current or
        // historical) are excluded so q cannot confirm a hidden address that
        // the response itself redacts as [private].
        const publicSearch = { privateVenue: null, privateVenueHistory: { equals: [] } };
        const term = { contains: q, mode: 'insensitive' as const };
        feedFilters.push({
          OR: [
            { ...publicSearch, title: term },
            { ...publicSearch, persianTitle: term },
            { ...publicSearch, venue: term },
          ],
        });
      }
      if (cursor) {
        feedFilters.push({
          OR: [
            { startsAt: scope === 'past' ? { lt: cursor.startsAt } : { gt: cursor.startsAt } },
            { startsAt: cursor.startsAt, id: { gt: cursor.id } },
          ],
        });
      }

      const cityFilter =
        typeof city === 'string' && city !== 'All' && city !== 'all' ? city : undefined;
      const categoryFilter =
        typeof category === 'string' && category !== 'ALL' && category !== 'All'
          ? category
          : undefined;
      const isMyEvents = tab === 'my_events' && Boolean(currentUserId);

      const loadFeedRows = () =>
        prisma.event.findMany({
          where: {
            AND: feedFilters,
            ...(cityFilter ? { city: cityFilter } : {}),
            ...(categoryFilter ? { category: categoryFilter } : {}),
            ...(isMyEvents
              ? { attendees: { some: { userId: currentUserId, status: 'APPROVED' } } }
              : {}),
          },
          select: EVENT_CARD_SELECT,
          orderBy: [{ startsAt: scope === 'past' ? 'desc' : 'asc' }, { id: 'asc' }],
          take: limit + 1,
        }) as Promise<CachedEventRow[]>;

      // Public and member feeds share one L1+Redis page cache; mutual blocks
      // come from the viewer's Redis block set instead of running two SQL
      // NOT EXISTS subqueries on every event row.
      const [rawEvents, blockedIds] = await Promise.all([
        isMyEvents
          ? loadFeedRows()
          : getOrLoadEventFeedPage(
              {
                scope,
                city: cityFilter,
                category: categoryFilter,
                when: window,
                free: req.query.free === '1',
                q,
                cursor: rawCursor,
                limit,
              },
              loadFeedRows
            ),
        currentUserId
          ? getBlockedIdsForViewer(currentUserId)
          : Promise.resolve<Set<string> | null>(null),
      ]);

      const hasMore = rawEvents.length > limit;
      const rawPage = hasMore ? rawEvents.slice(0, limit) : rawEvents;
      const page =
        blockedIds && blockedIds.size > 0
          ? rawPage.filter((ev) => !blockedIds.has(ev.hostId))
          : rawPage;

      const attendeeStatus = new Map<string, string>();
      if (currentUserId && page.length > 0) {
        const rsvps = await prisma.eventAttendee.findMany({
          where: { userId: currentUserId, eventId: { in: page.map((event) => event.id) } },
          select: { eventId: true, status: true },
        });
        rsvps.forEach((rsvp) => attendeeStatus.set(rsvp.eventId, rsvp.status));
      }

      const formatted = page.map((ev) => {
        const status = attendeeStatus.get(ev.id);
        const isHost = currentUserId === ev.hostId;
        return {
          ...cardOf(ev, ev._count.attendees, {
            isHost,
            approved: status === 'APPROVED',
          }),
          isGoing: status === 'APPROVED',
          rsvpStatus: status ?? null,
        };
      });

      return res.status(200).json({
        success: true,
        count: formatted.length,
        pagination: {
          limit,
          hasMore,
          nextCursor:
            hasMore && rawPage.length > 0
              ? `${rawPage[rawPage.length - 1].startsAt.toISOString()}|${rawPage[rawPage.length - 1].id}`
              : null,
        },
        data: formatted,
      });
    } catch (err) {
      next(err);
    }
  },

  async getEventById(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const currentUserId = req.user?.id;
      const { id } = req.params;

      // Base event metadata is shared across anonymous, member and host views
      // through the L1+Redis detail cache; attendees are NEVER joined here.
      const ev = await getOrLoadEventDetail(
        id,
        () =>
          prisma.event.findUnique({
            where: { id },
            select: EVENT_CARD_SELECT,
          }) as Promise<CachedEventRow | null>
      );

      if (!ev || ev.hiddenAt) {
        return res.status(404).json({ success: false, message: 'Event not found' });
      }

      const isHost = currentUserId === ev.hostId;
      let viewerStatus: string | null = null;
      let attendees: Array<{
        userId: string;
        status: string;
        decidedAt: Date | null;
        decisionReason: string | null;
        checkedInAt: Date | null;
        user: {
          id: string;
          name: string;
          age: number | null;
          avatarUrl: string;
          isVerified: boolean;
          deletedAt: Date | null;
          bio: string;
          interests: string;
          languages: string;
          city: string;
          createdAt: Date;
        };
      }> = [];

      if (currentUserId && !isHost) {
        // Non-host members only need a single primary-key lookup for their own
        // RSVP row instead of joining the entire attendee + User list.
        const [blocked, viewerAttendee] = await Promise.all([
          isBlockedPair(currentUserId, ev.hostId),
          prisma.eventAttendee.findUnique({
            where: { eventId_userId: { eventId: id, userId: currentUserId } },
            select: { status: true },
          }),
        ]);
        if (blocked) {
          // Do not confirm that the event exists to a blocked pair.
          return res.status(404).json({ success: false, message: 'Event not found' });
        }
        viewerStatus = viewerAttendee?.status ?? null;
      } else if (isHost) {
        attendees = await prisma.eventAttendee.findMany({
          where: { eventId: id },
          select: {
            userId: true,
            status: true,
            decidedAt: true,
            decisionReason: true,
            checkedInAt: true,
            user: {
              select: {
                id: true,
                name: true,
                age: true,
                avatarUrl: true,
                isVerified: true,
                deletedAt: true,
                bio: true,
                interests: true,
                languages: true,
                city: true,
                createdAt: true,
              },
            },
          },
        });
        viewerStatus =
          attendees.find((attendee) => attendee.userId === currentUserId)?.status ?? null;
      }

      const isGoing = viewerStatus === 'APPROVED';
      const approved = isHost || isGoing;

      // Host-only decision context. It is deliberately assembled here rather
      // than exposed on the user/profile API: another member must never learn
      // that a host is evaluating them, or receive this host's aggregate view.
      // Only current requests need the expensive aggregates.
      const pendingGuestIds = isHost
        ? attendees
            .filter(
              (attendee) =>
                attendee.userId !== ev.hostId &&
                attendee.status === 'PENDING' &&
                attendee.user.deletedAt === null
            )
            .map((attendee) => attendee.userId)
        : [];
      const guestContexts = new Map<
        string,
        {
          bio: string;
          interests: string[];
          languages: string[];
          city: string;
          memberSince: string;
          hostedEventCount: number;
          approvedRsvpCount: number;
          sharedEventCount: number;
          sharedEvents: Array<{ id: string; title: string; startsAt: string }>;
          attendance: AttendanceSummary;
        }
      >();

      if (pendingGuestIds.length > 0) {
        const now = new Date();
        // "Current" uses the same end-aware rule as the event feed: an event
        // that started but has not ended is still current. A past row is not
        // attendance history we can promise in phase 1.
        const currentEvent: Prisma.EventWhereInput = {
          hiddenAt: null,
          cancelledAt: null,
          OR: [
            { endsAt: { gt: now } },
            { endsAt: null, startsAt: { gte: now } },
          ],
        };
        const [hostedCounts, approvedRows, attendanceByUser] = await Promise.all([
          prisma.event.groupBy({
            by: ['hostId'],
            // Cancelled events are not evidence that someone has hosted.
            where: { hostId: { in: pendingGuestIds }, hiddenAt: null, cancelledAt: null },
            _count: { _all: true },
          }),
          prisma.eventAttendee.findMany({
            where: {
              userId: { in: pendingGuestIds },
              status: 'APPROVED',
              eventId: { not: id },
              event: currentEvent,
            },
            select: {
              userId: true,
              event: {
                select: {
                  id: true,
                  title: true,
                  startsAt: true,
                  hostId: true,
                  // The viewer is a participant in a third-party event only
                  // when they have their own approved attendance row there.
                  attendees: {
                    where: { userId: ev.hostId, status: 'APPROVED' },
                    select: { id: true },
                  },
                },
              },
            },
            orderBy: { event: { startsAt: 'asc' } },
          }),
          attendanceSummariesFor(pendingGuestIds),
        ]);

        const hostedByUser = new Map(
          hostedCounts.map((row) => [row.hostId, row._count._all])
        );
        const approvedByUser = new Map<string, number>();
        const sharedByUser = new Map<
          string,
          Array<{ id: string; title: string; startsAt: string }>
        >();
        const addShared = (
          userId: string,
          event: { id: string; title: string; startsAt: Date }
        ) => {
          const entries = sharedByUser.get(userId) || [];
          if (!entries.some((entry) => entry.id === event.id)) {
            entries.push({
              id: event.id,
              title: event.title,
              startsAt: event.startsAt.toISOString(),
            });
          }
          sharedByUser.set(userId, entries);
        };
        for (const row of approvedRows) {
          const event = row.event;
          if (!event) continue;
          // An auto-created attendee row on the guest's own event is hosting,
          // not an RSVP. It must not inflate the approved-RSVP signal.
          if (event.hostId !== row.userId) {
            approvedByUser.set(row.userId, (approvedByUser.get(row.userId) || 0) + 1);
          }
          const mutual =
            event.hostId === ev.hostId || event.attendees.length > 0;
          if (!mutual) continue;
          addShared(row.userId, event);
        }

        for (const attendee of attendees) {
          if (attendee.status !== 'PENDING' || attendee.user.deletedAt) continue;
          const user = attendee.user;
          const shared = [...(sharedByUser.get(attendee.userId) || [])].sort((a, b) =>
            a.startsAt.localeCompare(b.startsAt)
          );
          guestContexts.set(attendee.userId, {
            bio: user.bio,
            interests: commaList(user.interests),
            languages: commaList(user.languages),
            city: user.city,
            memberSince: user.createdAt.toISOString(),
            hostedEventCount: hostedByUser.get(attendee.userId) || 0,
            approvedRsvpCount: approvedByUser.get(attendee.userId) || 0,
            // Keep the returned list short enough to read, but never hide the
            // fact that the signal was truncated.
            sharedEventCount: shared.length,
            sharedEvents: shared.slice(0, SHARED_EVENT_CONTEXT_LIMIT),
            attendance: attendanceByUser.get(attendee.userId)!,
          });
        }
      }

      return res.status(200).json({
        success: true,
        data: {
          ...cardOf(ev, ev._count.attendees, { isHost, approved }),
          isGoing,
          rsvpStatus: viewerStatus,
          isHost,
          // Only the host gets a guest list. Other members see the count.
          ...(isHost
            ? {
                attendees: attendees
                  .filter((attendee) => attendee.userId !== ev.hostId)
                  .map((attendee) => ({
                    id: attendee.user.id,
                    name: attendee.user.name,
                    age: attendee.user.age,
                    avatarUrl: attendee.user.avatarUrl,
                    isVerified: attendee.user.isVerified,
                    deleted: attendee.user.deletedAt !== null,
                    status: attendee.status,
                    decidedAt: attendee.decidedAt?.toISOString() ?? null,
                    decisionReason: attendee.decisionReason,
                    checkedInAt: attendee.checkedInAt?.toISOString() ?? null,
                    ...(guestContexts.has(attendee.userId)
                      ? { context: guestContexts.get(attendee.userId) }
                      : {}),
                  })),
              }
            : {}),
        },
      });
    } catch (err) {
      next(err);
    }
  },

  async calendar(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const event = await prisma.event.findUnique({
        where: { id },
        select: {
          id: true,
          hostId: true,
          title: true,
          description: true,
          venue: true,
          publicArea: true,
          privateVenue: true,
          privateVenueHistory: true,
          privateDetails: true,
          isDemo: true,
          joinPolicy: true,
          city: true,
          startsAt: true,
          endsAt: true,
          cancelledAt: true,
          hiddenAt: true,
        },
      });
      if (!event) return res.status(404).json({ success: false, message: 'Event not found' });
      if (event.hiddenAt) return res.status(404).json({ success: false, message: 'Event not found' });

      if (req.user?.id && (await isBlockedPair(req.user.id, event.hostId))) {
        // The calendar is public by link, but a blocked pair must not keep
        // reading the host's event metadata through this side door.
        return res.status(404).json({ success: false, message: 'Event not found' });
      }

      const viewerId = req.user?.id;
      const viewerAttendee = viewerId
        ? await prisma.eventAttendee.findUnique({
            where: { eventId_userId: { eventId: id, userId: viewerId } },
            select: { status: true },
          })
        : null;
      const approved = viewerId === event.hostId || viewerAttendee?.status === 'APPROVED';
      const rawLang = req.query.lang;
      const lang: CalendarLanguage =
        rawLang === 'sv' || rawLang === 'en' ? rawLang : 'fa';
      const copy = eventIcsCopy(event, Boolean(approved));
      const safeEvent = {
        ...event,
        ...copy,
      };
      // Only events with a public page may link to it; demo rows and
      // invite-only events fall back to the localized events list.
      const publicPage = !event.isDemo && event.joinPolicy !== 'INVITE_ONLY';

      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="tillsamanas-${event.id}.ics"`);
      // Historical private venues stay private too: an old or partial meeting
      // point must never be replayed from a shared public cache.
      const hasPrivateVenueHistory = eventPrivateVenues(event).length > 0;
      res.setHeader(
        'Cache-Control',
        event.privateVenue ||
          event.privateDetails ||
          event.joinPolicy !== 'OPEN' ||
          hasPrivateVenueHistory
          ? 'private, no-store'
          : 'public, max-age=60'
      );
      return res.status(200).send(eventCalendarIcs(safeEvent, lang, { publicPage }));
    } catch (err) {
      next(err);
    }
  },
};
