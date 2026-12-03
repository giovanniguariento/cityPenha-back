/**
 * QR Codes de check-in em eventos da Agenda.
 * Admin: CRUD com exclusão lógica (revokedAt) e renovação (nova expiresAt).
 * Criador (canCreateQrCodes): CRUD nos próprios QRs ligados a experiências próprias.
 * Usuário: scan autenticado com limite de 1 concessão por QR/dia civil BR.
 */
import { randomBytes } from 'node:crypto';
import type { Experience, QrCode } from '../generated/prisma/client';
import { prisma } from '../lib/prisma';
import { brazilTodayYyyyMmDd } from '../lib/brTime';
import { badRequest, notFound, validationError } from '../lib/httpErrors';
import type { QrCodeCreateInput, QrCodeUpdateInput } from './qrCode.schemas';

export type QrCodeStatus = 'active' | 'expired' | 'revoked' | 'event_unavailable';

export interface QrCodeExperienceSummary {
  id: string;
  slug: string;
  title: string;
  status: string;
}

export interface QrCodeAdminView {
  id: string;
  code: string;
  label: string;
  xpReward: number;
  coinReward: number;
  expiresAt: string;
  revokedAt: string | null;
  status: QrCodeStatus;
  scanCount: number;
  experience: QrCodeExperienceSummary | null;
  createdAt: string;
  updatedAt: string;
}

/** Mesma forma da view admin — usada também nas rotas `/qr-codes/mine*`. */
export type QrCodeCreatorView = QrCodeAdminView;

export interface QrCodeScanExperienceView {
  id: string;
  slug: string;
  title: string;
  venue?: string;
}

export interface QrCodeScanResult {
  status: 'granted' | 'already_scanned_today';
  qrScanId: string;
  qrCodeId: string;
  scanDay: string;
  xpGranted: number;
  coinsGranted: number;
  /** True quando o registro do dia acabou de ser criado nesta chamada. */
  newlyCreated: boolean;
  experience: QrCodeScanExperienceView;
}

/** Public preview for anonymous `/qr/:code` screens (no admin/internal fields). */
export interface QrCodePreviewExperienceView {
  title: string;
  slug: string;
  venue: string;
  coverImageUrl: string;
}

export interface QrCodePreviewView {
  code: string;
  xpReward: number;
  coinReward: number;
  experience: QrCodePreviewExperienceView | null;
}

type QrCodeWithExperience = QrCode & {
  experience: Pick<Experience, 'id' | 'slug' | 'title' | 'status'> | null;
  _count?: { scans: number };
};

type QrCodeWithPreviewExperience = QrCode & {
  experience: Pick<
    Experience,
    'id' | 'slug' | 'title' | 'status' | 'venue' | 'coverUrl'
  > | null;
};

