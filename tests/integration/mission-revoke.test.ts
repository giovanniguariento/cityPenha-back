import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { SYSTEM_FOLDER_KEY_DEFAULT_SAVED } from '../../src/services/postFolder.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedMission, seedUser } from '../helpers/seed';
import { mockWordpressPostExists, restoreWordpressMocks, stubPost } from '../helpers/wordpressMock';

const POST_ID = 101;

describe('mission revoke on unlike/unsave (H2)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
    mockWordpressPostExists(stubPost(POST_ID));
  });

  afterEach(() => {
    restoreWordpressMocks();
  });

  it('revokes a reversible like mission when likes drop below target', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const mission = await seedMission({
      key: 'test_like_1_reversible',
      title: 'Like 1 post (reversible)',
      metricKey: 'total_likes',
      target: 1,
      coinReward: 15,
      xpReward: 25,
      isReversible: true,
    });

    const liked = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(liked.status).toBe(200);
    expect(liked.body.data.liked).toBe(true);

    const granted = liked.body.data.rewards.find(
      (r: { source: string; reason: string }) =>
        r.source === `MISSION:${mission.id}` && r.reason === 'granted'
    );
    expect(granted).toEqual(
      expect.objectContaining({
        source: `MISSION:${mission.id}`,
        reason: 'granted',
        coinsDelta: 15,
        xpDelta: 25,
      })
    );

    const completed = await prisma.userMission.findUniqueOrThrow({
      where: { userId_missionId: { userId: user.id, missionId: mission.id } },
    });
    expect(completed.completed).toBe(true);
    expect(completed.progress).toBe(1);
    expect(completed.completedAt).not.toBeNull();

    const afterGrant = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterGrant.xp).toBe(25);
    expect(afterGrant.coins).toBe(15);

    const unliked = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(unliked.status).toBe(200);
    expect(unliked.body.data.liked).toBe(false);

    const revoked = unliked.body.data.rewards.find(
      (r: { source: string; reason: string }) =>
        r.source === `MISSION:${mission.id}` && r.reason === 'revoked'
    );
    expect(revoked).toEqual(
      expect.objectContaining({
        source: `MISSION:${mission.id}`,
        reason: 'revoked',
        coinsDelta: -15,
        xpDelta: -25,
      })
    );

    const incomplete = await prisma.userMission.findUniqueOrThrow({
      where: { userId_missionId: { userId: user.id, missionId: mission.id } },
    });
    expect(incomplete.completed).toBe(false);
    expect(incomplete.progress).toBe(0);
    expect(incomplete.completedAt).toBeNull();

    const afterRevoke = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterRevoke.xp).toBe(0);
    expect(afterRevoke.coins).toBe(0);

    const ledger = await prisma.rewardLedger.findMany({
      where: { userId: user.id, source: `MISSION:${mission.id}` },
      orderBy: { createdAt: 'asc' },
    });
    expect(ledger).toHaveLength(2);
    expect(ledger[0].reason).toBe('granted');
    expect(ledger[1].reason).toBe('revoked');
  });

  it('revokes a reversible save mission when saves drop below target', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const mission = await seedMission({
      key: 'test_save_1_reversible',
      title: 'Save 1 post (reversible)',
      metricKey: 'total_saves',
      target: 1,
      coinReward: 8,
      xpReward: 12,
      isReversible: true,
    });
    const savedFolder = await prisma.postFolder.findFirstOrThrow({
      where: { userId: user.id, internalKey: SYSTEM_FOLDER_KEY_DEFAULT_SAVED },
    });

    const saved = await request(app)
      .post(`/user/me/folders/${savedFolder.id}/posts/${POST_ID}`)
      .set('Authorization', auth)
      .send({});
    expect(saved.status).toBe(200);
    expect(
      saved.body.data.rewards.some(
        (r: { source: string; reason: string }) =>
          r.source === `MISSION:${mission.id}` && r.reason === 'granted'
      )
    ).toBe(true);

    const unsaved = await request(app)
      .delete(`/user/me/folders/${savedFolder.id}/posts/${POST_ID}`)
      .set('Authorization', auth);
    expect(unsaved.status).toBe(200);
    expect(
      unsaved.body.data.rewards.some(
        (r: { source: string; reason: string }) =>
          r.source === `MISSION:${mission.id}` && r.reason === 'revoked'
      )
    ).toBe(true);

    const um = await prisma.userMission.findUniqueOrThrow({
      where: { userId_missionId: { userId: user.id, missionId: mission.id } },
    });
    expect(um.completed).toBe(false);
    expect(um.progress).toBe(0);
  });

  it('keeps a non-reversible mission completed after the metric drops', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const mission = await seedMission({
      key: 'test_like_1_permanent',
      title: 'Like 1 post (non-reversible)',
      metricKey: 'total_likes',
      target: 1,
      coinReward: 5,
      xpReward: 10,
      isReversible: false,
    });

    const liked = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(liked.status).toBe(200);
    expect(
      liked.body.data.rewards.some(
        (r: { source: string; reason: string }) =>
          r.source === `MISSION:${mission.id}` && r.reason === 'granted'
      )
    ).toBe(true);

    const unliked = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(unliked.status).toBe(200);
    expect(
      unliked.body.data.rewards.filter(
        (r: { source: string; reason: string }) =>
          r.source === `MISSION:${mission.id}` && r.reason === 'revoked'
      )
    ).toHaveLength(0);

    const um = await prisma.userMission.findUniqueOrThrow({
      where: { userId_missionId: { userId: user.id, missionId: mission.id } },
    });
    expect(um.completed).toBe(true);
    expect(um.completedAt).not.toBeNull();

    const afterUnlike = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterUnlike.xp).toBe(10);
    expect(afterUnlike.coins).toBe(5);

    const ledgerRevokes = await prisma.rewardLedger.count({
      where: { userId: user.id, source: `MISSION:${mission.id}`, reason: 'revoked' },
    });
    expect(ledgerRevokes).toBe(0);
  });
});

