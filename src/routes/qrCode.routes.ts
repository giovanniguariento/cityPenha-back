import { Router } from 'express';
import { QrCodeController } from '../controllers/qrCode.controller';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';
import { writeRateLimit } from '../middleware/writeRateLimit';

const router = Router();
const c = new QrCodeController();

router.post('/scan', requireAuth, writeRateLimit, asyncHandler(c.scan));

export default router;