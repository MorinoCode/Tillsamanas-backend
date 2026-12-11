import { Router } from 'express';
import { MetaController } from './meta.controller';

const router = Router();

router.get('/guidelines', MetaController.guidelines);
router.get('/cities', MetaController.cities);

export const metaRoutes = router;
