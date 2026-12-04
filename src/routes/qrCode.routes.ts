import { Router } from 'express';
import { QrCodeController } from '../controllers/qrCode.controller';
import { requireAuth } from '../middleware/auth';
import { requireCanCreateQrCodes } from '../middleware/requireCanCreateQrCodes';
import { asyncHandler } from '../middleware/asyncHandler';
import { publicReadRateLimit, writeRateLimit } from '../middleware/writeRateLimit';

const router = Router();
const c = new QrCodeController();

/** Creator CRUD — static paths before `/:code/preview`. */
router.post('/', requireAuth, requireCanCreateQrCodes, writeRateLimit, asyncHandler(c.create));
router.get('/mine', requireAuth, requireCanCreateQrCodes, asyncHandler(c.listMine));
router.get('/mine/:id', requireAuth, requireCanCreateQrCodes, asyncHandler(c.getMine));
router.patch(
  '/mine/:id',
  requireAuth,
  requireCanCreateQrCodes,
  writeRateLimit,
  asyncHandler(c.updateMine)
);
router.delete(
  '/mine/:id',
  requireAuth,
  requireCanCreateQrCodes,
  writeRateLimit,
  asyncHandler(c.revokeMine)
);

/** Public preview — no auth, zero writes. */
router.get('/:code/preview', publicReadRateLimit, asyncHandler(c.preview));
router.post('/scan', requireAuth, writeRateLimit, asyncHandler(c.scan));

export default router;
