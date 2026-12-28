import { Router } from 'express';
import { HomeMembersController } from './homeMembers.controller';

const router = Router();

router.get('/', HomeMembersController.list);

export const homeMemberRoutes = router;
