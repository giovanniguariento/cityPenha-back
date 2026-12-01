/**
 * Scan autenticado de QR Code de check-in.
 */
import type { Request, Response } from 'express';
import type { ZodError, ZodType } from 'zod';
import { sendJsonSuccess } from '../lib/apiResponse';
import { unauthorized, validationError } from '../lib/httpErrors';
import { gamification } from '../services';
import { qrCodeService } from '../services/qrCode.service';
import { qrCodeScanBodySchema } from '../services/qrCode.schemas';

function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const err = result.error as ZodError;
    throw validationError('Invalid payload', { issues: err.issues });
  }
  return result.data;
}

export class QrCodeController {
  scan = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');

    const { code } = parseBody(qrCodeScanBodySchema, req.body);
    const result = await qrCodeService.scan(user.id, code);

    // Sempre notifica (inclusive already_scanned_today) para idempotência do ledger.
    const snapshot = await gamification.notify('qr.scan.added', {
      userId: user.id,
      qrScanId: result.qrScanId,
      qrCodeId: result.qrCodeId,
      experienceId: result.experience.id,
    });

    const qrReward = snapshot.rewards.find(
      (r) => r.reason === 'granted' && r.source.startsWith(`QR_SCAN:${result.qrCodeId}:`)
    );
    const hasPositiveQrReward = result.xpGranted > 0 || result.coinsGranted > 0;
    const status = hasPositiveQrReward
      ? qrReward
        ? ('granted' as const)
        : ('already_scanned_today' as const)
      : result.newlyCreated
        ? ('granted' as const)
        : ('already_scanned_today' as const);

    sendJsonSuccess(res, {
      status,
      xpGranted: result.xpGranted,
      coinsGranted: result.coinsGranted,
      experience: result.experience,
      missions: snapshot.missions,
      badges: snapshot.badges,
      level: snapshot.level,
      user: snapshot.user,
      completedMissionsCount: snapshot.completedMissionsCount,
      rewards: status === 'already_scanned_today' ? [] : snapshot.rewards,
    });
  };
}
