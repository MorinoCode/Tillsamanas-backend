import { Router } from 'express';
import { AppealsController } from './appeals.controller';
import { appealLimiter } from '../../middlewares/rateLimit';

const router = Router();

// Public by design: the signed link from the suspension email is the
// capability, because suspension revokes every member session.
router.get('/', AppealsController.show as any);
router.post('/', appealLimiter, AppealsController.submit as any);

export const appealRoutes = router;
