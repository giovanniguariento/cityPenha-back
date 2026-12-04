import type { Request, Response } from 'express';
import { WordpressService, WordpressExistingUserError } from '../services/wordpress.service';
import { UserService } from '../services/user.service';
import { prisma } from '../lib/prisma';
import type { PostFolderService } from '../services/postFolder.service';
import { SYSTEM_FOLDER_KEY_DEFAULT_SAVED, SYSTEM_FOLDER_KEY_LIKES } from '../services/postFolder.service';
import { gamification, postViewService } from '../services';
import { userAvatarService } from '../services/userAvatar.service';
import type { CreateUserBody, UpdateUserProfileBody } from '../types';
import type { ICategory } from '../models/category.interface';
import type { IPost } from '../models/post.interface';
import {
  fetchFeaturedImageUrl,
  fetchPostOrAd,
  getFeaturedImageUrl,
  verifyWordpressPostExists,
} from '../helpers/post.helper';
import { brazilTodayYyyyMmDd } from '../lib/brTime';
import { computeStreakStatus } from '../services/gamification/metrics/consecutiveReadingDays.metric';
import { countReadsToday } from '../services/gamification/metrics/readsToday.metric';
import { listUserLedger } from '../services/gamification/userLedger';
import { setFeedCacheHeaders } from '../helpers/feedCache.helper';
import { sendJsonSuccess } from '../lib/apiResponse';
import { toPublicUser } from '../helpers/userResponse.helper';
import {
  assertWordpressCredentialsKey,
  encryptWordpressPassword,
} from '../helpers/wordpressCredentials.helper';
import {
  badRequest,
  conflict,
  forbidden,
  isHttpError,
  notFound,
  unauthorized,
  validationError,
} from '../lib/httpErrors';
import { resolveSignupProfilePhoto } from '../helpers/wordpressDefaultAvatar.helper';
import {
  isAllowedProfilePhotoUrl,
  isSafeExternalUrl,
  isWordpressMediaUrl,
} from '../helpers/safeUrl.helper';
import { Prisma } from '../generated/prisma/client';
import { logger } from '../lib/logger';

function isPrismaUniqueOn(err: unknown, field: string): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
    return false;
  }
  const target = err.meta?.target;
  if (Array.isArray(target)) {
    return target.includes(field);
  }
  if (typeof target === 'string') {
    return target.includes(field);
  }
  return false;
}

export class UserController {
  constructor(
    private readonly wordpressService: WordpressService,
    private readonly userService: UserService,
    private readonly postFolderService: PostFolderService
  ) {}

