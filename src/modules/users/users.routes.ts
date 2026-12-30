import { Router } from 'express';
import { UsersController } from './users.controller';
import { AccountSecurityController } from './accountSecurity.controller';
import { requireAccount, requireAuth } from '../../middlewares/auth';
import { messageLimiter, nearbyLimiter, securityLimiter } from '../../middlewares/rateLimit';

const router = Router();

// Public: first name, photo, city and interests of a few members, nothing else.
router.get('/preview', UsersController.getPreview);

// Members-only discovery: full profiles never reach a guest.
router.get('/random', requireAuth as any, UsersController.getRandom as any);

// Everything below requires a session. Only the member's own account routes
// work before onboarding is done.
router.get('/me', requireAccount as any, UsersController.getMe as any);
router.put('/me', requireAccount as any, messageLimiter, UsersController.updateMe as any);
router.get('/me/export', requireAccount as any, securityLimiter, UsersController.exportMe as any);
router.get('/me/sessions', requireAccount as any, AccountSecurityController.listSessions as any);
router.delete('/me/sessions/:id', requireAccount as any, AccountSecurityController.revokeSession as any);
router.post(
  '/me/sessions/revoke-others',
  requireAccount as any,
  securityLimiter,
  AccountSecurityController.revokeOtherSessions as any
);
router.post(
  '/me/email-change',
  requireAccount as any,
  securityLimiter,
  AccountSecurityController.requestEmailChange as any
);
router.post('/me/host-review', requireAuth as any, securityLimiter, UsersController.requestHostReview as any);
router.delete('/me', requireAccount as any, securityLimiter, UsersController.deleteMe as any);
router.get('/nearby', requireAuth as any, nearbyLimiter, UsersController.getNearby as any);
router.get('/me/blocks', requireAuth as any, UsersController.listBlocks as any);
router.get('/me/following', requireAuth as any, UsersController.listFollowing as any);
router.post('/:id/block', requireAuth as any, messageLimiter, UsersController.blockUser as any);
router.delete('/:id/block', requireAuth as any, messageLimiter, UsersController.unblockUser as any);
router.post('/:id/follow', requireAuth as any, messageLimiter, UsersController.followHost as any);
router.delete('/:id/follow', requireAuth as any, messageLimiter, UsersController.unfollowHost as any);
router.get('/:id', requireAuth as any, UsersController.getUserById as any);

export const userRoutes = router;
