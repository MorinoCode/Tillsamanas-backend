import { Router } from 'express';
import { ReportsController } from './reports.controller';
import { requireAuth } from '../../middlewares/auth';
import { securityLimiter } from '../../middlewares/rateLimit';

const router = Router();

router.use(requireAuth as any);
router.post('/', securityLimiter, ReportsController.createReport as any);

export const reportRoutes = router;
