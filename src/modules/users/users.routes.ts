import { Router } from 'express';
import { UsersController } from './users.controller';
import { AccountSecurityController } from './accountSecurity.controller';
import { requireAuth } from '../../middlewares/auth';
import { securityLimiter } from '../../middlewares/rateLimit';

const router = Router();

// Members-only discovery. Guests used to receive real profiles with no opt-in;
// the landing page hides the member strip for them instead.
router.get('/random', requireAuth as any, UsersController.getRandom as any);

// Everything below requires a session.
router.get('/me', requireAuth as any, UsersController.getMe as any);
router.put('/me', requireAuth as any, UsersController.updateMe as any);
router.get('/me/export', requireAuth as any, UsersController.exportMe as any);
router.get('/me/sessions', requireAuth as any, AccountSecurityController.listSessions as any);
router.delete('/me/sessions/:id', requireAuth as any, AccountSecurityController.revokeSession as any);
router.post(
  '/me/sessions/revoke-others',
  requireAuth as any,
  AccountSecurityController.revokeOtherSessions as any
);
router.post(
  '/me/email-change',
  requireAuth as any,
  securityLimiter,
  AccountSecurityController.requestEmailChange as any
);
router.post('/me/host-review', requireAuth as any, UsersController.requestHostReview as any);
router.delete('/me', requireAuth as any, UsersController.deleteMe as any);
router.get('/nearby', requireAuth as any, UsersController.getNearby as any);
router.get('/me/blocks', requireAuth as any, UsersController.listBlocks as any);
router.post('/:id/block', requireAuth as any, UsersController.blockUser as any);
router.delete('/:id/block', requireAuth as any, UsersController.unblockUser as any);
router.get('/:id', requireAuth as any, UsersController.getUserById as any);

export const userRoutes = router;
