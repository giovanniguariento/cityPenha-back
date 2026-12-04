import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedAdminUser, seedMission, seedUser } from '../helpers/seed';
import { restoreWordpressMocks } from '../helpers/wordpressMock';

/**
 * P0-04 — GET /user/me is a pure read: it must never grant/revoke missions, badges or
 * LEVEL_UP rewards, nor touch user xp/coins/highestLevelNumber. Pending state is only
 * applied by real writes or the explicit POST /admin/recompute/:userId.
 */
describe('GET /user/me is side-effect free (P0-04)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterEach(() => {
    restoreWordpressMocks();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  async function dbFootprint(userId: string) {
    const [user, ledger, userMissions, userBadges] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: userId } }),
      prisma.rewardLedger.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
      prisma.userMission.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
      prisma.userBadge.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    ]);
    return { user, ledger, userMissions, userBadges };
  }

  /**
   * Out-of-band state that a recompute WOULD change:
   * - `read_two` (permanent) is eligible (2 reads) but not completed yet → would grant.
   * - `like_one_rev` (reversible) is completed but likes dropped to 0 → would revoke.
   * - badge `reader_1` is eligible but not earned → would grant.
   * - xp was raised to 80 (≥ Level 2 minXp) without LEVEL_UP:2 being paid → would pay.
   */
  async function seedPendingState() {
    await prisma.level.createMany({
      data: [
        { levelNumber: 1, minXp: 0, title: 'Iniciante' },
        { levelNumber: 2, minXp: 50, title: 'Explorador', rewardCoins: 5, rewardXp: 7 },
        { levelNumber: 3, minXp: 1000, title: 'Guardião' },
      ],
    });
    const readTwo = await seedMission({
      key: 'read_two',
      metricKey: 'total_reads',
      target: 2,
      coinReward: 10,
      xpReward: 20,
    });
    const likeOneRev = await seedMission({
      key: 'like_one_rev',
      metricKey: 'total_likes',
      target: 1,
      coinReward: 30,
      xpReward: 40,
      isReversible: true,
    });
    const badge = await prisma.badge.create({
      data: { key: 'reader_1', title: 'Leitor', metricKey: 'total_reads', threshold: 1 },
    });

    const user = await seedUser({ withSystemFolders: true });
    await prisma.readPost.createMany({
      data: [
        { userId: user.id, wordpressPostId: 501 },
        { userId: user.id, wordpressPostId: 502 },
      ],
    });
    await prisma.userMission.create({
      data: {
        userId: user.id,
        missionId: likeOneRev.id,
        progress: 1,
        completed: true,
        completedAt: new Date('2026-11-01T12:00:00.000Z'),
      },
    });
    await prisma.user.update({ where: { id: user.id }, data: { xp: 80, coins: 30 } });

    return { user, readTwo, likeOneRev, badge };
  }

  it('returns the full snapshot shape with persisted state and live progress, writing nothing', async () => {
    const { user, readTwo, likeOneRev, badge } = await seedPendingState();
    const auth = bearerFor(user.firebaseUid, user.email);
    const before = await dbFootprint(user.id);

    const res = await request(app).get('/user/me').set('Authorization', auth);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['vary']).toMatch(/Authorization/i);
    expect(Object.keys(res.body.data).sort()).toEqual(
      [
        'badges',
        'completedMissionsCount',
        'daysWithReads',
        'level',
        'levelProgress',
        'missions',
        'readsToday',
        'user',
      ].sort()
    );
    expect(typeof res.body.data.readsToday).toBe('number');
    expect(res.body.data.user).toEqual(
      expect.objectContaining({ id: user.id, email: user.email, xp: 80, coins: 30 })
    );
    expect(res.body.data.user).not.toHaveProperty('wordpressPasswordEnc');
    expect(res.body.data.completedMissionsCount).toBe(1);
    expect(res.body.data.daysWithReads).toHaveLength(1);

    const missions = res.body.data.missions as Array<Record<string, unknown>>;
    expect(missions.find((m) => m.id === readTwo.id)).toEqual(
      expect.objectContaining({ key: 'read_two', progress: 2, completed: false, completedAt: null })
    );
    expect(missions.find((m) => m.id === likeOneRev.id)).toEqual(
      expect.objectContaining({
        key: 'like_one_rev',
        progress: 0,
        completed: true,
        completedAt: '2026-11-01T12:00:00.000Z',
        isReversible: true,
      })
    );
    expect(res.body.data.badges).toEqual([
      expect.objectContaining({ id: badge.id, key: 'reader_1', earned: false, earnedAt: null, progress: 2 }),
    ]);
    // Read-only level view: eligible Level 2, nothing paid.
    expect(res.body.data.level).toEqual(expect.objectContaining({ levelNumber: 2, title: 'Explorador' }));
    // Band XP: floor=50, span=950 → (80-50)/950 ≈ 3.16%; missions required 0 → 100% → 51.58
    expect(res.body.data.levelProgress).toEqual({
      percentage: 51.58,
      currentLevel: 2,
      nextLevel: 3,
      xp: { current: 80, requiredForNext: 1000, bandMinXp: 50 },
      missions: { current: 1, requiredForNext: 0 },
    });

    expect(await dbFootprint(user.id)).toEqual(before);
  });

  it('repeated and concurrent GET /user/me calls still produce zero writes', async () => {
    const { user } = await seedPendingState();
    const auth = bearerFor(user.firebaseUid, user.email);
    const before = await dbFootprint(user.id);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => request(app).get('/user/me').set('Authorization', auth))
    );
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    const bodies = responses.map((r) => JSON.stringify(r.body.data));
    expect(new Set(bodies).size).toBe(1);

    expect(await dbFootprint(user.id)).toEqual(before);
    expect(before.ledger).toHaveLength(0);
    expect(before.userBadges).toHaveLength(0);
    expect(before.user.highestLevelNumber).toBe(0);
  });

  it('POST /admin/recompute/:userId remains the explicit path that applies the pending state', async () => {
    const { user, readTwo, likeOneRev, badge } = await seedPendingState();
    const admin = await seedAdminUser();
    const auth = bearerFor(user.firebaseUid, user.email);

    await request(app).get('/user/me').set('Authorization', auth).expect(200);

    const recompute = await request(app)
      .post(`/admin/recompute/${user.id}`)
      .set('Authorization', bearerFor(admin.firebaseUid, admin.email));
    expect(recompute.status).toBe(200);
    expect(recompute.body.data.rewards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: `MISSION:${readTwo.id}`, reason: 'granted', xpDelta: 20 }),
        expect.objectContaining({ source: `MISSION:${likeOneRev.id}`, reason: 'revoked', xpDelta: -40 }),
        expect.objectContaining({ source: 'LEVEL_UP:2', reason: 'granted', xpDelta: 7 }),
      ])
    );

    const after = await dbFootprint(user.id);
    expect(after.user.xp).toBe(80 + 20 - 40 + 7);
    expect(after.user.coins).toBe(30 + 10 - 30 + 5);
    expect(after.user.highestLevelNumber).toBe(2);
    expect(after.userBadges.map((b) => b.badgeId)).toEqual([badge.id]);

    // And /user/me now reads that state back without changing it again.
    const me = await request(app).get('/user/me').set('Authorization', auth);
    expect(me.body.data.user.xp).toBe(after.user.xp);
    expect(me.body.data.badges[0]).toEqual(expect.objectContaining({ earned: true }));
    expect(await dbFootprint(user.id)).toEqual(after);
  });

  it('401 for anonymous and invalid Bearer tokens', async () => {
    expect((await request(app).get('/user/me')).status).toBe(401);
    expect((await request(app).get('/user/me').set('Authorization', 'Bearer invalid')).status).toBe(401);
  });
});
