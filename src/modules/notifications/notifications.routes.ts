import { Router } from 'express';
import { NotificationsController } from './notifications.controller';
import { requireAuth } from '../../middlewares/auth';

const router = Router();

router.use(requireAuth as any);
router.get('/', NotificationsController.list as any);
router.post('/read-all', NotificationsController.markAllRead as any);
router.patch('/:id/read', NotificationsController.markRead as any);

export const notificationRoutes = router;
