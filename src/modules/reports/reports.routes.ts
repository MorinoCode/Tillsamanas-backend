import { Router } from 'express';
import { ReportsController } from './reports.controller';
import { requireAuth } from '../../middlewares/auth';

const router = Router();

router.use(requireAuth as any);
router.post('/', ReportsController.createReport as any);

export const reportRoutes = router;
