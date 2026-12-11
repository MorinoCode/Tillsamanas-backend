import { Router } from 'express';
import { ChatController } from './chat.controller';
import { requireAuth } from '../../middlewares/auth';
import { messageLimiter } from '../../middlewares/rateLimit';

const router = Router();

router.use(requireAuth as any);

router.get('/conversations', ChatController.listConversations as any);
router.get('/conversations/:id/messages', ChatController.getMessages as any);
router.post('/conversations/:id/messages', messageLimiter, ChatController.sendMessage as any);

export const chatRoutes = router;

