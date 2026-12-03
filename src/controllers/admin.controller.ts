/**
 * Endpoints CRUD para gerenciar Mission/Badge/Level em runtime.
 * Cada handler valida o body via Zod e converte erros em `VALIDATION_ERROR` 400.
 */
import type { Request, Response } from 'express';
import type { ZodError, ZodType } from 'zod';
import { sendJsonSuccess } from '../lib/apiResponse';
import { Prisma } from '../generated/prisma/client';
import { badRequest, internalError, isHttpError, notFound, validationError } from '../lib/httpErrors';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { adminGamificationService } from '../services/gamification/admin/service';
import { gamification } from '../services';
import { wordpressAccessAdminService } from '../services/admin/wordpressAccess.service';
import {
  badgeCreateSchema,
  badgeUpdateSchema,
  levelCreateSchema,
  levelUpdateSchema,
  missionCreateSchema,
  missionUpdateSchema,
  previewBodySchema,
} from '../services/gamification/admin/schemas';

function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const err = result.error as ZodError;
    throw validationError('Invalid payload', { issues: err.issues });
  }
  return result.data;
}

/**
 * Maps errors thrown by the gamification admin CRUD to safe HTTP errors.
 * Never echoes raw Prisma messages (file paths, invocations, constraint names).
 */
function mapAdminCrudError(e: unknown, entity: string, op: 'create' | 'update' | 'delete'): never {
  // Intentional, user-facing errors (domain validation, Zod, 404s) pass through untouched.
  if (isHttpError(e)) throw e;
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === 'P2002') {
      throw badRequest(`A ${entity.toLowerCase()} with this key already exists`);
    }
    if (e.code === 'P2025') {
      throw notFound(`${entity} not found`);
    }
  }
  logger.error({ err: e, entity, op }, 'Admin gamification CRUD failed');
  throw internalError(`Failed to ${op} ${entity.toLowerCase()}`);
}

export class AdminController {
  // ─── Métricas (introspecção) ──────────────────────────────────────────────
  listMetrics = async (_req: Request, res: Response): Promise<void> => {
    sendJsonSuccess(res, adminGamificationService.listMetrics());
  };

  // ─── Missões ──────────────────────────────────────────────────────────────
  listMissions = async (_req: Request, res: Response): Promise<void> => {
    const missions = await adminGamificationService.listMissions();
    sendJsonSuccess(res, missions);
  };

  getMission = async (req: Request, res: Response): Promise<void> => {
    const mission = await adminGamificationService.getMission(req.params.id);
    if (!mission) throw notFound('Mission not found');
    sendJsonSuccess(res, mission);
  };

  createMission = async (req: Request, res: Response): Promise<void> => {
    const input = parseBody(missionCreateSchema, req.body);
    try {
      const mission = await adminGamificationService.createMission(input);
      sendJsonSuccess(res, mission, { status: 201 });
    } catch (e) {
      throw mapAdminCrudError(e, 'Mission', 'create');
    }
  };

  updateMission = async (req: Request, res: Response): Promise<void> => {
    const input = parseBody(missionUpdateSchema, req.body);
    try {
      const mission = await adminGamificationService.updateMission(req.params.id, input);
      sendJsonSuccess(res, mission);
    } catch (e) {
      throw mapAdminCrudError(e, 'Mission', 'update');
    }
  };

  deleteMission = async (req: Request, res: Response): Promise<void> => {
    try {
      const deleted = await adminGamificationService.deleteMission(req.params.id);
      sendJsonSuccess(res, { id: deleted.id });
    } catch (e) {
      throw mapAdminCrudError(e, 'Mission', 'delete');
    }
  };

  previewMission = async (req: Request, res: Response): Promise<void> => {
    const { userId } = parseBody(previewBodySchema, req.body);
    const result = await adminGamificationService.previewMission(req.params.id, userId);
    if (!result) throw notFound('Mission not found');
    sendJsonSuccess(res, result);
  };

  // ─── Insígnias ────────────────────────────────────────────────────────────
  listBadges = async (_req: Request, res: Response): Promise<void> => {
    sendJsonSuccess(res, await adminGamificationService.listBadges());
  };

  getBadge = async (req: Request, res: Response): Promise<void> => {
    const badge = await adminGamificationService.getBadge(req.params.id);
    if (!badge) throw notFound('Badge not found');
    sendJsonSuccess(res, badge);
  };

  createBadge = async (req: Request, res: Response): Promise<void> => {
    const input = parseBody(badgeCreateSchema, req.body);
    try {
      const badge = await adminGamificationService.createBadge(input);
      sendJsonSuccess(res, badge, { status: 201 });
    } catch (e) {
      throw mapAdminCrudError(e, 'Badge', 'create');
    }
  };

  updateBadge = async (req: Request, res: Response): Promise<void> => {
    const input = parseBody(badgeUpdateSchema, req.body);
    try {
      const badge = await adminGamificationService.updateBadge(req.params.id, input);
      sendJsonSuccess(res, badge);
    } catch (e) {
      throw mapAdminCrudError(e, 'Badge', 'update');
    }
  };

  deleteBadge = async (req: Request, res: Response): Promise<void> => {
    try {
      const deleted = await adminGamificationService.deleteBadge(req.params.id);
      sendJsonSuccess(res, { id: deleted.id });
    } catch (e) {
      throw mapAdminCrudError(e, 'Badge', 'delete');
    }
  };

  // ─── Levels ───────────────────────────────────────────────────────────────
  listLevels = async (_req: Request, res: Response): Promise<void> => {
    sendJsonSuccess(res, await adminGamificationService.listLevels());
  };

