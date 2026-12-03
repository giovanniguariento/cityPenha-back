import type { Request, Response } from 'express';
import { assertCreateExperienceFields, experienceService } from '../services/experience.service';
import type {
  CreateExperienceInput,
  ExperienceStatus,
  UpdateExperienceInput,
} from '../services/experience.service';
import { experienceCommentService } from '../services/experienceComment.service';
import { wordpressService, gamification } from '../services';
import { sendJsonSuccess } from '../lib/apiResponse';
import {
  badRequest,
  unauthorized,
  validationError,
  notFound,
  badGateway,
} from '../lib/httpErrors';
import { resolveShortPostWordpressAuth } from '../helpers/shortPost.helper';
import { parseTagsInput } from '../helpers/experienceFormat.helper';
import { buildSafeUploadFilename, requireVerifiedUpload } from '../helpers/uploadContent.helper';
import { setFeedCacheHeaders } from '../helpers/feedCache.helper';
import { isAdminUid } from '../middleware/adminAuth';
import { logger } from '../lib/logger';

const MAX_CONTENT_LENGTH = 2000;

function parseDate(value: unknown, field: string): Date {
  if (typeof value !== 'string' || !value.trim()) {
    throw validationError(`${field} is required`);
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw validationError(`${field} must be a valid ISO date`);
  }
  return d;
}

function parseOptionalDate(value: unknown, field: string): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  return parseDate(value, field);
}

function parseBool(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return undefined;
}

function parseIntField(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw validationError(`${field} must be a non-negative number`);
  }
  return Math.floor(n);
}

function parseStatus(value: unknown): ExperienceStatus | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'draft' || value === 'published' || value === 'archived') return value;
  throw validationError('status must be draft, published or archived');
}

function coverUrlFromBody(req: Request): string | undefined {
  const body = req.body as Record<string, unknown> | undefined;
  return typeof body?.coverUrl === 'string' && body.coverUrl.trim()
    ? body.coverUrl.trim()
    : undefined;
}

/** Uploads the multipart cover to WordPress. Callers must validate the body first. */
async function resolveCoverUrl(req: Request): Promise<string | undefined> {
  const file = req.file;
  if (!file) return coverUrlFromBody(req);

  const user = req.appUser;
  if (!user) throw unauthorized('Unauthorized');

  const verified = requireVerifiedUpload(file);
  const authResolved = resolveShortPostWordpressAuth(user);
  if (!authResolved) {
    throw badRequest(
      'WordPress credentials unavailable. Configure ENV_API_WORDPRESS_ADMIN_USER/PASSWORD for cover uploads.'
    );
  }

  try {
    const media = await wordpressService.uploadMedia({
      buffer: file.buffer,
      filename: buildSafeUploadFilename('experience-cover', verified),
      mimeType: verified.mimeType,
      auth: authResolved.auth,
    });
    return media.sourceUrl;
  } catch (err) {
    logger.error({ err }, 'Failed to upload experience cover');
    throw badGateway('Failed to upload cover image');
  }
}

function bodyCreateInput(
  body: Record<string, unknown>,
  isAdmin: boolean
): Omit<CreateExperienceInput, 'coverUrl'> {
  const title = typeof body.title === 'string' ? body.title : '';
  const description = typeof body.description === 'string' ? body.description : '';
  const venue = typeof body.venue === 'string' ? body.venue : '';
  const address =
    typeof body.address === 'string'
      ? body.address
      : body.address === null
        ? null
        : undefined;
  const conditionLabel =
    typeof body.conditionLabel === 'string'
      ? body.conditionLabel
      : body.conditionLabel === null
        ? null
        : undefined;

  return {
    title,
    description,
    venue,
    address: address ?? null,
    conditionLabel: conditionLabel ?? null,
    startsAt: parseDate(body.startsAt, 'startsAt'),
    endsAt: parseOptionalDate(body.endsAt, 'endsAt') ?? null,
    // Privileged fields: only admins may set them; everyone else gets safe defaults.
    xpReward: isAdmin ? (parseIntField(body.xpReward, 'xpReward') ?? 0) : 0,
    featured: isAdmin ? parseBool(body.featured) === true : false,
    isAd: isAdmin ? parseBool(body.isAd) === true : false,
    tags: body.tags !== undefined ? parseTagsInput(body.tags) : [],
    status: parseStatus(body.status) ?? 'published',
  };
}

