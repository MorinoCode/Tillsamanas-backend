import { NextFunction, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import {
  getVapidPublicKey,
  isPushConfigured,
  isPushServiceEndpoint,
} from '../../services/pushNotifications';

const MAX_SUBSCRIPTIONS_PER_USER = 10;

const subscribeSchema = z
  .object({
    platform: z.enum(['web', 'android', 'ios']).default('web'),
    endpoint: z
      .string()
      .trim()
      .min(10)
      .max(2000)
      .refine(isPushServiceEndpoint, { message: 'Push endpoint must belong to a browser push service' }),
    p256dh: z.string().trim().min(1).max(500).optional(),
    auth: z.string().trim().min(1).max(500).optional(),
    fcmToken: z.string().trim().min(1).max(1000).optional(),
  })
  .refine(
    (v) =>
      v.platform === 'web'
        ? Boolean(v.p256dh && v.auth)
        : Boolean(v.fcmToken),
    { message: 'Missing push keys or device token for the selected platform' }
  );

const unsubscribeSchema = z.object({
  endpoint: z.string().trim().min(10).max(2000),
});

export const pushNotificationHandlers = {
  /** GET /api/v1/notifications/push/vapid-key */
  async getVapidKey(_req: AuthenticatedRequest, res: Response) {
    const publicKey = getVapidPublicKey();
    return res.status(200).json({
      success: true,
      data: {
        enabled: isPushConfigured(),
        publicKey,
      },
    });
  },

  /** POST /api/v1/notifications/push/subscribe */
  async subscribe(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const parsed = subscribeSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: parsed.error.issues[0]?.message || 'Invalid push subscription',
        });
      }
      const userId = req.user!.id;
      if (typeof prisma.pushSubscription?.count === 'function') {
        const count = await prisma.pushSubscription.count({
          where: { userId, endpoint: { not: parsed.data.endpoint } },
        });
        if (count >= MAX_SUBSCRIPTIONS_PER_USER) {
          return res.status(409).json({
            success: false,
            code: 'PUSH_LIMIT_REACHED',
            message: 'Maximum push device subscriptions reached.',
          });
        }
      }
      const userAgent =
        typeof req.headers['user-agent'] === 'string'
          ? req.headers['user-agent'].slice(0, 200)
          : null;

      await prisma.pushSubscription.upsert({
        where: { endpoint: parsed.data.endpoint },
        create: {
          userId,
          platform: parsed.data.platform,
          endpoint: parsed.data.endpoint,
          p256dh: parsed.data.p256dh ?? null,
          auth: parsed.data.auth ?? null,
          fcmToken: parsed.data.fcmToken ?? null,
          userAgent,
        },
        update: {
          userId,
          platform: parsed.data.platform,
          p256dh: parsed.data.p256dh ?? null,
          auth: parsed.data.auth ?? null,
          fcmToken: parsed.data.fcmToken ?? null,
          userAgent,
        },
      });

      return res.status(201).json({
        success: true,
        data: { subscribed: true, platform: parsed.data.platform },
      });
    } catch (err) {
      next(err);
    }
  },

  /** DELETE /api/v1/notifications/push/subscribe */
  async unsubscribe(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const parsed = unsubscribeSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, message: 'Endpoint is required' });
      }
      await prisma.pushSubscription.deleteMany({
        where: { userId: req.user!.id, endpoint: parsed.data.endpoint },
      });
      return res.status(200).json({ success: true, data: { subscribed: false } });
    } catch (err) {
      next(err);
    }
  },
};
