import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { gamification } from '../../src/services';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedAdminUser, seedMission, seedUser } from '../helpers/seed';
import { mockWordpressPostExists, restoreWordpressMocks, stubPost } from '../helpers/wordpressMock';

const POST_ID = 101;

describe('levels progression (M2) & permanent levels (P0-03)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
    mockWordpressPostExists(stubPost(POST_ID));
  });

  afterEach(() => {
    restoreWordpressMocks();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  async function seedThreeLevels() {
    await prisma.level.createMany({
      data: [
        { levelNumber: 1, minXp: 0, minCompletedMissions: 0, title: 'Iniciante', rewardCoins: 0, rewardXp: 0 },
        { levelNumber: 2, minXp: 40, minCompletedMissions: 1, title: 'Explorador', rewardCoins: 10, rewardXp: 15 },
        { levelNumber: 3, minXp: 200, minCompletedMissions: 2, title: 'Guardião', rewardCoins: 25, rewardXp: 30 },
      ],
    });
  }

  it('blocks level-up via minCompletedMissions even when XP exceeds minXp, then unlocks on mission completion', async () => {
    await seedThreeLevels();
    await seedMission({
      key: 'gate_like_1',
      title: 'Curtir 1 post',
      metricKey: 'total_likes',
      target: 1,
      coinReward: 0,
      xpReward: 0,
    });

    const user = await seedUser({ withSystemFolders: true });
    await prisma.user.update({ where: { id: user.id }, data: { xp: 60 } });
    const auth = bearerFor(user.firebaseUid, user.email);

    const blockedRes = await request(app).get('/user/me').set('Authorization', auth);
    expect(blockedRes.status).toBe(200);
    expect(blockedRes.body.data.level).toEqual(
      expect.objectContaining({
        levelNumber: 1,
        minXp: 0,
        minCompletedMissions: 0,
        title: 'Iniciante',
      })
    );
    // Band XP floor=0 span=40 → clamped 100%; missions 0/1 → 0% → average = 50
    expect(blockedRes.body.data.levelProgress).toEqual({
      percentage: 50,
      currentLevel: 1,
      nextLevel: 2,
      xp: { current: 60, requiredForNext: 40, bandMinXp: 0 },
      missions: { current: 0, requiredForNext: 1 },
    });
    expect(blockedRes.body.data.user.xp).toBe(60);
    expect(blockedRes.body.data.user.coins).toBe(0);
    expect(await prisma.rewardLedger.count({ where: { userId: user.id } })).toBe(0);

    // Completing 1 mission unlocks Level 2 and pays LEVEL_UP:2 once (real write action).
    const liked = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(liked.status).toBe(200);
    expect(liked.body.data.level.levelNumber).toBe(2);
    expect(liked.body.data.rewards).toContainEqual(
      expect.objectContaining({
        source: 'LEVEL_UP:2',
        reason: 'granted',
        coinsDelta: 10,
        xpDelta: 15,
      })
    );

    const unlockedMe = await request(app).get('/user/me').set('Authorization', auth);
    expect(unlockedMe.status).toBe(200);
    expect(unlockedMe.body.data.level.levelNumber).toBe(2);
    expect(unlockedMe.body.data.user.xp).toBe(75); // 60 + 15
    expect(unlockedMe.body.data.user.coins).toBe(10);
    // Toward Level 3 (band floor=40, span=160): (75-40)/160 = 21.875%, missions 1/2 = 50% → 35.94%
    expect(unlockedMe.body.data.levelProgress).toEqual({
      percentage: 35.94,
      currentLevel: 2,
      nextLevel: 3,
      xp: { current: 75, requiredForNext: 200, bandMinXp: 40 },
      missions: { current: 1, requiredForNext: 2 },
    });
  });

  it('pays a multi-level jump (1 -> 3) once via POST /admin/recompute/:userId; GET /user/me only reads it back', async () => {
    await prisma.level.createMany({
      data: [
        { levelNumber: 1, minXp: 0, minCompletedMissions: 0, title: 'Iniciante', rewardCoins: 0, rewardXp: 0 },
        { levelNumber: 2, minXp: 50, minCompletedMissions: 0, title: 'Explorador', rewardCoins: 5, rewardXp: 10 },
        { levelNumber: 3, minXp: 100, minCompletedMissions: 0, title: 'Guardião', rewardCoins: 15, rewardXp: 25 },
      ],
    });

    const admin = await seedAdminUser();
    const adminAuth = bearerFor(admin.firebaseUid, admin.email);
    const user = await seedUser({ withSystemFolders: true });
    await prisma.user.update({ where: { id: user.id }, data: { xp: 120 } });
    const auth = bearerFor(user.firebaseUid, user.email);

    const recompute = await request(app)
      .post(`/admin/recompute/${user.id}`)
      .set('Authorization', adminAuth);
    expect(recompute.status).toBe(200);
    expect(recompute.body.data.level).toEqual(
      expect.objectContaining({ levelNumber: 3, minXp: 100, minCompletedMissions: 0, title: 'Guardião' })
    );
    expect(recompute.body.data.rewards).toEqual([
      { source: 'LEVEL_UP:2', reason: 'granted', coinsDelta: 5, xpDelta: 10 },
      { source: 'LEVEL_UP:3', reason: 'granted', coinsDelta: 15, xpDelta: 25 },
    ]);

    const firstMe = await request(app).get('/user/me').set('Authorization', auth);
    expect(firstMe.status).toBe(200);
    expect(firstMe.body.data.level.levelNumber).toBe(3);
    expect(firstMe.body.data.user.xp).toBe(155); // 120 + 10 + 25
    expect(firstMe.body.data.user.coins).toBe(20); // 5 + 15
    expect(firstMe.body.data.levelProgress).toEqual({
      percentage: 100,
      currentLevel: 3,
      nextLevel: null,
      xp: { current: 155, requiredForNext: null, bandMinXp: 100 },
      missions: { current: 0, requiredForNext: null },
    });

    const again = await request(app)
      .post(`/admin/recompute/${user.id}`)
      .set('Authorization', adminAuth);
    expect(again.status).toBe(200);
    expect(again.body.data.rewards).toEqual([]);

    const persistedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(persistedUser.xp).toBe(155);
    expect(persistedUser.coins).toBe(20);
    expect(persistedUser.highestLevelNumber).toBe(3);

    const ledgerRows = await prisma.rewardLedger.findMany({
      where: { userId: user.id, source: { in: ['LEVEL_UP:2', 'LEVEL_UP:3'] } },
      orderBy: { source: 'asc' },
    });
    expect(ledgerRows).toHaveLength(2);
    expect(ledgerRows[0]).toEqual(
      expect.objectContaining({ source: 'LEVEL_UP:2', reason: 'granted', coinsDelta: 5, xpDelta: 10 })
    );
    expect(ledgerRows[1]).toEqual(
      expect.objectContaining({ source: 'LEVEL_UP:3', reason: 'granted', coinsDelta: 15, xpDelta: 25 })
    );
  });

  it('returns null level and levelProgress on GET /user/me when levels table is empty', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);

    const res = await request(app).get('/user/me').set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.data.level).toBeNull();
    expect(res.body.data.levelProgress).toBeNull();
  });

  describe('levels never go down (P0-03)', () => {
    async function seedReversibleLikeGate() {
      await prisma.level.createMany({
        data: [
          { levelNumber: 1, minXp: 0, minCompletedMissions: 0, title: 'Iniciante' },
          { levelNumber: 2, minXp: 20, minCompletedMissions: 1, title: 'Explorador', rewardCoins: 10, rewardXp: 5 },
          { levelNumber: 3, minXp: 500, minCompletedMissions: 3, title: 'Guardião' },
        ],
      });
      return seedMission({
        key: 'like_10_posts',
        title: 'Curtir (reversível)',
        metricKey: 'total_likes',
        target: 1,
        coinReward: 50,
        xpReward: 20,
        isReversible: true,
      });
    }

    it('losing a reversible mission (unlike) below Level 2 thresholds keeps level 2 and the persisted high-water mark', async () => {
      const mission = await seedReversibleLikeGate();
      const user = await seedUser({ withSystemFolders: true });
      const auth = bearerFor(user.firebaseUid, user.email);

      const liked = await request(app).post(`/post/${POST_ID}/like`).set('Authorization', auth).send({});
      expect(liked.status).toBe(200);
      expect(liked.body.data.level.levelNumber).toBe(2);
      expect(liked.body.data.rewards).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: `MISSION:${mission.id}`, reason: 'granted', xpDelta: 20 }),
          expect.objectContaining({ source: 'LEVEL_UP:2', reason: 'granted', coinsDelta: 10, xpDelta: 5 }),
        ])
      );
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).highestLevelNumber).toBe(2);

      const unliked = await request(app).post(`/post/${POST_ID}/like`).set('Authorization', auth).send({});
      expect(unliked.status).toBe(200);
      expect(unliked.body.data.liked).toBe(false);
      expect(unliked.body.data.rewards).toContainEqual(
        expect.objectContaining({
          source: `MISSION:${mission.id}`,
          reason: 'revoked',
          coinsDelta: -50,
          xpDelta: -20,
        })
      );
      // XP 5 (< 20) and 0 completed missions: below Level 2 on both axes, still Level 2.
      expect(unliked.body.data.completedMissionsCount).toBe(0);
      expect(unliked.body.data.user.xp).toBe(5);
      expect(unliked.body.data.level.levelNumber).toBe(2);

      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.highestLevelNumber).toBe(2);
      expect(
        await prisma.rewardLedger.count({ where: { userId: user.id, source: { startsWith: 'LEVEL_UP:' }, reason: 'revoked' } })
      ).toBe(0);

      const me = await request(app).get('/user/me').set('Authorization', auth);
      expect(me.body.data.level.levelNumber).toBe(2);
      // Band floor=20: (5-20)/480 clamped to 0%; missions 0/3 = 0% → 0%
      expect(me.body.data.levelProgress).toEqual({
        percentage: 0,
        currentLevel: 2,
        nextLevel: 3,
        xp: { current: 5, requiredForNext: 500, bandMinXp: 20 },
        missions: { current: 0, requiredForNext: 3 },
      });
    });

    it('re-crossing Level 2 after a drop does not double-pay LEVEL_UP:2', async () => {
      await seedReversibleLikeGate();
      const user = await seedUser({ withSystemFolders: true });
      const auth = bearerFor(user.firebaseUid, user.email);

      for (let i = 0; i < 3; i += 1) {
        const res = await request(app).post(`/post/${POST_ID}/like`).set('Authorization', auth).send({});
        expect(res.status).toBe(200);
        expect(res.body.data.level.levelNumber).toBe(2);
      }

      const levelUpRows = await prisma.rewardLedger.findMany({
        where: { userId: user.id, source: 'LEVEL_UP:2' },
      });
      expect(levelUpRows).toHaveLength(1);
      expect(levelUpRows[0]).toEqual(expect.objectContaining({ reason: 'granted', coinsDelta: 10, xpDelta: 5 }));
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      // like (+20 mission +5 level) -> unlike (-20) -> like (+20) = 25 XP, coins 50+10-50+50 = 60.
      expect(stored.xp).toBe(25);
      expect(stored.coins).toBe(60);
      expect(stored.highestLevelNumber).toBe(2);
    });

    it('XP lost by deleting a comment never demotes the user', async () => {
      await prisma.level.createMany({
        data: [
          { levelNumber: 1, minXp: 0, title: 'Iniciante' },
          { levelNumber: 2, minXp: 1, title: 'Comentarista' },
        ],
      });
      const user = await seedUser({ withSystemFolders: true });
      const auth = bearerFor(user.firebaseUid, user.email);

      const created = await request(app)
        .post(`/post/${POST_ID}/comments`)
        .set('Authorization', auth)
        .send({ content: 'Primeiro!' });
      expect(created.status).toBe(201);
      expect(created.body.data.level.levelNumber).toBe(2);

      const del = await request(app)
        .delete(`/comment/${created.body.data.comment.id}`)
        .set('Authorization', auth);
      expect(del.status).toBe(200);
      expect(del.body.data.user.xp).toBe(0);
      expect(del.body.data.level.levelNumber).toBe(2);

      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.xp).toBe(0);
      expect(stored.highestLevelNumber).toBe(2);
    });

    it('concurrent recomputes persist the high-water mark and pay LEVEL_UP:2 exactly once', async () => {
      await prisma.level.createMany({
        data: [
          { levelNumber: 1, minXp: 0 },
          { levelNumber: 2, minXp: 10, rewardCoins: 3, rewardXp: 1 },
        ],
      });
      const user = await seedUser({ withSystemFolders: true });
      await prisma.user.update({ where: { id: user.id }, data: { xp: 10 } });

      const results = await Promise.all(
        Array.from({ length: 4 }, () => gamification.recompute(user.id))
      );

      expect(results.every((r) => r.level?.levelNumber === 2)).toBe(true);
      expect(await prisma.rewardLedger.count({ where: { userId: user.id, source: 'LEVEL_UP:2' } })).toBe(1);
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.highestLevelNumber).toBe(2);
      expect(stored.xp).toBe(11);
      expect(stored.coins).toBe(3);
    });
  });
});
