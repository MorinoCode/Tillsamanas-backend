import { NextFunction, Response } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { getBlockedIdsForViewer } from '../../services/nearbyCache';
import { cardOf, EVENT_CARD_SELECT, isBlockedPair } from './events.shared';

const DEFAULT_BOOKMARK_LIMIT = 50;
const MAX_BOOKMARK_LIMIT = 100;

function parseBookmarkCursor(
  raw: unknown
): { createdAt: Date; eventId: string } | null | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const [instant, eventId] = raw.split('|');
  const createdAt = new Date(instant);
  return eventId && !Number.isNaN(createdAt.getTime()) ? { createdAt, eventId } : null;
}

export const bookmarkHandlers = {
  /** GET /api/v1/events/bookmarks */
  async listBookmarks(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const query = req.query ?? {};
      const parsedLimit = parseInt(query.limit as string, 10);
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(MAX_BOOKMARK_LIMIT, Math.max(1, parsedLimit))
        : DEFAULT_BOOKMARK_LIMIT;
      const cursor = parseBookmarkCursor(query.cursor);
      if (cursor === null) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }

      const blockedIds = [...(await getBlockedIdsForViewer(userId))];
      const rawRows = await prisma.eventBookmark.findMany({
        where: {
          userId,
          ...(cursor
            ? {
                OR: [
                  { createdAt: { lt: cursor.createdAt } },
                  { createdAt: cursor.createdAt, eventId: { lt: cursor.eventId } },
                ],
              }
            : {}),
          event: {
            hiddenAt: null,
            ...(blockedIds.length > 0 ? { hostId: { notIn: blockedIds } } : {}),
          },
        },
        orderBy: [{ createdAt: 'desc' }, { eventId: 'desc' }],
        take: limit + 1,
        select: {
          eventId: true,
          createdAt: true,
          event: {
            select: {
              ...EVENT_CARD_SELECT,
              attendees: { where: { userId }, select: { status: true } },
            },
          },
        },
      });

      const hasMore = rawRows.length > limit;
      const rows = hasMore ? rawRows.slice(0, limit) : rawRows;
      const last = rows[rows.length - 1];

      const data = rows.map((row) => {
        const viewerStatus = row.event.attendees?.[0]?.status ?? null;
        return {
          ...cardOf(row.event, row.event._count.attendees, {
            isHost: row.event.hostId === userId,
            approved: viewerStatus === 'APPROVED',
          }),
          isGoing: viewerStatus === 'APPROVED',
          rsvpStatus: viewerStatus,
          isBookmarked: true,
          bookmarkedAt: row.createdAt.toISOString(),
        };
      });

      return res.status(200).json({
        success: true,
        count: data.length,
        pagination: {
          limit,
          hasMore,
          nextCursor:
            hasMore && last ? `${last.createdAt.toISOString()}|${last.eventId}` : null,
        },
        eventIds: rows.map((r) => r.eventId),
        data,
      });
    } catch (err) {
      next(err);
    }
  },

  /** POST /api/v1/events/:id/bookmark */
  async bookmarkEvent(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params;
      const event = await prisma.event.findUnique({
        where: { id },
        select: { id: true, hostId: true, hiddenAt: true },
      });
      if (!event || event.hiddenAt || (await isBlockedPair(userId, event.hostId))) {
        return res.status(404).json({ success: false, message: 'Event not found' });
      }
      await prisma.eventBookmark.upsert({
        where: { userId_eventId: { userId, eventId: id } },
        create: { userId, eventId: id },
        update: {},
      });
      return res.status(201).json({ success: true, data: { eventId: id, bookmarked: true } });
    } catch (err) {
      next(err);
    }
  },

  /** DELETE /api/v1/events/:id/bookmark */
  async unbookmarkEvent(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params;
      await prisma.eventBookmark.deleteMany({
        where: { userId, eventId: id },
      });
      return res.status(200).json({ success: true, data: { eventId: id, bookmarked: false } });
    } catch (err) {
      next(err);
    }
  },
};
