import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { gamification } from '../../src/services';
import {
  SYSTEM_FOLDER_KEY_DEFAULT_SAVED,
  SYSTEM_FOLDER_KEY_LIKES,
} from '../../src/services/postFolder.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedMission, seedUser, TEST_UIDS } from '../helpers/seed';
import {
  mockWordpressPostExists,
  restoreWordpressMocks,
  stubCategory,
  stubPost,
} from '../helpers/wordpressMock';
import { wordpressService } from '../../src/services/wordpress.service';

const POST_ID = 101;

describe('system folders', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('cannot delete likes or default_saved system folders', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);

    const folders = await prisma.postFolder.findMany({ where: { userId: user.id } });
    const likes = folders.find((f) => f.internalKey === SYSTEM_FOLDER_KEY_LIKES);
    const saved = folders.find((f) => f.internalKey === SYSTEM_FOLDER_KEY_DEFAULT_SAVED);
    expect(likes).toBeTruthy();
    expect(saved).toBeTruthy();

    const delLikes = await request(app)
      .delete(`/user/me/folders/${likes!.id}`)
      .set('Authorization', auth);
    expect(delLikes.status).toBe(400);
    expect(delLikes.body.message).toMatch(/Cannot delete system folder/i);

    const delSaved = await request(app)
      .delete(`/user/me/folders/${saved!.id}`)
      .set('Authorization', auth);
    expect(delSaved.status).toBe(400);
    expect(delSaved.body.message).toMatch(/Cannot delete system folder/i);

    const remaining = await prisma.postFolder.count({ where: { userId: user.id } });
    expect(remaining).toBe(2);
  });

  it('can delete a custom folder', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);

    const created = await request(app)
      .post('/user/me/folders')
      .set('Authorization', auth)
      .send({ name: 'Viagens' });
    expect(created.status).toBe(201);
    const folderId = created.body.data.id as string;

    const deleted = await request(app)
      .delete(`/user/me/folders/${folderId}`)
      .set('Authorization', auth);
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.id).toBe(folderId);
  });

  it('rejects reserved folder names curtidas/Salvos (case-insensitive)', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);

    const reserved = ['curtidas', 'CURTIDAS', 'Salvos', 'salvos', ' SALVOS '];
    for (const name of reserved) {
      const res = await request(app)
        .post('/user/me/folders')
        .set('Authorization', auth)
        .send({ name });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Reserved folder name/i);
    }

    const customCount = await prisma.postFolder.count({
      where: { userId: user.id, internalKey: null },
    });
    expect(customCount).toBe(0);
  });

  it('lists folders ordered by createdAt ascending', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);

    const system = await prisma.postFolder.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(system).toHaveLength(2);

    // Force deterministic timestamps so ordering is not flaky under same-ms inserts.
    const t0 = new Date('2026-01-01T12:00:00.000Z');
    const t1 = new Date('2026-01-01T12:00:01.000Z');
    const t2 = new Date('2026-01-01T12:00:02.000Z');
    const t3 = new Date('2026-01-01T12:00:03.000Z');

    await prisma.postFolder.update({
      where: { id: system[0]!.id },
      data: { createdAt: t0 },
    });
    await prisma.postFolder.update({
      where: { id: system[1]!.id },
      data: { createdAt: t1 },
    });

    const alpha = await prisma.postFolder.create({
      data: { userId: user.id, name: 'Alpha', internalKey: null, createdAt: t2 },
    });
    const beta = await prisma.postFolder.create({
      data: { userId: user.id, name: 'Beta', internalKey: null, createdAt: t3 },
    });

    const listed = await request(app).get('/user/me/folders').set('Authorization', auth);
    expect(listed.status).toBe(200);
    const ids = (listed.body.data as Array<{ id: string; name: string }>).map((f) => f.id);
    expect(ids).toEqual([system[0]!.id, system[1]!.id, alpha.id, beta.id]);

    const createdAts = (
      listed.body.data as Array<{ id: string; createdAt: string }>
    ).map((f) => new Date(f.createdAt).getTime());
    expect(createdAts).toEqual([...createdAts].sort((a, b) => a - b));
  });

  describe('cross-user folder isolation (L1 / Stage B1)', () => {
    beforeEach(() => {
      mockWordpressPostExists(stubPost(POST_ID));
      vi.spyOn(wordpressService, 'getCategoriesById').mockResolvedValue([stubCategory()]);
    });

    afterEach(() => {
      restoreWordpressMocks();
    });

    async function seedOwnerWithCustomFolder() {
      const owner = await seedUser({ firebaseUid: TEST_UIDS.user, withSystemFolders: true });
      const intruder = await seedUser({ firebaseUid: TEST_UIDS.user2, withSystemFolders: true });
      const folder = await prisma.postFolder.create({
        data: { userId: owner.id, name: 'Segredos do dono', internalKey: null },
      });
      await prisma.favorite.createMany({
        data: [
          { folderId: folder.id, wordpressPostId: POST_ID },
          { folderId: folder.id, wordpressPostId: 202 },
        ],
      });
      return {
        owner,
        intruder,
        folder,
        ownerAuth: bearerFor(owner.firebaseUid, owner.email),
        intruderAuth: bearerFor(intruder.firebaseUid, intruder.email),
      };
    }

    it("DELETE another user's custom folder returns 404 and leaves the folder and its items intact", async () => {
      const { owner, folder, intruderAuth } = await seedOwnerWithCustomFolder();
      const before = await prisma.postFolder.findUniqueOrThrow({ where: { id: folder.id } });
      const foldersBefore = await prisma.postFolder.count();

      const res = await request(app)
        .delete(`/user/me/folders/${folder.id}`)
        .set('Authorization', intruderAuth);

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
      expect(res.body.message).toMatch(/Folder not found/i);
      // 404 (not 403): the response must not confirm that the folder exists.
      expect(res.body.data).toBeUndefined();

      const after = await prisma.postFolder.findUniqueOrThrow({ where: { id: folder.id } });
      expect(after).toEqual(before);
      expect(after.userId).toBe(owner.id);
      expect(await prisma.postFolder.count()).toBe(foldersBefore);

      const items = await prisma.favorite.findMany({
        where: { folderId: folder.id },
        orderBy: { wordpressPostId: 'asc' },
      });
      expect(items.map((f) => f.wordpressPostId)).toEqual([POST_ID, 202]);
    });

    it("DELETE another user's system folder is also a 404 (not the 400 'system folder' answer) and keeps it", async () => {
      const { owner, intruderAuth } = await seedOwnerWithCustomFolder();
      const ownerLikes = await prisma.postFolder.findFirstOrThrow({
        where: { userId: owner.id, internalKey: SYSTEM_FOLDER_KEY_LIKES },
      });

      const res = await request(app)
        .delete(`/user/me/folders/${ownerLikes.id}`)
        .set('Authorization', intruderAuth);

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
      expect(await prisma.postFolder.findUnique({ where: { id: ownerLikes.id } })).not.toBeNull();
    });

    it("GET /user/me/folders/:id/posts of another user's folder returns 404 and leaks nothing", async () => {
      const { folder, ownerAuth, intruderAuth } = await seedOwnerWithCustomFolder();

      // Positive control: the owner does see the posts, so the 404 below is about ownership only.
      const own = await request(app)
        .get(`/user/me/folders/${folder.id}/posts`)
        .set('Authorization', ownerAuth);
      expect(own.status).toBe(200);
      expect(own.body.data.folderId).toBe(folder.id);
      expect(own.body.data.posts.map((p: { wordpressPostId: number }) => p.wordpressPostId).sort()).toEqual(
        [POST_ID, 202]
      );

      vi.mocked(wordpressService.getPost).mockClear();
      vi.mocked(wordpressService.getAd).mockClear();
      vi.mocked(wordpressService.getCategoriesById).mockClear();

      const res = await request(app)
        .get(`/user/me/folders/${folder.id}/posts`)
        .set('Authorization', intruderAuth);

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
      expect(res.body.data).toBeUndefined();

      // Zero data leaked: no post payload, ids, titles or folder echo anywhere in the body…
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain('posts');
      expect(raw).not.toContain('"wordpressPostId"');
      expect(raw).not.toContain(`Post ${POST_ID}`);
      expect(raw).not.toContain(folder.id);
      // …and WordPress was never even asked about the foreign items.
      expect(wordpressService.getPost).not.toHaveBeenCalled();
      expect(wordpressService.getAd).not.toHaveBeenCalled();
      expect(wordpressService.getCategoriesById).not.toHaveBeenCalled();
    });

    it("listing another user's system folder (likes/saved) is a 404 too, and a nonexistent id is indistinguishable", async () => {
      const { owner, intruderAuth } = await seedOwnerWithCustomFolder();
      const ownerSaved = await prisma.postFolder.findFirstOrThrow({
        where: { userId: owner.id, internalKey: SYSTEM_FOLDER_KEY_DEFAULT_SAVED },
      });
      await prisma.favorite.create({ data: { folderId: ownerSaved.id, wordpressPostId: POST_ID } });

      const foreign = await request(app)
        .get(`/user/me/folders/${ownerSaved.id}/posts`)
        .set('Authorization', intruderAuth);
      const missing = await request(app)
        .get('/user/me/folders/00000000-0000-4000-8000-000000000099/posts')
        .set('Authorization', intruderAuth);

      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      // No existence oracle: a foreign folder answers exactly like a nonexistent one.
      expect(foreign.body).toEqual(missing.body);
    });

    it("the intruder's own folder list never contains the owner's folders", async () => {
      const { folder, intruderAuth } = await seedOwnerWithCustomFolder();

      const res = await request(app).get('/user/me/folders').set('Authorization', intruderAuth);

      expect(res.status).toBe(200);
      const ids = (res.body.data as Array<{ id: string }>).map((f) => f.id);
      expect(ids).not.toContain(folder.id);
      expect(ids).toHaveLength(2); // only the intruder's two system folders
      expect(JSON.stringify(res.body)).not.toContain('Segredos do dono');
    });

    it('requires authentication for delete and list', async () => {
      const { folder } = await seedOwnerWithCustomFolder();

      const del = await request(app).delete(`/user/me/folders/${folder.id}`);
      const list = await request(app).get(`/user/me/folders/${folder.id}/posts`);

      expect(del.status).toBe(401);
      expect(list.status).toBe(401);
      expect(await prisma.postFolder.findUnique({ where: { id: folder.id } })).not.toBeNull();
    });
  });

  describe('custom folders do not trigger gamification (L1 / Stage B1)', () => {
    beforeEach(() => {
      mockWordpressPostExists(stubPost(POST_ID));
    });

    afterEach(() => {
      restoreWordpressMocks();
    });

    /** Gamification footprint of a user: every table the engine could write to. */
    async function footprint(userId: string) {
      const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
      return {
        xp: user.xp,
        coins: user.coins,
        userMissions: await prisma.userMission.count({ where: { userId } }),
        ledger: await prisma.rewardLedger.count({ where: { userId } }),
        userBadges: await prisma.userBadge.count({ where: { userId } }),
      };
    }

    async function setup() {
      const user = await seedUser({ withSystemFolders: true });
      const auth = bearerFor(user.firebaseUid, user.email);
      // Missions that WOULD complete on a single like / save, with real rewards.
      const likeMission = await seedMission({
        key: 'folder_like_1',
        metricKey: 'total_likes',
        target: 1,
        coinReward: 5,
        xpReward: 7,
        isReversible: true,
      });
      const saveMission = await seedMission({
        key: 'folder_save_1',
        metricKey: 'total_saves',
        target: 1,
        coinReward: 11,
        xpReward: 13,
        isReversible: true,
      });
      const custom = await request(app)
        .post('/user/me/folders')
        .set('Authorization', auth)
        .send({ name: 'Viagens' });
      expect(custom.status).toBe(201);
      const folders = await prisma.postFolder.findMany({ where: { userId: user.id } });
      return {
        user,
        auth,
        likeMission,
        saveMission,
        customId: custom.body.data.id as string,
        likesId: folders.find((f) => f.internalKey === SYSTEM_FOLDER_KEY_LIKES)!.id,
        savedId: folders.find((f) => f.internalKey === SYSTEM_FOLDER_KEY_DEFAULT_SAVED)!.id,
      };
    }

    it('adding and removing a post in a custom folder returns no snapshot and changes no mission/XP/ledger state', async () => {
      const { user, auth, customId } = await setup();
      const baseline = await footprint(user.id);
      expect(baseline).toMatchObject({ xp: 0, coins: 0, userMissions: 0, ledger: 0, userBadges: 0 });

      const add = await request(app)
        .post(`/user/me/folders/${customId}/posts/${POST_ID}`)
        .set('Authorization', auth)
        .send({});
      expect(add.status).toBe(200);
      // Exactly the bare acknowledgement — none of the gamification snapshot fields.
      expect(add.body.data).toEqual({ folderId: customId, wordpressPostId: POST_ID });
      for (const key of ['user', 'missions', 'badges', 'level', 'rewards', 'completedMissionsCount']) {
        expect(add.body.data, key).not.toHaveProperty(key);
      }
      expect(await prisma.favorite.count({ where: { folderId: customId } })).toBe(1);
      expect(await footprint(user.id)).toEqual(baseline);

      const remove = await request(app)
        .delete(`/user/me/folders/${customId}/posts/${POST_ID}`)
        .set('Authorization', auth);
      expect(remove.status).toBe(200);
      expect(remove.body.data).toEqual({ folderId: customId, wordpressPostId: POST_ID });
      for (const key of ['user', 'missions', 'badges', 'level', 'rewards', 'completedMissionsCount']) {
        expect(remove.body.data, key).not.toHaveProperty(key);
      }
      expect(await prisma.favorite.count({ where: { folderId: customId } })).toBe(0);
      expect(await footprint(user.id)).toEqual(baseline);
    });

    it('a post that sits in a custom folder does not count towards like/save missions', async () => {
      const { user, auth, customId, likeMission, saveMission } = await setup();

      await request(app)
        .post(`/user/me/folders/${customId}/posts/${POST_ID}`)
        .set('Authorization', auth)
        .send({})
        .expect(200);

      // Even when the engine is explicitly recomputed, custom-folder items are not likes/saves.
      const recomputed = await gamification.recompute(user.id);
      expect(recomputed.rewards).toEqual([]);
      for (const mission of [likeMission, saveMission]) {
        const row = await prisma.userMission.findUnique({
          where: { userId_missionId: { userId: user.id, missionId: mission.id } },
        });
        expect(row?.completed ?? false, mission.key).toBe(false);
      }
      expect(
        await prisma.rewardLedger.count({
          where: { userId: user.id, source: { startsWith: 'MISSION:' } },
        })
      ).toBe(0);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).xp).toBe(0);
    });

    it('control: the same add/remove on the system likes and default_saved folders DOES return a snapshot and move XP/ledger', async () => {
      const { user, auth, likesId, savedId, likeMission, saveMission } = await setup();

      const like = await request(app)
        .post(`/user/me/folders/${likesId}/posts/${POST_ID}`)
        .set('Authorization', auth)
        .send({});
      expect(like.status).toBe(200);
      expect(like.body.data.user.id).toBe(user.id);
      expect(like.body.data.rewards).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: `MISSION:${likeMission.id}`, reason: 'granted', xpDelta: 7 }),
        ])
      );
      expect(like.body.data.missions).toBeInstanceOf(Array);

      const save = await request(app)
        .post(`/user/me/folders/${savedId}/posts/${POST_ID}`)
        .set('Authorization', auth)
        .send({});
      expect(save.status).toBe(200);
      expect(save.body.data.rewards).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: `MISSION:${saveMission.id}`, reason: 'granted', xpDelta: 13 }),
        ])
      );

      const afterAdd = await footprint(user.id);
      expect(afterAdd.xp).toBe(7 + 13);
      expect(afterAdd.coins).toBe(5 + 11);
      expect(afterAdd.ledger).toBeGreaterThanOrEqual(2);

      // Removal from system folders also returns a snapshot (reversible missions are revoked).
      const unlike = await request(app)
        .delete(`/user/me/folders/${likesId}/posts/${POST_ID}`)
        .set('Authorization', auth);
      expect(unlike.status).toBe(200);
      expect(unlike.body.data.user.id).toBe(user.id);
      expect(unlike.body.data.rewards).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: `MISSION:${likeMission.id}`, reason: 'revoked', xpDelta: -7 }),
        ])
      );
      expect((await footprint(user.id)).xp).toBe(13);
    });
  });
});
