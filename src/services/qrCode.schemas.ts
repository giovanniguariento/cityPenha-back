/**
 * Zod schemas dos payloads de QR Code (admin CRUD + scan do usuário).
 */
import { z } from 'zod';

const isoDateSchema = z.string().refine((s) => !Number.isNaN(Date.parse(s)), {
  message: 'Invalid ISO date string',
});

export const qrCodeCreateSchema = z.object({
  experienceId: z.string().min(1).max(191),
  label: z.string().min(1).max(191),
  xpReward: z.number().int().min(0),
  coinReward: z.number().int().min(0).optional(),
  expiresAt: isoDateSchema,
});

export const qrCodeUpdateSchema = z.object({
  label: z.string().min(1).max(191).optional(),
  xpReward: z.number().int().min(0).optional(),
  coinReward: z.number().int().min(0).optional(),
  expiresAt: isoDateSchema.optional(),
});

export const qrCodeScanBodySchema = z.object({
  code: z.string().min(1).max(64),
});

export type QrCodeCreateInput = z.infer<typeof qrCodeCreateSchema>;
export type QrCodeUpdateInput = z.infer<typeof qrCodeUpdateSchema>;
export type QrCodeScanBody = z.infer<typeof qrCodeScanBodySchema>;
