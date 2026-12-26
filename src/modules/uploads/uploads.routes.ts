import express, { Router } from 'express';
import { requireAuth } from '../../middlewares/auth';
import { eventLimiter } from '../../middlewares/rateLimit';
import { MAX_UPLOAD_BYTES } from '../../services/imageUpload';
import { UploadsController } from './uploads.controller';

const router = Router();

const rawImageBody = express.raw({
  type: ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'],
  limit: MAX_UPLOAD_BYTES + 1024,
});

router.post(
  '/image',
  requireAuth as any,
  eventLimiter,
  rawImageBody,
  UploadsController.uploadImage as any
);

export const uploadRoutes = router;
