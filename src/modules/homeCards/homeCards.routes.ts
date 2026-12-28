import { Router } from 'express';
import { HomeCardsController } from './homeCards.controller';

const router = Router();

router.get('/', HomeCardsController.list);

export const homeCardRoutes = router;
