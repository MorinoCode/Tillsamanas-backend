import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';

function parseData(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

export const NotificationsController = {
  async list(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const [notifications, unreadCount] = await Promise.all([
        prisma.notification.findMany({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          take: 50,
          select: { id: true, type: true, data: true, readAt: true, createdAt: true },
        }),
        prisma.notification.count({ where: { userId, readAt: null } }),
      ]);

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({
        success: true,
        unreadCount,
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
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },

  async markAllRead(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      await prisma.notification.updateMany({
        where: { userId: req.user!.id, readAt: null },
        data: { readAt: new Date() },
      });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },
};
