import { Router } from 'express';
import { GamificationConfigController } from '../controllers/gamificationConfig.controller';
import { asyncHandler } from '../middleware/asyncHandler';

const router = Router();
const controller = new GamificationConfigController();

/** GET /gamification/rules — public XP config (no auth, no DB). */
router.get('/rules', asyncHandler(controller.getRules));

export default router;