  getLevel = async (req: Request, res: Response): Promise<void> => {
    const level = await adminGamificationService.getLevel(req.params.id);
    if (!level) throw notFound('Level not found');
    sendJsonSuccess(res, level);
  };

  createLevel = async (req: Request, res: Response): Promise<void> => {
    const input = parseBody(levelCreateSchema, req.body);
    try {
      const level = await adminGamificationService.createLevel(input);
      sendJsonSuccess(res, level, { status: 201 });
    } catch (e) {
      throw mapAdminCrudError(e, 'Level', 'create');
    }
  };

  updateLevel = async (req: Request, res: Response): Promise<void> => {
    const input = parseBody(levelUpdateSchema, req.body);
    try {
      const level = await adminGamificationService.updateLevel(req.params.id, input);
      sendJsonSuccess(res, level);
    } catch (e) {
      throw mapAdminCrudError(e, 'Level', 'update');
    }
  };

  deleteLevel = async (req: Request, res: Response): Promise<void> => {
    try {
      const deleted = await adminGamificationService.deleteLevel(req.params.id);
      sendJsonSuccess(res, { id: deleted.id });
    } catch (e) {
      throw mapAdminCrudError(e, 'Level', 'delete');
    }
  };

  // ─── Operações de manutenção ──────────────────────────────────────────────
  recomputeUser = async (req: Request, res: Response): Promise<void> => {
    const { userId } = req.params;
    if (!userId) throw validationError('Missing userId');
    const exists = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!exists) throw notFound('User not found');
    const snapshot = await gamification.recompute(userId);
    sendJsonSuccess(res, snapshot);
  };

  /**
   * GET /admin/users/:userId/ledger — auditoria de grants/revokes.
   * Query params: `limit` (1-200, default 50), `cursor` (id da última entrada anterior).
   */
  getUserLedger = async (req: Request, res: Response): Promise<void> => {
    const { userId } = req.params;
    if (!userId) throw validationError('Missing userId');
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    if (limit !== undefined && !Number.isFinite(limit)) {
      throw validationError('Invalid limit');
    }
    const entries = await adminGamificationService.listLedgerForUser(userId, { limit, cursor });
    sendJsonSuccess(res, entries, {
      meta: {
        nextCursor: entries.length > 0 ? entries[entries.length - 1].id : null,
        count: entries.length,
      },
    });
  };

  listWordpressAccess = async (req: Request, res: Response): Promise<void> => {
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    if (limit !== undefined && !Number.isFinite(limit)) {
      throw validationError('Invalid limit');
    }

    const result = await wordpressAccessAdminService.listWordpressAccess({ limit, cursor, q });
    sendJsonSuccess(res, result.items, {
      meta: {
        nextCursor: result.nextCursor,
        count: result.items.length,
      },
    });
  };

  getWordpressAccess = async (req: Request, res: Response): Promise<void> => {
    const { userId } = req.params;
    if (!userId) throw validationError('Missing userId');
    const item = await wordpressAccessAdminService.getWordpressAccess(userId);
    if (!item) throw notFound('User not found');
    sendJsonSuccess(res, item);
  };

  provisionWordpressAccess = async (req: Request, res: Response): Promise<void> => {
    const { userId } = req.params;
    if (!userId) throw validationError('Missing userId');
    const force = (req.body as { force?: unknown } | undefined)?.force === true;
    try {
      const item = await wordpressAccessAdminService.provisionWordpressAccess(userId, { force });
      sendJsonSuccess(res, item);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to provision WordPress access';
      if (message === 'USER_NOT_FOUND') throw notFound('User not found');
      if (message === 'NO_WORDPRESS_LINK') {
        throw badRequest('User has no linked WordPress account');
      }
      if (message === 'WORDPRESS_USERNAME_NOT_FOUND') {
        throw badRequest('WordPress username could not be resolved');
      }
      throw badRequest(message);
    }
  };

  setCanCreatePosts = async (req: Request, res: Response): Promise<void> => {
    const { userId } = req.params;
    if (!userId) throw validationError('Missing userId');
    const body = req.body as { enabled?: unknown } | undefined;
    if (typeof body?.enabled !== 'boolean') {
      throw validationError('Body must include enabled: boolean');
    }
    try {
      const item = await wordpressAccessAdminService.setCanCreatePosts(userId, body.enabled);
      sendJsonSuccess(res, item);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to update canCreatePosts';
      if (message === 'USER_NOT_FOUND') throw notFound('User not found');
      throw badRequest(message);
    }
  };

  setCanCreateExperiences = async (req: Request, res: Response): Promise<void> => {
    const { userId } = req.params;
    if (!userId) throw validationError('Missing userId');
    const body = req.body as { enabled?: unknown } | undefined;
    if (typeof body?.enabled !== 'boolean') {
      throw validationError('Body must include enabled: boolean');
    }
    try {
      const item = await wordpressAccessAdminService.setCanCreateExperiences(
        userId,
        body.enabled
      );
      sendJsonSuccess(res, item);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to update canCreateExperiences';
      if (message === 'USER_NOT_FOUND') throw notFound('User not found');
      throw badRequest(message);
    }
  };

  setCanCreateQrCodes = async (req: Request, res: Response): Promise<void> => {
    const { userId } = req.params;
    if (!userId) throw validationError('Missing userId');
    const body = req.body as { enabled?: unknown } | undefined;
    if (typeof body?.enabled !== 'boolean') {
      throw validationError('Body must include enabled: boolean');
    }
    try {
      const item = await wordpressAccessAdminService.setCanCreateQrCodes(
        userId,
        body.enabled
      );
      sendJsonSuccess(res, item);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to update canCreateQrCodes';
      if (message === 'USER_NOT_FOUND') throw notFound('User not found');
      throw badRequest(message);
    }
  };
}
