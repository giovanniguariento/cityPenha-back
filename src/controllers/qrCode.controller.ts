/**
 * Preview/scan públicos + CRUD de QR para criadores (canCreateQrCodes).
 */
import type { Request, Response } from 'express';
import type { ZodError, ZodType } from 'zod';
import { sendJsonSuccess } from '../lib/apiResponse';
import { notFound, unauthorized, validationError } from '../lib/httpErrors';
import { gamification } from '../services';
import { qrCodeService } from '../services/qrCode.service';
import {
  qrCodeCreateSchema,
  qrCodeScanBodySchema,
  qrCodeUpdateSchema,
} from '../services/qrCode.schemas';

function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const err = result.error as ZodError;
    throw validationError('Invalid payload', { issues: err.issues });
  }
  return result.data;
}

export class QrCodeController {
  create = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const input = parseBody(qrCodeCreateSchema, req.body);
    const item = await qrCodeService.createForCreator(user.id, input);
    sendJsonSuccess(res, item, { status: 201 });
  };

  listMine = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const items = await qrCodeService.listMine(user.id);
    sendJsonSuccess(res, items);
  };

  getMine = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const { id } = req.params;
    if (!id) throw validationError('Missing id');
    const item = await qrCodeService.getMineById(user.id, id);
    if (!item) throw notFound('QR code not found');
    sendJsonSuccess(res, item);
  };

  updateMine = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const { id } = req.params;
    if (!id) throw validationError('Missing id');
    const input = parseBody(qrCodeUpdateSchema, req.body);
    const item = await qrCodeService.updateMine(user.id, id, input);
    sendJsonSuccess(res, item);
  };

  revokeMine = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const { id } = req.params;
    if (!id) throw validationError('Missing id');
    const item = await qrCodeService.revokeMine(user.id, id);
    sendJsonSuccess(res, item);
  };

  /** Public, read-only preview for anonymous `/qr/:code` screens. */
  preview = async (req: Request, res: Response): Promise<void> => {
    const code = String(req.params.code ?? '');
    // Short public cache so CDN/browser can reuse briefly; admin revoke is visible within ~30s.
    res.set('Cache-Control', 'public, max-age=30');
    const preview = await qrCodeService.preview(code);
    sendJsonSuccess(res, preview);
  };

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
      scanDay: result.scanDay,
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
