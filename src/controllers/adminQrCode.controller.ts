/**
 * CRUD administrativo de QR Codes de check-in.
 */
import type { Request, Response } from 'express';
import type { ZodError, ZodType } from 'zod';
import { sendJsonSuccess } from '../lib/apiResponse';
import { notFound, validationError } from '../lib/httpErrors';
import { qrCodeService } from '../services/qrCode.service';
import { qrCodeCreateSchema, qrCodeUpdateSchema } from '../services/qrCode.schemas';

function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const err = result.error as ZodError;
    throw validationError('Invalid payload', { issues: err.issues });
  }
  return result.data;
}

export class AdminQrCodeController {
  list = async (_req: Request, res: Response): Promise<void> => {
    const items = await qrCodeService.listAdmin();
    sendJsonSuccess(res, items);
  };

  get = async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    if (!id) throw validationError('Missing id');
    const item = await qrCodeService.getAdminById(id);
    if (!item) throw notFound('QR code not found');
    sendJsonSuccess(res, item);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const input = parseBody(qrCodeCreateSchema, req.body);
    const item = await qrCodeService.create(input, {
      createdByUserId: req.appUser?.id ?? null,
    });
    sendJsonSuccess(res, item, { status: 201 });
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    if (!id) throw validationError('Missing id');
    const input = parseBody(qrCodeUpdateSchema, req.body);
    const item = await qrCodeService.update(id, input);
    sendJsonSuccess(res, item);
  };

  revoke = async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    if (!id) throw validationError('Missing id');
    const item = await qrCodeService.revoke(id);
    sendJsonSuccess(res, item);
  };
}
