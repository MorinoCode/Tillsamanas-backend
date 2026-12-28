import type { Prisma } from '@prisma/client';
import { NextFunction, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { cardOf, EVENT_CARD_SELECT } from './events.shared';

const PAGE_SIZE = 20;
const querySchema = z.object({
  tab: z.enum(['going', 'hosting', 'waiting', 'saved', 'past']),
  cursor: z.string().max(200).optional(),
});

function parseCursor(raw: string | undefined): { startsAt: Date; id: string } | null | undefined {
  if (!raw) return undefined;
  const [instant, id] = raw.split('|');
  const startsAt = new Date(instant);
  return id && !Number.isNaN(startsAt.getTime()) ? { startsAt, id } : null;
}

/** GET /api/v1/events/mine?tab=going|hosting|waiting|saved|past */
export async function listMyEvents(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const parsed = querySchema.safeParse(req.query);
    const cursor = parsed.success ? parseCursor(parsed.data.cursor) : null;
    if (!parsed.success || cursor === null) {
      return res.status(400).json({ success: false, message: 'Invalid tab or cursor' });
    }
    const { tab } = parsed.data;
    const now = new Date();
    const ended: Prisma.EventWhereInput = {
      OR: [{ endsAt: { lte: now } }, { endsAt: null, startsAt: { lte: now } }],
    };
    // Not `NOT: ended`: with no endsAt that is NULL in SQL and drops the row.
    const upcoming: Prisma.EventWhereInput = {
      OR: [{ endsAt: { gt: now } }, { endsAt: null, startsAt: { gt: now } }],
    };
    const going: Prisma.EventWhereInput = { attendees: { some: { userId, status: 'APPROVED' } } };
    const tabWhere: Record<typeof tab, Prisma.EventWhereInput> = {
      going: { ...going, hostId: { not: userId }, AND: upcoming },
      hosting: { hostId: userId, AND: upcoming },
      waiting: {
        attendees: { some: { userId, status: { in: ['PENDING', 'WAITLISTED'] } } },
        AND: upcoming,
      },
      saved: { bookmarks: { some: { userId } } },
      past: { AND: [ended, { OR: [{ hostId: userId }, going] }] },
    };
    const newestFirst = tab === 'past' || tab === 'saved';

    const rows = await prisma.event.findMany({
      where: {
        AND: [
          { hiddenAt: null },
          {
            host: {
              is: {
                blocksMade: { none: { blockedId: userId } },
                blocksReceived: { none: { blockerId: userId } },
              },
            },
          },
          tabWhere[tab],
          ...(cursor
            ? [
                {
                  OR: [
                    { startsAt: newestFirst ? { lt: cursor.startsAt } : { gt: cursor.startsAt } },
                    { startsAt: cursor.startsAt, id: { gt: cursor.id } },
                  ],
                },
              ]
            : []),
        ],
      },
      select: {
        ...EVENT_CARD_SELECT,
        attendees: { where: { userId }, select: { status: true } },
        bookmarks: { where: { userId }, select: { id: true } },
      },
      orderBy: [{ startsAt: newestFirst ? 'desc' : 'asc' }, { id: 'asc' }],
      take: PAGE_SIZE + 1,
    });
    const page = rows.slice(0, PAGE_SIZE);
    const last = page[page.length - 1];

    const hostedIds = page.filter((event) => event.hostId === userId).map((event) => event.id);
    const pending = hostedIds.length
      ? await prisma.eventAttendee.groupBy({
          by: ['eventId'],
          where: { eventId: { in: hostedIds }, status: 'PENDING' },
          _count: { _all: true },
        })
      : [];
    const pendingByEvent = new Map(pending.map((row) => [row.eventId, row._count._all]));

    return res.status(200).json({
      success: true,
      pagination: {
        nextCursor:
          rows.length > PAGE_SIZE ? `${last.startsAt.toISOString()}|${last.id}` : null,
      },
      data: page.map((event) => {
        const status = event.attendees[0]?.status ?? null;
        const isHost = event.hostId === userId;
        return {
          ...cardOf(event, event._count.attendees, { isHost, approved: status === 'APPROVED' }),
          isGoing: status === 'APPROVED',
          rsvpStatus: status,
          isHost,
          isBookmarked: event.bookmarks.length > 0,
          ...(isHost ? { pendingRequests: pendingByEvent.get(event.id) ?? 0 } : {}),
        };
      }),
    });
  } catch (err) {
    next(err);
  }
}