describe('mission lifecycle edges (M1)', () => {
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

  it('exposes startsAt and endsAt (ISO or null) on GET /mission, GET /user/me, and write snapshots', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const startsAt = new Date('2026-01-01T00:00:00.000Z');
    const endsAt = new Date('2026-12-31T23:59:59.000Z');
    const windowed = await prisma.mission.create({
      data: {
        key: 'windowed_like',
        title: 'Windowed Like',
        metricKey: 'total_likes',
        target: 1,
        coinReward: 5,
        xpReward: 10,
        isActive: true,
        startsAt,
        endsAt,
      },
    });
    const openEnded = await seedMission({
      key: 'open_ended_like',
      title: 'Open Ended Like',
      metricKey: 'total_likes',
      target: 2,
      coinReward: 1,
      xpReward: 2,
    });

    const catalog = await request(app).get('/mission').set('Authorization', auth);
    expect(catalog.status).toBe(200);
    expect(catalog.body.data).toContainEqual(
      expect.objectContaining({
        id: windowed.id,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
      })
    );
    expect(catalog.body.data).toContainEqual(
      expect.objectContaining({
        id: openEnded.id,
        startsAt: null,
        endsAt: null,
      })
    );

    const me = await request(app).get('/user/me').set('Authorization', auth);
    expect(me.status).toBe(200);
    expect(me.body.data.missions).toContainEqual(
      expect.objectContaining({
        id: windowed.id,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
      })
    );
    expect(me.body.data.missions).toContainEqual(
      expect.objectContaining({ id: openEnded.id, startsAt: null, endsAt: null })
    );

    const liked = await request(app).post(`/post/${POST_ID}/like`).set('Authorization', auth).send({});
    expect(liked.status).toBe(200);
    expect(liked.body.data.missions).toContainEqual(
      expect.objectContaining({
        id: windowed.id,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        progress: 1,
        completed: true,
      })
    );
    expect(liked.body.data.missions).toContainEqual(
      expect.objectContaining({ id: openEnded.id, startsAt: null, endsAt: null, progress: 1 })
    );
  });

  it('does not evaluate, complete, or grant a mission with startsAt in the future', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const futureMission = await prisma.mission.create({
      data: {
        key: 'future_like_mission',
        title: 'Future Like Mission',
        metricKey: 'total_likes',
        target: 1,
        coinReward: 20,
        xpReward: 30,
        isActive: true,
        startsAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    const liked = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(liked.status).toBe(200);
    expect(liked.body.data.liked).toBe(true);
    expect(
      (liked.body.data.missions as Array<{ id: string }>).some((m) => m.id === futureMission.id)
    ).toBe(false);
    expect(liked.body.data.rewards).toEqual([]);

    const catalog = await request(app).get('/mission').set('Authorization', auth);
    expect(catalog.status).toBe(200);
    expect((catalog.body.data as Array<{ id: string }>).some((m) => m.id === futureMission.id)).toBe(
      false
    );

    const um = await prisma.userMission.findUnique({
      where: { userId_missionId: { userId: user.id, missionId: futureMission.id } },
    });
    expect(um).toBeNull();

    const ledgerCount = await prisma.rewardLedger.count({
      where: { userId: user.id, source: `MISSION:${futureMission.id}` },
    });
    expect(ledgerCount).toBe(0);

    const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(refreshed.xp).toBe(0);
    expect(refreshed.coins).toBe(0);
  });

  it('does not evaluate, complete, or grant a mission with endsAt in the past', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const expiredMission = await prisma.mission.create({
      data: {
        key: 'expired_like_mission',
        title: 'Expired Like Mission',
        metricKey: 'total_likes',
        target: 1,
        coinReward: 20,
        xpReward: 30,
        isActive: true,
        endsAt: new Date(Date.now() - 60 * 60 * 1000),
      },
    });

    const liked = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(liked.status).toBe(200);
    expect(liked.body.data.liked).toBe(true);
    expect(
      (liked.body.data.missions as Array<{ id: string }>).some((m) => m.id === expiredMission.id)
    ).toBe(false);
    expect(liked.body.data.rewards).toEqual([]);

    const catalog = await request(app).get('/mission').set('Authorization', auth);
    expect(catalog.status).toBe(200);
    expect(
      (catalog.body.data as Array<{ id: string }>).some((m) => m.id === expiredMission.id)
    ).toBe(false);

    const um = await prisma.userMission.findUnique({
      where: { userId_missionId: { userId: user.id, missionId: expiredMission.id } },
    });
    expect(um).toBeNull();

    const ledgerCount = await prisma.rewardLedger.count({
      where: { userId: user.id, source: `MISSION:${expiredMission.id}` },
    });
    expect(ledgerCount).toBe(0);

    const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(refreshed.xp).toBe(0);
    expect(refreshed.coins).toBe(0);
  });

  it('ignores a mission with isActive: false', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const inactiveMission = await seedMission({
      key: 'inactive_like_mission',
      title: 'Inactive Like Mission',
      metricKey: 'total_likes',
      target: 1,
      coinReward: 20,
      xpReward: 30,
      isActive: false,
    });

    const liked = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(liked.status).toBe(200);
    expect(
      (liked.body.data.missions as Array<{ id: string }>).some((m) => m.id === inactiveMission.id)
    ).toBe(false);
    expect(liked.body.data.rewards).toEqual([]);

    const catalog = await request(app).get('/mission').set('Authorization', auth);
    expect(catalog.status).toBe(200);
    expect(
      (catalog.body.data as Array<{ id: string }>).some((m) => m.id === inactiveMission.id)
    ).toBe(false);

    const um = await prisma.userMission.findUnique({
      where: { userId_missionId: { userId: user.id, missionId: inactiveMission.id } },
    });
    expect(um).toBeNull();

    const ledgerCount = await prisma.rewardLedger.count({
      where: { userId: user.id, source: `MISSION:${inactiveMission.id}` },
    });
    expect(ledgerCount).toBe(0);

    const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(refreshed.xp).toBe(0);
    expect(refreshed.coins).toBe(0);
  });

  it('completes a mission with custom composite all criteria only when both metrics meet their thresholds', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const savedFolder = await prisma.postFolder.findFirstOrThrow({
      where: { userId: user.id, internalKey: SYSTEM_FOLDER_KEY_DEFAULT_SAVED },
    });

    const compositeMission = await prisma.mission.create({
      data: {
        key: 'composite_like_and_save',
        title: 'Like 1 and Save 1',
        metricKey: 'total_likes',
        target: 1,
        criteria: {
          all: [
            { metric: 'total_likes', op: '>=', value: 1 },
            { metric: 'total_saves', op: '>=', value: 1 },
          ],
        },
        coinReward: 12,
        xpReward: 18,
        isReversible: true,
      },
    });

    // Only metric 1 (total_likes = 1) met; metric 2 (total_saves = 0) still below threshold.
    const liked = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(liked.status).toBe(200);
    const viewAfterLike = (
      liked.body.data.missions as Array<{
        id: string;
        progress: number;
        completed: boolean;
        completedAt: string | null;
      }>
    ).find((m) => m.id === compositeMission.id);
    expect(viewAfterLike).toEqual(
      expect.objectContaining({
        id: compositeMission.id,
        progress: 1,
        completed: false,
        completedAt: null,
      })
    );
    expect(
      liked.body.data.rewards.some(
        (r: { source: string }) => r.source === `MISSION:${compositeMission.id}`
      )
    ).toBe(false);

    const umPartial = await prisma.userMission.findUniqueOrThrow({
      where: { userId_missionId: { userId: user.id, missionId: compositeMission.id } },
    });
    expect(umPartial.completed).toBe(false);
    expect(umPartial.progress).toBe(1);

    const afterPartial = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterPartial.xp).toBe(0);
    expect(afterPartial.coins).toBe(0);

    // Metric 2 (total_saves = 1) now also meets threshold -> composite mission completes.
    const saved = await request(app)
      .post(`/user/me/folders/${savedFolder.id}/posts/${POST_ID}`)
      .set('Authorization', auth)
      .send({});
    expect(saved.status).toBe(200);
    expect(saved.body.data.rewards).toContainEqual(
      expect.objectContaining({
        source: `MISSION:${compositeMission.id}`,
        reason: 'granted',
        coinsDelta: 12,
        xpDelta: 18,
      })
    );

    const umCompleted = await prisma.userMission.findUniqueOrThrow({
      where: { userId_missionId: { userId: user.id, missionId: compositeMission.id } },
    });
    expect(umCompleted.completed).toBe(true);
    expect(umCompleted.completedAt).not.toBeNull();

    const afterBoth = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(afterBoth.xp).toBe(18);
    expect(afterBoth.coins).toBe(12);
  });

  it('renders an inert view and never returns 500 when a mission has an unknown metricKey', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const unknownMission = await seedMission({
      key: 'legacy_unknown_metric',
      title: 'Unknown Metric Mission',
      metricKey: 'non_existent_metric_key',
      target: 3,
      coinReward: 10,
      xpReward: 20,
    });

    const liked = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(liked.status).toBe(200);

    const expectedInertView = expect.objectContaining({
      id: unknownMission.id,
      key: 'legacy_unknown_metric',
      metricKey: 'non_existent_metric_key',
      target: 3,
      progress: 0,
      completed: false,
      completedAt: null,
    });
    expect(liked.body.data.missions).toContainEqual(expectedInertView);
    expect(liked.body.data.rewards).toEqual([]);

    const catalog = await request(app).get('/mission').set('Authorization', auth);
    expect(catalog.status).toBe(200);
    expect(catalog.body.data).toContainEqual(expectedInertView);

    const me = await request(app).get('/user/me').set('Authorization', auth);
    expect(me.status).toBe(200);
    expect(me.body.data.missions).toContainEqual(expectedInertView);

    const um = await prisma.userMission.findUnique({
      where: { userId_missionId: { userId: user.id, missionId: unknownMission.id } },
    });
    expect(um).toBeNull();

    const ledgerCount = await prisma.rewardLedger.count({
      where: { userId: user.id, source: `MISSION:${unknownMission.id}` },
    });
    expect(ledgerCount).toBe(0);
  });

  it('re-grants a reversible mission across like -> unlike -> like with 3 ledger rows and net single reward', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);
    const mission = await seedMission({
      key: 'test_like_1_regrant_cycle',
      title: 'Like 1 post (reversible cycle)',
      metricKey: 'total_likes',
      target: 1,
      coinReward: 15,
      xpReward: 25,
      isReversible: true,
    });

    const firstLike = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(firstLike.status).toBe(200);
    expect(firstLike.body.data.liked).toBe(true);
    expect(firstLike.body.data.rewards).toContainEqual(
      expect.objectContaining({
        source: `MISSION:${mission.id}`,
        reason: 'granted',
        coinsDelta: 15,
        xpDelta: 25,
      })
    );

    await new Promise((r) => setTimeout(r, 5));

    const unlike = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(unlike.status).toBe(200);
    expect(unlike.body.data.liked).toBe(false);
    expect(unlike.body.data.rewards).toContainEqual(
      expect.objectContaining({
        source: `MISSION:${mission.id}`,
        reason: 'revoked',
        coinsDelta: -15,
        xpDelta: -25,
      })
    );

    await new Promise((r) => setTimeout(r, 5));

    const secondLike = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(secondLike.status).toBe(200);
    expect(secondLike.body.data.liked).toBe(true);
    expect(secondLike.body.data.rewards).toContainEqual(
      expect.objectContaining({
        source: `MISSION:${mission.id}`,
        reason: 'granted',
        coinsDelta: 15,
        xpDelta: 25,
      })
    );

    const um = await prisma.userMission.findUniqueOrThrow({
      where: { userId_missionId: { userId: user.id, missionId: mission.id } },
    });
    expect(um.completed).toBe(true);
    expect(um.progress).toBe(1);
    expect(um.completedAt).not.toBeNull();

    const finalUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(finalUser.xp).toBe(25);
    expect(finalUser.coins).toBe(15);

    const ledger = await prisma.rewardLedger.findMany({
      where: { userId: user.id, source: `MISSION:${mission.id}` },
      orderBy: { createdAt: 'asc' },
    });
    expect(ledger).toHaveLength(3);
    expect(ledger.map((r) => r.reason)).toEqual(['granted', 'revoked', 'granted']);
    expect(ledger.map((r) => r.xpDelta)).toEqual([25, -25, 25]);
    expect(ledger.map((r) => r.coinsDelta)).toEqual([15, -15, 15]);
    expect(ledger.reduce((acc, r) => acc + r.xpDelta, 0)).toBe(25);
    expect(ledger.reduce((acc, r) => acc + r.coinsDelta, 0)).toBe(15);
  });
});
