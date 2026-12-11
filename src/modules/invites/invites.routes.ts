import { Router } from 'express';
import { InvitesController } from './invites.controller';
import { requireAuth } from '../../middlewares/auth';
import { inviteLimiter } from '../../middlewares/rateLimit';

const router = Router();

router.use(requireAuth as any);

router.get('/', InvitesController.listInvites as any);
router.post('/', inviteLimiter, InvitesController.sendInvite as any);
router.patch('/:id/accept', InvitesController.acceptInvite as any);
router.patch('/:id/decline', InvitesController.declineInvite as any);

export const inviteRoutes = router;

