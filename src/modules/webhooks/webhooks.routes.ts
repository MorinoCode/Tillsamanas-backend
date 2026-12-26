import { Router, type NextFunction, type Request, type Response } from 'express';
import { WebhooksController } from './webhooks.controller';

const router = Router();

/**
 * Express 4 does not catch a rejected async handler; without this boundary a
 * transient database failure escapes to `unhandledRejection`, which exits the
 * API process instead of answering 500 and recording the error.
 */
function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };
}

router.post('/email', asyncHandler(WebhooksController.email));

export const webhookRoutes = router;