  public create = async (req: Request, res: Response): Promise<void> => {
    const auth = req.firebaseAuth;
    if (!auth) {
      throw unauthorized('Unauthorized');
    }

    const body = req.body as Partial<CreateUserBody>;
    const { email, firebaseUid, name } = body;
    if (!email || !firebaseUid || !name) {
      throw validationError('Missing required fields');
    }

    let photoFromClient =
      typeof body.photoUrl === 'string' ? body.photoUrl.trim() : '';

    // Allow safe external + our WP media URLs; ignore anything else and fall back
    // (do not block signup — local WP avatars use http://localhost/wp-content/...).
    if (photoFromClient && !isAllowedProfilePhotoUrl(photoFromClient)) {
      logger.warn(
        { photoUrl: photoFromClient.slice(0, 120) },
        'Ignoring disallowed signup photoUrl; falling back to default'
      );
      photoFromClient = '';
    }

    // Bind identity to the verified token BEFORE any WordPress/DB lookup.
    if (firebaseUid !== auth.uid) {
      throw forbidden('firebaseUid does not match token');
    }
    if (!auth.email) {
      throw forbidden('token has no email claim');
    }
    if (email.toLowerCase() !== auth.email.toLowerCase()) {
      throw forbidden('email does not match token');
    }

    let photoUrl = photoFromClient;
    let defaultAvatarAttachmentId: number | undefined;

    if (!photoUrl) {
      const resolved = await resolveSignupProfilePhoto(email);
      photoUrl = resolved.photoUrl;
      defaultAvatarAttachmentId = resolved.defaultAvatarAttachmentId;
    }

    const existing = await this.userService.findByFirebaseUid(firebaseUid);
    if (existing) {
      sendJsonSuccess(res, toPublicUser(existing));
      return;
    }

    // Fail before touching WordPress if we cannot persist credentials afterwards.
    assertWordpressCredentialsKey();

    const emailOwner = await this.userService.findByEmail(email);
    if (emailOwner && emailOwner.firebaseUid !== firebaseUid) {
      throw conflict('email already registered');
    }

    let wpUser: { id: number; username: string; password: string };
    let createdNow = false;

    const existingWp = await this.wordpressService.findUserByEmail(email);
    if (existingWp) {
      const linked = await this.userService.findByWordpressId(existingWp.id);
      if (linked && linked.firebaseUid !== firebaseUid) {
        throw conflict('email already registered');
      }
      // Orphan (or linked to this uid — shouldn't happen after findByFirebaseUid): adopt.
      const adopted = await this.wordpressService.adoptUser({
        wordpressUserId: existingWp.id,
        username: existingWp.username,
        email,
        name,
      });
      wpUser = {
        id: adopted.id,
        username: adopted.username,
        password: adopted.password,
      };
      createdNow = adopted.createdNow;
    } else {
      try {
        wpUser = await this.wordpressService.createUser({ email, name });
        createdNow = true;
      } catch (err) {
        if (!(err instanceof WordpressExistingUserError)) {
          throw err;
        }
        // Race / timeout: WP created the user but we missed it — adopt.
        const racedWp =
          (await this.wordpressService.findUserByEmail(email)) ??
          (await this.wordpressService.findUserByEmailViaRest(email));
        if (!racedWp) {
          throw err;
        }
        const linked = await this.userService.findByWordpressId(racedWp.id);
        if (linked && linked.firebaseUid !== firebaseUid) {
          throw conflict('email already registered');
        }
        const adopted = await this.wordpressService.adoptUser({
          wordpressUserId: racedWp.id,
          username: racedWp.username,
          email,
          name,
        });
        wpUser = {
          id: adopted.id,
          username: adopted.username,
          password: adopted.password,
        };
        createdNow = adopted.createdNow;
      }
    }

    let user;
    try {
      await this.wordpressService.provisionAuthor({
        wordpressUserId: wpUser.id,
        displayName: name,
        email,
        defaultAvatarAttachmentId,
      });

      user = await this.userService.create({
        email,
        firebaseUid,
        wordpressId: wpUser.id,
        wordpressUsername: wpUser.username,
        wordpressPasswordEnc: encryptWordpressPassword(wpUser.password),
        name,
        photoUrl,
      });

      await this.postFolderService.ensureSystemFoldersForUser(user.id);
    } catch (err) {
      if (isPrismaUniqueOn(err, 'firebaseUid')) {
        const raced = await this.userService.findByFirebaseUid(firebaseUid);
        if (raced) {
          sendJsonSuccess(res, toPublicUser(raced));
          return;
        }
      }

      if (isPrismaUniqueOn(err, 'email')) {
        // Another identity claimed this email between our pre-check and create.
        if (createdNow) {
          const stillOrphan = !(await this.userService.findByWordpressId(wpUser.id));
          if (stillOrphan) {
            await this.wordpressService.deleteUser(wpUser.id);
          }
        }
        throw conflict('email already registered');
      }

      if (createdNow) {
        const stillOrphan = !(await this.userService.findByWordpressId(wpUser.id));
        if (stillOrphan) {
          await this.wordpressService.deleteUser(wpUser.id);
        } else {
          logger.warn(
            { wordpressId: wpUser.id },
            'Signup failed but WordPress user is already linked; skipping delete'
          );
        }
      }
      throw err;
    }

    let responseUser = user;
    // Mirror external photos (Google/Gravatar) into WP; skip URLs already on our media library.
    if (photoFromClient && isSafeExternalUrl(photoFromClient) && !isWordpressMediaUrl(photoFromClient)) {
      const synced = await userAvatarService.syncExternalPhoto({
        userId: user.id,
        wordpressId: wpUser.id,
        imageUrl: photoFromClient,
      });
      if (synced) {
        responseUser = synced;
      }
    }

    sendJsonSuccess(res, toPublicUser(responseUser), { status: 201 });
  };

