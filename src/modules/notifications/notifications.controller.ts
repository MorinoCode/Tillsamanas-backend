import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import {
  getCachedUnreadNotificationCount,
  invalidateUnreadNotificationCache,
} from '../../services/publicContentCache';

const DEFAULT_NOTIFICATION_LIMIT = 50;
const MAX_NOTIFICATION_LIMIT = 100;

function parseData(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function parseNotificationCursor(
  raw: unknown
): { createdAt: Date; id: string } | null | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const [instant, id] = raw.split('|');
  const createdAt = new Date(instant);
  return id && !Number.isNaN(createdAt.getTime()) ? { createdAt, id } : null;
}

export const NotificationsController = {
  async list(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const parsedLimit = parseInt(req.query.limit as string, 10);
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(MAX_NOTIFICATION_LIMIT, Math.max(1, parsedLimit))
        : DEFAULT_NOTIFICATION_LIMIT;
      const cursor = parseNotificationCursor(req.query.cursor);
      if (cursor === null) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }

      const [rows, unreadCount] = await Promise.all([
        prisma.notification.findMany({
          where: {
            userId,
            ...(cursor
              ? {
                  OR: [
                    { createdAt: { lt: cursor.createdAt } },
                    { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                  ],
                }
              : {}),
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit + 1,
          select: { id: true, type: true, data: true, readAt: true, createdAt: true },
        }),
        getCachedUnreadNotificationCount(userId, () =>
          prisma.notification.count({ where: { userId, readAt: null } })
        ),
      ]);

      const hasMore = rows.length > limit;
      const notifications = hasMore ? rows.slice(0, limit) : rows;
      const last = notifications[notifications.length - 1];

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({
        success: true,
        unreadCount,
        pagination: {
          limit,
          hasMore,
          nextCursor:
            hasMore && last ? `${last.createdAt.toISOString()}|${last.id}` : null,
        },
        data: notifications.map((notification) => ({
          ...notification,
          data: parseData(notification.data),
          createdAt: notification.createdAt.toISOString(),
          readAt: notification.readAt?.toISOString() ?? null,
        })),
      });
    } catch (err) {
      next(err);
    }
  },

  async markRead(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params;
      const result = await prisma.notification.updateMany({
        where: { id, userId },
        data: { readAt: new Date() },
      });
      if (result.count === 0) {
        return res.status(404).json({ success: false, message: 'Notification not found' });
      }
      await invalidateUnreadNotificationCache(userId);
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },

  async markAllRead(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      await prisma.notification.updateMany({
        where: { userId, readAt: null },
        data: { readAt: new Date() },
      });
      await invalidateUnreadNotificationCache(userId);
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },
};
