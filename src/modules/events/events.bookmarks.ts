import { NextFunction, Response } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { cardOf, EVENT_CARD_SELECT, isBlockedPair } from './events.shared';

export const bookmarkHandlers = {
  /** GET /api/v1/events/bookmarks */
  async listBookmarks(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const rows = await prisma.eventBookmark.findMany({
        where: {
          userId,
          event: {
            hiddenAt: null,
            host: {
              is: {
                blocksMade: { none: { blockedId: userId } },
                blocksReceived: { none: { blockerId: userId } },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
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