  public getInfo = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    setFeedCacheHeaders(res, true);
    const id = user.id;
    const snapshot = await gamification.getUserSummary(id);
    const today = brazilTodayYyyyMmDd();
    const readsToday = await countReadsToday(prisma, id, today);

    sendJsonSuccess(res, {
      user: toPublicUser({ ...user, xp: snapshot.user.xp, coins: snapshot.user.coins }),
      completedMissionsCount: snapshot.completedMissionsCount,
      daysWithReads: snapshot.daysWithReads,
      readsToday,
      missions: snapshot.missions,
      badges: snapshot.badges,
      level: snapshot.level,
      levelProgress: snapshot.levelProgress,
    });
  };

  /** PATCH /user/me — atualiza name, nickname e/ou about. */
  public updateProfile = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }

    const body = req.body as Partial<UpdateUserProfileBody>;
    const hasName = Object.prototype.hasOwnProperty.call(body, 'name');
    const hasNickname = Object.prototype.hasOwnProperty.call(body, 'nickname');
    const hasAbout = Object.prototype.hasOwnProperty.call(body, 'about');

    if (!hasName && !hasNickname && !hasAbout) {
      throw validationError('No fields to update');
    }

    const data: { name?: string; nickname?: string | null; about?: string | null } = {};

    if (hasName) {
      if (typeof body.name !== 'string') {
        throw validationError('name must be a string');
      }
      const trimmed = body.name.trim().replace(/\s+/g, ' ');
      if (trimmed.length === 0) {
        throw validationError('name cannot be empty');
      }
      if (trimmed.length < 2) {
        throw validationError('name must be at least 2 characters');
      }
      if (trimmed.length > 120) {
        throw validationError('name must be at most 120 characters');
      }
      data.name = trimmed;
    }

    if (hasNickname) {
      if (body.nickname === null) {
        data.nickname = null;
      } else if (typeof body.nickname === 'string') {
        const t = body.nickname.trim();
        if (t.length === 0) {
          data.nickname = null;
        } else if (t.length < 2) {
          throw validationError('nickname must be at least 2 characters when set');
        } else if (t.length > 40) {
          throw validationError('nickname must be at most 40 characters');
        } else {
          data.nickname = t;
        }
      } else {
        throw validationError('nickname must be a string or null');
      }
    }

    if (hasAbout) {
      if (body.about === null) {
        data.about = null;
      } else if (typeof body.about === 'string') {
        if (body.about.length > 2000) {
          throw validationError('about must be at most 2000 characters');
        }
        data.about = body.about;
      } else {
        throw validationError('about must be a string or null');
      }
    }

    const updated = await this.userService.updateProfile(user.id, data);

    // Always push current name to WP/PP when the user has a linked account.
    // Existing accounts often already have a nice app `name` while WP still
    // shows the auto-generated login — any profile save must reconcile.
    if (updated.wordpressId != null) {
      try {
        await this.userService.syncAuthorDisplayName(updated);
      } catch (err) {
        logger.warn(
          { err, userId: updated.id, wordpressId: updated.wordpressId },
          'Failed to sync author display name to WordPress; app profile was saved'
        );
      }
    }

    sendJsonSuccess(res, toPublicUser(updated));
  };

  /** POST /user/me/avatar — upload multipart (`file`) que atualiza a foto de perfil. */
  public updateAvatar = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    if (!req.file) {
      throw validationError('Missing avatar file');
    }
    if (user.wordpressId == null) {
      throw badRequest('User has no linked WordPress account');
    }

    const updated = await userAvatarService.updateUserAvatar({
      userId: user.id,
      wordpressId: user.wordpressId,
      buffer: req.file.buffer,
    });
    sendJsonSuccess(res, toPublicUser(updated));
  };

  /** GET /user/me/badges — todas as insígnias ativas com flag `earned` e progresso atual. */
  public listBadges = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    const badges = await gamification.getUserBadges(user.id);
    sendJsonSuccess(res, badges);
  };

  /**
   * GET /user/me/frequency — dias em que leu notícia, data de hoje (YYYY-MM-DD, calendário BR),
   * status canônico da sequência (`currentStreak`, `readToday`, `graceActive`) e `readsToday`.
   * Strictly read-only (zero DB writes).
   */
  public getFrequency = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    const id = user.id;

    const daysWithReads = await gamification.getDaysWithReads(id);
    const today = brazilTodayYyyyMmDd();
    const readsToday = await countReadsToday(prisma, id, today);

    setFeedCacheHeaders(res, true);
    sendJsonSuccess(res, {
      daysWithReads,
      today,
      readsToday,
      ...computeStreakStatus(daysWithReads, today),
    });
  };

  /**
   * GET /user/me/ledger — extrato de XP e moedas do usuário autenticado (somente leitura).
   * Query: `limit` (1..50, default 20), `cursor` (id da última entrada da página anterior).
   */
  public getLedger = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }

    setFeedCacheHeaders(res, true);
    const page = await listUserLedger(user.id, {
      limit: req.query.limit,
      cursor: typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
    });
    sendJsonSuccess(res, page);
  };

  public recordRead = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    const userId = user.id;

    const wordpressPostId = Number(req.params.postId);
    if (!Number.isFinite(wordpressPostId)) {
      throw badRequest('Invalid postId');
    }

    const existingRead = await prisma.readPost.findUnique({
      where: { userId_wordpressPostId: { userId, wordpressPostId } },
      select: { id: true },
    });
    if (existingRead) {
      const [snapshot, viewsCount] = await Promise.all([
        gamification.notify('manual_recompute', { userId }),
        postViewService.getViewsCount(wordpressPostId),
      ]);
      sendJsonSuccess(res, {
        alreadyRead: true,
        viewed: true,
        wordpressPostId,
        viewsCount,
        user: snapshot.user,
        completedMissionsCount: snapshot.completedMissionsCount,
        daysWithReads: snapshot.daysWithReads,
        missions: snapshot.missions,
        badges: snapshot.badges,
        level: snapshot.level,
        rewards: [],
      });
      return;
    }

    const { slug } = req.body as { slug?: string };
    let prefer: 'post' | 'ad' | undefined;

    if (slug) {
      try {
        const resolved = await this.wordpressService.resolvePostBySlug(slug);
        if (resolved?.id === wordpressPostId) {
          prefer = resolved.kind;
        }
      } catch {
        // fallback to id-based checks below
      }
    }

    const post = await fetchPostOrAd(this.wordpressService, wordpressPostId, prefer);
    if (!post) {
      throw notFound('Post not found');
    }

    await this.postFolderService.ensureSystemFoldersForUser(userId);

    const snapshot = await gamification.notify('read', { userId, wordpressPostId });
    const viewsCount = await postViewService.getViewsCount(wordpressPostId);
    const alreadyRead = !snapshot.readCreated;

    sendJsonSuccess(res, {
      alreadyRead,
      viewed: true,
      wordpressPostId,
      viewsCount,
      user: snapshot.user,
      completedMissionsCount: snapshot.completedMissionsCount,
      daysWithReads: snapshot.daysWithReads,
      missions: snapshot.missions,
      badges: snapshot.badges,
      level: snapshot.level,
      rewards: alreadyRead ? [] : snapshot.rewards,
    });
  };

  /** GET /user/me/folders */
  public listFolders = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    const id = user.id;
    const [folders, lastByFolder, countByFolder] = await Promise.all([
      this.postFolderService.listFolders(id),
      this.postFolderService.getLastFavoriteWordpressPostIdByFolder(id),
      this.postFolderService.getFavoriteCountByFolder(id),
    ]);
    const uniquePostIds = [
      ...new Set(
        folders.map((f) => lastByFolder.get(f.id)).filter((pid): pid is number => pid != null)
      ),
    ];
    const imageByPostId = new Map<number, string | null>();
    await Promise.all(
      uniquePostIds.map(async (pid) => {
        const url = await fetchFeaturedImageUrl(this.wordpressService, pid);
        imageByPostId.set(pid, url);
      })
    );
    const data = folders.map((f) => {
      const lastWordpressPostId = lastByFolder.get(f.id) ?? null;
      const coverImageUrl =
        lastWordpressPostId != null ? imageByPostId.get(lastWordpressPostId) ?? null : null;
      return {
        ...f,
        coverImageUrl,
        lastWordpressPostId,
        itemCount: countByFolder.get(f.id) ?? 0,
      };
    });
    sendJsonSuccess(res, data);
  };

  /** GET /user/me/folders/:folderId/posts — posts WordPress completos + `categories` resolvidos (mais recentes primeiro). */
  public listPostsInFolder = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    const id = user.id;
    const { folderId } = req.params;
    if (!folderId) {
      throw validationError('Missing folder id');
    }
    const result = await this.postFolderService.listWordpressPostIdsInFolder(id, folderId);
    if (!result.ok) {
      throw notFound('Folder not found');
    }
    const orderedIds = result.wordpressPostIds;
    const resolved = await Promise.all(
      orderedIds.map(async (wordpressPostId) => {
        const post = await fetchPostOrAd(this.wordpressService, wordpressPostId);
        return post ? { wordpressPostId, post } : null;
      })
    );
    const pairs = resolved.filter((x): x is { wordpressPostId: number; post: IPost } => x != null);
    const uniqueCatIds = [...new Set(pairs.flatMap((p) => p.post.categories))];
    const categoryList =
      uniqueCatIds.length > 0 ? await this.wordpressService.getCategoriesById(uniqueCatIds) : [];
    const catById = new Map(categoryList.map((c) => [c.id, c]));
    const posts = pairs.map(({ wordpressPostId, post }) => {
      const categories = post.categories
        .map((cid) => catById.get(cid))
        .filter((c): c is ICategory => c != null);
      return {
        wordpressPostId,
        post,
        categories,
        categorySlug: categories[0]?.slug ?? '',
        image: getFeaturedImageUrl(post),
      };
    });
    sendJsonSuccess(res, { folderId, posts });
  };

  /** POST /user/me/folders — body `{ name }` */
  public createFolder = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    const id = user.id;
    const { name } = req.body as { name?: string };
    if (!name || typeof name !== 'string') {
      throw validationError('Missing folder name');
    }
    try {
      const folder = await this.postFolderService.createCustomFolder(id, name);
      sendJsonSuccess(res, folder, { status: 201 });
    } catch (e) {
      if (isHttpError(e)) throw e;
      throw badRequest(e instanceof Error ? e.message : 'Bad request');
    }
  };

  /** DELETE /user/me/folders/:folderId */
  public deleteFolder = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    const id = user.id;
    const { folderId } = req.params;
    if (!folderId) {
      throw validationError('Missing folder id');
    }
    try {
      const deleted = await this.postFolderService.deleteFolder(id, folderId);
      if (!deleted) {
        throw notFound('Folder not found');
      }
      sendJsonSuccess(res, { id: deleted.id });
    } catch (e) {
      if (isHttpError(e)) throw e;
      throw badRequest(e instanceof Error ? e.message : 'Bad request');
    }
  };

  /** POST /user/me/folders/:folderId/posts/:wordpressPostId */
  public addPostToFolder = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    const id = user.id;
    const { folderId, wordpressPostId: wpParam } = req.params;
    const wordpressPostId = Number(wpParam);
    if (!folderId || !Number.isFinite(wordpressPostId)) {
      throw validationError('Missing or invalid parameters');
    }
    const exists = await verifyWordpressPostExists(this.wordpressService, wordpressPostId);
    if (!exists) {
      throw notFound('Post not found');
    }
    const result = await this.postFolderService.addPostToFolder(id, folderId, wordpressPostId);
    if (!result.ok) {
      throw notFound('Folder not found');
    }

    const folder = await prisma.postFolder.findFirst({
      where: { id: folderId, userId: id },
      select: { internalKey: true },
    });
    if (folder?.internalKey === SYSTEM_FOLDER_KEY_LIKES) {
      const snapshot = await gamification.notify('like.added', { userId: id, wordpressPostId });
      sendJsonSuccess(res, {
        folderId,
        wordpressPostId,
        user: snapshot.user,
        completedMissionsCount: snapshot.completedMissionsCount,
        missions: snapshot.missions,
        badges: snapshot.badges,
        level: snapshot.level,
        rewards: snapshot.rewards,
      });
      return;
    }
    if (folder?.internalKey === SYSTEM_FOLDER_KEY_DEFAULT_SAVED) {
      const snapshot = await gamification.notify('save.added', { userId: id, wordpressPostId });
      sendJsonSuccess(res, {
        folderId,
        wordpressPostId,
        user: snapshot.user,
        completedMissionsCount: snapshot.completedMissionsCount,
        missions: snapshot.missions,
        badges: snapshot.badges,
        level: snapshot.level,
        rewards: snapshot.rewards,
      });
      return;
    }

    sendJsonSuccess(res, { folderId, wordpressPostId });
  };

  /** DELETE /user/me/folders/:folderId/posts/:wordpressPostId */
  public removePostFromFolder = async (req: Request, res: Response): Promise<void> => {
    const user = req.appUser;
    if (!user) {
      throw unauthorized('Unauthorized');
    }
    const id = user.id;
    const { folderId, wordpressPostId: wpParam } = req.params;
    const wordpressPostId = Number(wpParam);
    if (!folderId || !Number.isFinite(wordpressPostId)) {
      throw validationError('Missing or invalid parameters');
    }
    const result = await this.postFolderService.removePostFromFolder(id, folderId, wordpressPostId);
    if (!result.ok) {
      throw notFound('Folder not found');
    }
    const folder = await prisma.postFolder.findFirst({
      where: { id: folderId, userId: id },
      select: { internalKey: true },
    });
    if (folder?.internalKey === SYSTEM_FOLDER_KEY_LIKES) {
      const snapshot = await gamification.notify('like.removed', { userId: id, wordpressPostId });
      sendJsonSuccess(res, {
        folderId,
        wordpressPostId,
        user: snapshot.user,
        completedMissionsCount: snapshot.completedMissionsCount,
        missions: snapshot.missions,
        badges: snapshot.badges,
        level: snapshot.level,
        rewards: snapshot.rewards,
      });
      return;
    }
    if (folder?.internalKey === SYSTEM_FOLDER_KEY_DEFAULT_SAVED) {
      const snapshot = await gamification.notify('save.removed', { userId: id, wordpressPostId });
      sendJsonSuccess(res, {
        folderId,
        wordpressPostId,
        user: snapshot.user,
        completedMissionsCount: snapshot.completedMissionsCount,
        missions: snapshot.missions,
        badges: snapshot.badges,
        level: snapshot.level,
        rewards: snapshot.rewards,
      });
      return;
    }

    sendJsonSuccess(res, { folderId, wordpressPostId });
  };
}
