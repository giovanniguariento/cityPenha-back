import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import {
  SYSTEM_FOLDER_KEY_DEFAULT_SAVED,
  SYSTEM_FOLDER_KEY_LIKES,
} from '../../src/services/postFolder.service';
import { wordpressService } from '../../src/services/wordpress.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedUser, TEST_UIDS } from '../helpers/seed';
import { mockWordpressPostExists, restoreWordpressMocks, stubPost } from '../helpers/wordpressMock';

const POST_A = 101;
const POST_B = 202;

describe('likes and saves API (H1)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
    mockWordpressPostExists(stubPost(POST_A));
  });

  afterEach(() => {
    restoreWordpressMocks();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('toggles like into the likes folder and updates global likesCount', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const likesFolder = await prisma.postFolder.findFirstOrThrow({
      where: { userId: user.id, internalKey: SYSTEM_FOLDER_KEY_LIKES },
    });

    const liked = await request(app)
      .post(`/post/${POST_A}/like`)
      .set('Authorization', auth)
      .send({});
    expect(liked.status).toBe(200);
    expect(liked.body.data.liked).toBe(true);
    expect(liked.body.data.likesCount).toBe(1);
    expect(liked.body.data.user.id).toBe(user.id);
    expect(Array.isArray(liked.body.data.missions)).toBe(true);
    expect(Array.isArray(liked.body.data.rewards)).toBe(true);

    const favorite = await prisma.favorite.findUnique({
      where: {
        folderId_wordpressPostId: { folderId: likesFolder.id, wordpressPostId: POST_A },
      },
    });
    expect(favorite).not.toBeNull();

    const unliked = await request(app)
      .post(`/post/${POST_A}/like`)
      .set('Authorization', auth)
      .send({});
    expect(unliked.status).toBe(200);
    expect(unliked.body.data.liked).toBe(false);
    expect(unliked.body.data.likesCount).toBe(0);

    const afterUnlike = await prisma.favorite.findUnique({
      where: {
        folderId_wordpressPostId: { folderId: likesFolder.id, wordpressPostId: POST_A },
      },
    });
    expect(afterUnlike).toBeNull();
  });

  it('aggregates likesCount across users for the same post', async () => {
    const user1 = await seedUser({ firebaseUid: TEST_UIDS.user, withSystemFolders: true });
    const user2 = await seedUser({ firebaseUid: TEST_UIDS.user2, withSystemFolders: true });

    const like1 = await request(app)
      .post(`/post/${POST_A}/like`)
      .set('Authorization', bearerFor(user1.firebaseUid, user1.email))
      .send({});
    expect(like1.status).toBe(200);
    expect(like1.body.data.likesCount).toBe(1);

    const like2 = await request(app)
      .post(`/post/${POST_A}/like`)
      .set('Authorization', bearerFor(user2.firebaseUid, user2.email))
      .send({});
    expect(like2.status).toBe(200);
    expect(like2.body.data.likesCount).toBe(2);
  });

  it('saves and unsaves a post on default_saved with gamification snapshot', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const savedFolder = await prisma.postFolder.findFirstOrThrow({
      where: { userId: user.id, internalKey: SYSTEM_FOLDER_KEY_DEFAULT_SAVED },
    });

    const saved = await request(app)
      .post(`/user/me/folders/${savedFolder.id}/posts/${POST_A}`)
      .set('Authorization', auth)
      .send({});
    expect(saved.status).toBe(200);
    expect(saved.body.data.folderId).toBe(savedFolder.id);
    expect(saved.body.data.wordpressPostId).toBe(POST_A);
    expect(saved.body.data.user.id).toBe(user.id);
    expect(Array.isArray(saved.body.data.missions)).toBe(true);
    expect(Array.isArray(saved.body.data.rewards)).toBe(true);

    const favorite = await prisma.favorite.findUnique({
      where: {
        folderId_wordpressPostId: { folderId: savedFolder.id, wordpressPostId: POST_A },
      },
    });
    expect(favorite).not.toBeNull();

    const unsaved = await request(app)
      .delete(`/user/me/folders/${savedFolder.id}/posts/${POST_A}`)
      .set('Authorization', auth);
    expect(unsaved.status).toBe(200);
    expect(unsaved.body.data.folderId).toBe(savedFolder.id);
    expect(unsaved.body.data.user.id).toBe(user.id);

    const afterUnsave = await prisma.favorite.findUnique({
      where: {
        folderId_wordpressPostId: { folderId: savedFolder.id, wordpressPostId: POST_A },
      },
    });
    expect(afterUnsave).toBeNull();
  });

  it('returns 404 when adding or removing a post using another user’s folderId (IDOR)', async () => {
    const owner = await seedUser({ firebaseUid: TEST_UIDS.user, withSystemFolders: true });
    const intruder = await seedUser({ firebaseUid: TEST_UIDS.user2, withSystemFolders: true });
    const ownerSaved = await prisma.postFolder.findFirstOrThrow({
      where: { userId: owner.id, internalKey: SYSTEM_FOLDER_KEY_DEFAULT_SAVED },
    });
    const intruderAuth = bearerFor(intruder.firebaseUid, intruder.email);

    const add = await request(app)
      .post(`/user/me/folders/${ownerSaved.id}/posts/${POST_A}`)
      .set('Authorization', intruderAuth)
      .send({});
    expect(add.status).toBe(404);
    expect(add.body.error).toBe('NOT_FOUND');

    await prisma.favorite.create({
      data: { folderId: ownerSaved.id, wordpressPostId: POST_A },
    });

    const remove = await request(app)
      .delete(`/user/me/folders/${ownerSaved.id}/posts/${POST_A}`)
      .set('Authorization', intruderAuth);
    expect(remove.status).toBe(404);
    expect(remove.body.error).toBe('NOT_FOUND');

    const stillThere = await prisma.favorite.findUnique({
      where: {
        folderId_wordpressPostId: { folderId: ownerSaved.id, wordpressPostId: POST_A },
      },
    });
    expect(stillThere).not.toBeNull();
  });

  it('requires auth for like and returns 404 for missing WordPress post', async () => {
    const noAuth = await request(app).post(`/post/${POST_A}/like`).send({});
    expect(noAuth.status).toBe(401);

    restoreWordpressMocks();
    vi.spyOn(wordpressService, 'getPost').mockRejectedValue(new Error('not found'));
    vi.spyOn(wordpressService, 'getAd').mockRejectedValue(new Error('not found'));

    const user = await seedUser({ withSystemFolders: true });
    const missing = await request(app)
      .post(`/post/${POST_B}/like`)
      .set('Authorization', bearerFor(user.firebaseUid, user.email))
      .send({});
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('NOT_FOUND');
  });
});