function computeStatus(row: QrCodeWithExperience, now = new Date()): QrCodeStatus {
  if (row.revokedAt) return 'revoked';
  if (!row.experience || row.experience.status !== 'published') return 'event_unavailable';
  if (row.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'active';
}

function toAdminView(row: QrCodeWithExperience): QrCodeAdminView {
  return {
    id: row.id,
    code: row.code,
    label: row.label,
    xpReward: row.xpReward,
    coinReward: row.coinReward,
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    status: computeStatus(row),
    scanCount: row._count?.scans ?? 0,
    experience: row.experience
      ? {
          id: row.experience.id,
          slug: row.experience.slug,
          title: row.experience.title,
          status: row.experience.status,
        }
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function generateCode(): string {
  return randomBytes(16).toString('hex');
}

function isPrismaUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === 'P2002'
  );
}

export class QrCodeService {
  async listAdmin(): Promise<QrCodeAdminView[]> {
    const rows = await prisma.qrCode.findMany({
      include: {
        experience: { select: { id: true, slug: true, title: true, status: true } },
        _count: { select: { scans: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toAdminView);
  }

  async getAdminById(id: string): Promise<QrCodeAdminView | null> {
    const row = await prisma.qrCode.findUnique({
      where: { id },
      include: {
        experience: { select: { id: true, slug: true, title: true, status: true } },
        _count: { select: { scans: true } },
      },
    });
    return row ? toAdminView(row) : null;
  }

  async create(
    input: QrCodeCreateInput,
    opts: { createdByUserId?: string | null } = {}
  ): Promise<QrCodeAdminView> {
    const label = input.label.trim();
    if (!label) throw validationError('label is required');

    const expiresAt = new Date(input.expiresAt);
    if (Number.isNaN(expiresAt.getTime())) {
      throw validationError('expiresAt must be a valid ISO date');
    }
    if (expiresAt.getTime() <= Date.now()) {
      throw validationError('expiresAt must be in the future');
    }

    const experience = await prisma.experience.findUnique({
      where: { id: input.experienceId },
      select: { id: true, slug: true, title: true, status: true, createdByUserId: true },
    });
    if (!experience) throw notFound('Experience not found');

    const row = await prisma.qrCode.create({
      data: {
        code: generateCode(),
        label,
        experienceId: experience.id,
        xpReward: Math.max(0, Math.floor(input.xpReward)),
        coinReward: Math.max(0, Math.floor(input.coinReward ?? 0)),
        expiresAt,
        ...(opts.createdByUserId ? { createdByUserId: opts.createdByUserId } : {}),
      },
      include: {
        experience: { select: { id: true, slug: true, title: true, status: true } },
        _count: { select: { scans: true } },
      },
    });

    return toAdminView(row);
  }

  /**
   * Criador: QR só em experiência própria. Ownership via `createdByUserId` no QR.
   */
  async createForCreator(
    userId: string,
    input: QrCodeCreateInput
  ): Promise<QrCodeCreatorView> {
    const experience = await prisma.experience.findUnique({
      where: { id: input.experienceId },
      select: { id: true, createdByUserId: true },
    });
    if (!experience || experience.createdByUserId !== userId) {
      throw notFound('Experience not found');
    }
    return this.create(input, { createdByUserId: userId });
  }

  async listMine(userId: string): Promise<QrCodeCreatorView[]> {
    const rows = await prisma.qrCode.findMany({
      where: { createdByUserId: userId },
      include: {
        experience: { select: { id: true, slug: true, title: true, status: true } },
        _count: { select: { scans: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toAdminView);
  }

  async getMineById(userId: string, id: string): Promise<QrCodeCreatorView | null> {
    const row = await prisma.qrCode.findFirst({
      where: { id, createdByUserId: userId },
      include: {
        experience: { select: { id: true, slug: true, title: true, status: true } },
        _count: { select: { scans: true } },
      },
    });
    return row ? toAdminView(row) : null;
  }

  async update(id: string, input: QrCodeUpdateInput): Promise<QrCodeAdminView> {
    const existing = await prisma.qrCode.findUnique({ where: { id } });
    if (!existing) throw notFound('QR code not found');
    if (existing.revokedAt) {
      throw badRequest('Cannot update a revoked QR code');
    }

    const data: {
      label?: string;
      xpReward?: number;
      coinReward?: number;
      expiresAt?: Date;
    } = {};

    if (input.label !== undefined) {
      const label = input.label.trim();
      if (!label) throw validationError('label is required');
      data.label = label;
    }
    if (input.xpReward !== undefined) {
      data.xpReward = Math.max(0, Math.floor(input.xpReward));
    }
    if (input.coinReward !== undefined) {
      data.coinReward = Math.max(0, Math.floor(input.coinReward));
    }
    if (input.expiresAt !== undefined) {
      const expiresAt = new Date(input.expiresAt);
      if (Number.isNaN(expiresAt.getTime())) {
        throw validationError('expiresAt must be a valid ISO date');
      }
      if (expiresAt.getTime() <= Date.now()) {
        throw validationError('expiresAt must be in the future');
      }
      data.expiresAt = expiresAt;
    }

    if (Object.keys(data).length === 0) {
      throw validationError('No fields to update');
    }

    const row = await prisma.qrCode.update({
      where: { id },
      data,
      include: {
        experience: { select: { id: true, slug: true, title: true, status: true } },
        _count: { select: { scans: true } },
      },
    });

    return toAdminView(row);
  }

  async updateMine(
    userId: string,
    id: string,
    input: QrCodeUpdateInput
  ): Promise<QrCodeCreatorView> {
    const existing = await prisma.qrCode.findFirst({
      where: { id, createdByUserId: userId },
      select: { id: true },
    });
    if (!existing) throw notFound('QR code not found');
    return this.update(id, input);
  }

  async revoke(id: string): Promise<QrCodeAdminView> {
    const existing = await prisma.qrCode.findUnique({
      where: { id },
      include: {
        experience: { select: { id: true, slug: true, title: true, status: true } },
        _count: { select: { scans: true } },
      },
    });
    if (!existing) throw notFound('QR code not found');
    if (existing.revokedAt) return toAdminView(existing);

    const row = await prisma.qrCode.update({
      where: { id },
      data: { revokedAt: new Date() },
      include: {
        experience: { select: { id: true, slug: true, title: true, status: true } },
        _count: { select: { scans: true } },
      },
    });
    return toAdminView(row);
  }

  async revokeMine(userId: string, id: string): Promise<QrCodeCreatorView> {
    const existing = await prisma.qrCode.findFirst({
      where: { id, createdByUserId: userId },
      select: { id: true },
    });
    if (!existing) throw notFound('QR code not found');
    return this.revoke(id);
  }

  /**
   * Public read-only preview for an active QR code. Zero DB writes.
   * Returns 404 when the code is missing, revoked, expired, or its event is unavailable.
   */
  async preview(rawCode: string): Promise<QrCodePreviewView> {
    const code = rawCode.trim();
    if (!code) throw notFound('QR code is invalid', { reason: 'invalid' });

    const qr = await prisma.qrCode.findUnique({
      where: { code },
      include: {
        experience: {
          select: {
            id: true,
            slug: true,
            title: true,
            status: true,
            venue: true,
            coverUrl: true,
          },
        },
      },
    });

    if (!qr || computeStatus(qr as QrCodeWithExperience) !== 'active') {
      throw notFound('QR code is invalid', { reason: 'invalid' });
    }

    const previewQr = qr as QrCodeWithPreviewExperience;
    return {
      code: previewQr.code,
      xpReward: previewQr.xpReward,
      coinReward: previewQr.coinReward,
      experience: previewQr.experience
        ? {
            title: previewQr.experience.title,
            slug: previewQr.experience.slug,
            venue: previewQr.experience.venue,
            coverImageUrl: previewQr.experience.coverUrl,
          }
        : null,
    };
  }

  /**
   * Valida o QR e garante um registro de scan no dia civil BR.
   * Não aplica recompensa — isso fica no side-effect da gamificação via `qrScanId`.
   */
  async scan(userId: string, rawCode: string): Promise<QrCodeScanResult> {
    const code = rawCode.trim();
    if (!code) throw validationError('code is required');

    const qr = await prisma.qrCode.findUnique({
      where: { code },
      include: {
        experience: {
          select: { id: true, slug: true, title: true, status: true, venue: true },
        },
      },
    });

    if (!qr || qr.revokedAt || !qr.experience || qr.experience.status !== 'published') {
      throw notFound('QR code is invalid', { reason: 'invalid' });
    }
    if (qr.expiresAt.getTime() <= Date.now()) {
      throw notFound('QR code has expired', { reason: 'expired' });
    }

    const scanDay = brazilTodayYyyyMmDd();
    const experience: QrCodeScanExperienceView = {
      id: qr.experience.id,
      slug: qr.experience.slug,
      title: qr.experience.title,
      venue: qr.experience.venue,
    };

    try {
      const created = await prisma.qrCodeScan.create({
        data: {
          qrCodeId: qr.id,
          userId,
          scanDay,
          xpGranted: qr.xpReward,
          coinsGranted: qr.coinReward,
        },
      });
      return {
        status: 'granted',
        qrScanId: created.id,
        qrCodeId: qr.id,
        scanDay,
        xpGranted: qr.xpReward,
        coinsGranted: qr.coinReward,
        newlyCreated: true,
        experience,
      };
    } catch (err) {
      if (!isPrismaUniqueViolation(err)) throw err;

      const existing = await prisma.qrCodeScan.findUnique({
        where: {
          qrCodeId_userId_scanDay: {
            qrCodeId: qr.id,
            userId,
            scanDay,
          },
        },
      });
      if (!existing) throw err;

      return {
        status: 'already_scanned_today',
        qrScanId: existing.id,
        qrCodeId: qr.id,
        scanDay,
        xpGranted: existing.xpGranted,
        coinsGranted: existing.coinsGranted,
        newlyCreated: false,
        experience,
      };
    }
  }
}

export const qrCodeService = new QrCodeService();
