import { Router } from 'express';
import { NotificationsController } from './notifications.controller';
import { pushNotificationHandlers } from './notifications.push';
import { requireAuth } from '../../middlewares/auth';
import { eventLimiter } from '../../middlewares/rateLimit';

const router = Router();

router.use(requireAuth as any);
router.get('/', NotificationsController.list as any);
router.post('/read-all', NotificationsController.markAllRead as any);
router.get('/push/vapid-key', pushNotificationHandlers.getVapidKey as any);
router.post('/push/subscribe', eventLimiter, pushNotificationHandlers.subscribe as any);
router.delete('/push/subscribe', eventLimiter, pushNotificationHandlers.unsubscribe as any);
router.patch('/:id/read', NotificationsController.markRead as any);

export const notificationRoutes = router;