export class ExperienceController {
  list = async (req: Request, res: Response): Promise<void> => {
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const featuredOnly =
      req.query.featured === '1' ||
      req.query.featured === 'true';

    if (featuredOnly) {
      const items = await experienceService.listFeatured(
        Number.isFinite(limit) ? limit : 10
      );
      sendJsonSuccess(res, items);
      return;
    }

    const { items, nextCursor } = await experienceService.listPublished({
      q,
      cursor,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    sendJsonSuccess(res, items, { meta: { nextCursor } });
  };

  getBySlug = async (req: Request, res: Response): Promise<void> => {
    const { slug } = req.params;
    if (!slug) throw validationError('Missing slug');
    const isPersonalized = Boolean(req.appUser?.id);
    const detail = await experienceService.getBySlug(slug, req.appUser?.id);
    if (!detail) throw notFound('Experience not found');
    setFeedCacheHeaders(res, isPersonalized);
    sendJsonSuccess(res, detail);
  };

  listMine = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const items = await experienceService.listMine(user.id);
    sendJsonSuccess(res, items);
  };

  getMine = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const { id } = req.params;
    if (!id) throw validationError('Missing id');
    const item = await experienceService.getMineById(user.id, id);
    if (!item) throw notFound('Experience not found');
    sendJsonSuccess(res, item);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');

    if (!req.file && !coverUrlFromBody(req)) {
      throw validationError('cover file or coverUrl is required');
    }

    // Validate the whole body BEFORE the cover upload so a rejected request never
    // leaves an orphan attachment in the WordPress Media Library.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const input = bodyCreateInput(body, isAdminUid(req.firebaseAuth?.uid));
    assertCreateExperienceFields(input);

    const coverUrl = await resolveCoverUrl(req);
    if (!coverUrl) throw validationError('cover file or coverUrl is required');

    const created = await experienceService.create(user.id, { ...input, coverUrl });
    sendJsonSuccess(res, created, { status: 201 });
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const { id } = req.params;
    if (!id) throw validationError('Missing id');

    const isAdmin = isAdminUid(req.firebaseAuth?.uid);
    // Authorize BEFORE any side effect: the cover upload hits WordPress with admin credentials.
    await experienceService.assertCanEdit(user.id, id, { isAdmin });

    const body = (req.body ?? {}) as Record<string, unknown>;
    const input: UpdateExperienceInput = {};

    if (typeof body.title === 'string') input.title = body.title;
    if (typeof body.description === 'string') input.description = body.description;
    if (typeof body.venue === 'string') input.venue = body.venue;
    if (body.address !== undefined) {
      input.address = typeof body.address === 'string' ? body.address : null;
    }
    if (body.conditionLabel !== undefined) {
      input.conditionLabel =
        typeof body.conditionLabel === 'string' ? body.conditionLabel : null;
    }
    if (body.startsAt !== undefined) input.startsAt = parseDate(body.startsAt, 'startsAt');
    if (body.endsAt !== undefined) input.endsAt = parseOptionalDate(body.endsAt, 'endsAt') ?? null;
    // Privileged fields: non-admins cannot modify them (silently stripped).
    if (isAdmin) {
      if (body.xpReward !== undefined) input.xpReward = parseIntField(body.xpReward, 'xpReward');
      if (body.featured !== undefined) input.featured = parseBool(body.featured);
      if (body.isAd !== undefined) input.isAd = parseBool(body.isAd);
    }
    if (body.tags !== undefined) input.tags = parseTagsInput(body.tags);
    if (body.status !== undefined) input.status = parseStatus(body.status);

    // Upload last: every body field above has already been parsed/validated.
    const coverUrl = await resolveCoverUrl(req);
    if (coverUrl) input.coverUrl = coverUrl;
    else if (typeof body.coverUrl === 'string') input.coverUrl = body.coverUrl;

    const updated = await experienceService.update(user.id, id, input, { isAdmin });
    sendJsonSuccess(res, updated);
  };

  delete = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const { id } = req.params;
    if (!id) throw validationError('Missing id');
    await experienceService.delete(user.id, id, {
      isAdmin: isAdminUid(req.firebaseAuth?.uid),
    });
    sendJsonSuccess(res, { deleted: true });
  };

  toggleLike = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const { id } = req.params;
    if (!id) throw validationError('Missing id');

    const result = await experienceService.toggleLike(user.id, id);
    const snapshot = await gamification.notify(
      result.liked ? 'experience.like.added' : 'experience.like.removed',
      { userId: user.id, experienceId: id }
    );

    sendJsonSuccess(res, {
      liked: result.liked,
      likeCount: result.likeCount,
      missions: snapshot.missions,
      badges: snapshot.badges,
      level: snapshot.level,
      user: snapshot.user,
      completedMissionsCount: snapshot.completedMissionsCount,
      rewards: snapshot.rewards,
    });
  };

  share = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const { id } = req.params;
    if (!id) throw validationError('Missing id');

    const result = await experienceService.registerShare(user.id, id);
    const snapshot = await gamification.notify('experience.share.added', {
      userId: user.id,
      experienceId: id,
    });

    sendJsonSuccess(res, {
      shared: result.shared,
      shareCount: result.shareCount,
      alreadyShared: result.alreadyShared,
      missions: snapshot.missions,
      badges: snapshot.badges,
      level: snapshot.level,
      user: snapshot.user,
      completedMissionsCount: snapshot.completedMissionsCount,
      rewards: snapshot.rewards,
    });
  };

  listComments = async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    if (!id) throw validationError('Missing id');
    const experience = await experienceService.getById(id);
    if (!experience || experience.status !== 'published') {
      throw notFound('Experience not found');
    }

    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const { comments, nextCursor } = await experienceCommentService.listTopLevel(
      id,
      { cursor, limit },
      req.appUser?.id
    );
    sendJsonSuccess(res, comments, { meta: { nextCursor } });
  };

  createComment = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) throw unauthorized('Unauthorized');
    const { id } = req.params;
    if (!id) throw validationError('Missing id');

    const content: unknown = req.body?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw validationError('content is required');
    }
    if (content.trim().length > MAX_CONTENT_LENGTH) {
      throw validationError(`content must not exceed ${MAX_CONTENT_LENGTH} characters`);
    }

    const parentId: unknown = req.body?.parentId;
    const resolvedParentId =
      typeof parentId === 'string' && parentId.trim() ? parentId.trim() : undefined;

    const comment = await experienceCommentService.create(
      user.id,
      id,
      content,
      resolvedParentId
    );

    const snapshot = await gamification.notify('experience.comment.added', {
      userId: user.id,
      experienceId: id,
      experienceCommentId: comment.id,
    });

    sendJsonSuccess(
      res,
      {
        comment,
        missions: snapshot.missions,
        badges: snapshot.badges,
        level: snapshot.level,
        user: snapshot.user,
        completedMissionsCount: snapshot.completedMissionsCount,
        rewards: snapshot.rewards,
      },
      { status: 201 }
    );
  };
}
