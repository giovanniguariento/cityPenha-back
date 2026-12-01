import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { brazilTodayYyyyMmDd } from '../../src/lib/brTime';
import { gamification } from '../../src/services';
import { SYSTEM_FOLDER_KEY_LIKES } from '../../src/services/postFolder.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import {
  bearerFor,
  seedMission,
  seedPublishedExperience,
  seedQrCode,
  seedUser,
  TEST_UIDS,
} from '../helpers/seed';
import { mockWordpressPostExists, restoreWordpressMocks, stubPost } from '../helpers/wordpressMock';

const POST_ID = 101;

describe('gamification concurrency & race safety (M3 / R5)', () => {
  const app = getTestApp();
  let server: http.Server;

  beforeAll(async () => {
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  });

  beforeEach(async () => {
    await resetAppTables();
    mockWordpressPostExists(stubPost(POST_ID));
  });

  afterEach(() => {
    restoreWordpressMocks();
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    await disconnectPrisma();
  });

  it(
    'concurrent gamification.notify calls crossing the same mission threshold grant MISSION:<id> exactly once',
    async () => {
      const user = await seedUser({ withSystemFolders: true });
      const likesFolder = await prisma.postFolder.findFirstOrThrow({
        where: { userId: user.id, internalKey: SYSTEM_FOLDER_KEY_LIKES },
      });
      const mission = await seedMission({
        key: 'concurrent_like_mission',
        title: 'Concurrent Like Mission',
        metricKey: 'total_likes',
        target: 1,
        coinReward: 15,
        xpReward: 25,
      });

      // Seed the underlying metric state before firing two concurrent evaluations.
      await prisma.favorite.create({
        data: {
          folderId: likesFolder.id,
          wordpressPostId: POST_ID,
        },
      });

      const [resA, resB] = await Promise.all([
        gamification.notify('like.added', { userId: user.id, wordpressPostId: POST_ID }),
        gamification.notify('like.added', { userId: user.id, wordpressPostId: POST_ID }),
      ]);

      const combinedRewards = [...resA.rewards, ...resB.rewards].filter(
        (r) => r.source === `MISSION:${mission.id}` && r.reason === 'granted'
      );
      expect(combinedRewards).toHaveLength(1);

      const ledgerRows = await prisma.rewardLedger.findMany({
        where: { userId: user.id, source: `MISSION:${mission.id}` },
      });
      expect(ledgerRows).toHaveLength(1);

      const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(refreshed.xp).toBe(25);
      expect(refreshed.coins).toBe(15);
    }
  );

  it(
    'concurrent gamification.notify calls crossing the same level threshold grant LEVEL_UP:<n> exactly once',
    async () => {
      await prisma.level.createMany({
        data: [
          { levelNumber: 1, minXp: 0, minCompletedMissions: 0, title: 'N1', rewardCoins: 0, rewardXp: 0 },
          { levelNumber: 2, minXp: 50, minCompletedMissions: 0, title: 'N2', rewardCoins: 10, rewardXp: 20 },
        ],
      });

      const user = await seedUser({ withSystemFolders: true });
      await prisma.user.update({ where: { id: user.id }, data: { xp: 50 } });

      const [resA, resB] = await Promise.all([
        gamification.notify('manual_recompute', { userId: user.id }),
        gamification.notify('manual_recompute', { userId: user.id }),
      ]);

      const combinedLevelGrants = [...resA.rewards, ...resB.rewards].filter(
        (r) => r.source === 'LEVEL_UP:2' && r.reason === 'granted'
      );
      expect(combinedLevelGrants).toHaveLength(1);

      const ledgerRows = await prisma.rewardLedger.findMany({
        where: { userId: user.id, source: 'LEVEL_UP:2' },
      });
      expect(ledgerRows).toHaveLength(1);

      const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(refreshed.xp).toBe(70); // 50 + 20 once
      expect(refreshed.coins).toBe(10); // 0 + 10 once
    }
  );

  it(
    'concurrent POST /user/read/:postId requests grant READ_XP:<postId> exactly once with no 500',
    async () => {
      const user = await seedUser({ withSystemFolders: true });
      const auth = bearerFor(user.firebaseUid, user.email);

      const [resA, resB] = await Promise.all([
        request(server).post(`/user/read/${POST_ID}`).set('Authorization', auth).send({}),
        request(server).post(`/user/read/${POST_ID}`).set('Authorization', auth).send({}),
      ]);

      expect([resA.status, resB.status]).toEqual([200, 200]);

      const alreadyReadFlags = [resA.body.data.alreadyRead, resB.body.data.alreadyRead].sort();
      expect(alreadyReadFlags).toEqual([false, true]);

      const combinedReadRewards = [
        ...(resA.body.data.rewards ?? []),
        ...(resB.body.data.rewards ?? []),
      ].filter((r: { source: string; reason: string }) => r.source === `READ_XP:${POST_ID}` && r.reason === 'granted');
      expect(combinedReadRewards).toHaveLength(1);

      const ledgerRows = await prisma.rewardLedger.findMany({
        where: { userId: user.id, source: `READ_XP:${POST_ID}` },
      });
      expect(ledgerRows).toHaveLength(1);

      const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(refreshed.xp).toBe(10);
    }
  );

  it(
    'concurrent POST /qr-codes/scan requests grant QR_SCAN:<qr>:<day> exactly once with no 500',
    async () => {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user, withSystemFolders: true });
      const creator = await seedUser({ firebaseUid: TEST_UIDS.user2, withSystemFolders: false });
      const experience = await seedPublishedExperience(creator.id, { slug: 'concurrent-qr-event' });
      const qr = await seedQrCode({
        experienceId: experience.id,
        xpReward: 50,
        coinReward: 5,
        code: 'concurrentqr0001',
      });
      const auth = bearerFor(user.firebaseUid, user.email);
      const today = brazilTodayYyyyMmDd();

      const [resA, resB] = await Promise.all([
        request(server).post('/qr-codes/scan').set('Authorization', auth).send({ code: qr.code }),
        request(server).post('/qr-codes/scan').set('Authorization', auth).send({ code: qr.code }),
      ]);

      expect([resA.status, resB.status]).toEqual([200, 200]);

      const statuses = [resA.body.data.status, resB.body.data.status].sort();
      expect(statuses).toEqual(['already_scanned_today', 'granted']);

      const combinedQrRewards = [
        ...(resA.body.data.rewards ?? []),
        ...(resB.body.data.rewards ?? []),
      ].filter(
        (r: { source: string; reason: string }) =>
          r.source === `QR_SCAN:${qr.id}:${today}` && r.reason === 'granted'
      );
      expect(combinedQrRewards).toHaveLength(1);

      const ledgerRows = await prisma.rewardLedger.findMany({
        where: { userId: user.id, source: `QR_SCAN:${qr.id}:${today}` },
      });
      expect(ledgerRows).toHaveLength(1);

      const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(refreshed.xp).toBe(50);
      expect(refreshed.coins).toBe(5);
    }
  );
});
