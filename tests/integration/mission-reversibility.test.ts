import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Mission } from '../../src/generated/prisma/client';
import { prisma } from '../../src/lib/prisma';
import { gamification } from '../../src/services';
import { SYSTEM_FOLDER_KEY_DEFAULT_SAVED } from '../../src/services/postFolder.service';
import {
  DEFAULT_MISSIONS,
  seedDefaultMissions,
} from '../../src/services/gamification/defaults/defaultMissions';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedUser } from '../helpers/seed';
import { mockWordpressPostExists, restoreWordpressMocks, stubPost } from '../helpers/wordpressMock';

const POST_ID = 101;

type RewardRow = { source: string; reason: string; coinsDelta: number; xpDelta: number };

describe('default mission reversibility (P0-02)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
    mockWordpressPostExists(stubPost(POST_ID));
  });

  afterEach(() => {
    restoreWordpressMocks();
    vi.useRealTimers();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  describe('seedDefaultMissions', () => {
    it('creates the default catalog with read_7_days/save_10_posts permanent and like_10_posts reversible', async () => {
      const created = await seedDefaultMissions(prisma);
      expect(created.sort()).toEqual(['like_10_posts', 'read_10_posts', 'read_7_days', 'save_10_posts']);

      const rows = await prisma.mission.findMany({
        select: { key: true, isReversible: true, metricKey: true, target: true, isActive: true },
        orderBy: { key: 'asc' },
      });
      expect(rows).toEqual([
        { key: 'like_10_posts', isReversible: true, metricKey: 'total_likes', target: 10, isActive: true },
        { key: 'read_10_posts', isReversible: false, metricKey: 'total_reads', target: 10, isActive: true },
        { key: 'read_7_days', isReversible: false, metricKey: 'consecutive_reading_days', target: 7, isActive: true },
        { key: 'save_10_posts', isReversible: false, metricKey: 'total_saves', target: 10, isActive: true },
      ]);
    });

    it('is idempotent and never overrides an admin-edited existing mission', async () => {
      await prisma.mission.create({
        data: {
          key: 'like_10_posts',
          title: 'Admin custom',
          metricKey: 'total_likes',
          target: 3,
          isReversible: false,
        },
      });

      expect((await seedDefaultMissions(prisma)).sort()).toEqual([
        'read_10_posts',
        'read_7_days',
        'save_10_posts',
      ]);
      expect(await seedDefaultMissions(prisma)).toEqual([]);

      expect(await prisma.mission.count()).toBe(DEFAULT_MISSIONS.length);
      const like = await prisma.mission.findUniqueOrThrow({ where: { key: 'like_10_posts' } });
      expect(like).toEqual(
        expect.objectContaining({ title: 'Admin custom', target: 3, isReversible: false })
      );
    });
  });

  describe('behavior with the default flags (targets lowered to keep the test fast)', () => {
    async function seedDefaultsWithTargets(targets: Record<string, number>) {
      await seedDefaultMissions(prisma);
      for (const [key, target] of Object.entries(targets)) {
        await prisma.mission.update({ where: { key }, data: { target, xpReward: 20 } });
      }
      const rows = await prisma.mission.findMany();
      return Object.fromEntries(rows.map((m) => [m.key, m])) as Record<string, Mission>;
    }

    it('breaking a streak does not claw back read_7_days coins/XP', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const missions = await seedDefaultsWithTargets({ read_7_days: 2 });
      const streak = missions.read_7_days;
      const user = await seedUser({ withSystemFolders: true });
      await prisma.readPost.createMany({
        data: [
          { userId: user.id, wordpressPostId: 1, createdAt: new Date('2026-11-27T15:00:00.000Z') },
          { userId: user.id, wordpressPostId: 2, createdAt: new Date('2026-11-28T15:00:00.000Z') },
        ],
      });

      vi.setSystemTime(new Date('2026-11-28T18:00:00.000Z'));
      const granted = await gamification.notify('manual_recompute', { userId: user.id });
      expect(granted.rewards).toContainEqual({
        source: `MISSION:${streak.id}`,
        reason: 'granted',
        coinsDelta: 30,
        xpDelta: 20,
      });

      // Three BR days later the streak is broken (grace exhausted) → metric 0.
      vi.setSystemTime(new Date('2026-12-01T18:00:00.000Z'));
      const after = await gamification.notify('manual_recompute', { userId: user.id });

      expect(after.rewards.filter((r) => r.reason === 'revoked')).toEqual([]);
      expect(after.missions.find((m) => m.id === streak.id)).toEqual(
        expect.objectContaining({ progress: 0, completed: true, isReversible: false })
      );
      const um = await prisma.userMission.findUniqueOrThrow({
        where: { userId_missionId: { userId: user.id, missionId: streak.id } },
      });
      expect(um.completed).toBe(true);
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.coins).toBe(30);
      expect(stored.xp).toBe(20);
      expect(
        await prisma.rewardLedger.count({ where: { userId: user.id, source: `MISSION:${streak.id}`, reason: 'revoked' } })
      ).toBe(0);
    });

    it('unsaving below target keeps save_10_posts completed and its rewards', async () => {
      const missions = await seedDefaultsWithTargets({ save_10_posts: 1 });
      const save = missions.save_10_posts;
      const user = await seedUser({ withSystemFolders: true });
      const auth = bearerFor(user.firebaseUid, user.email);
      const savedFolder = await prisma.postFolder.findFirstOrThrow({
        where: { userId: user.id, internalKey: SYSTEM_FOLDER_KEY_DEFAULT_SAVED },
      });

      const saved = await request(app)
        .post(`/user/me/folders/${savedFolder.id}/posts/${POST_ID}`)
        .set('Authorization', auth)
        .send({});
      expect(saved.status).toBe(200);
      expect(saved.body.data.rewards).toContainEqual({
        source: `MISSION:${save.id}`,
        reason: 'granted',
        coinsDelta: 50,
        xpDelta: 20,
      });

      const unsaved = await request(app)
        .delete(`/user/me/folders/${savedFolder.id}/posts/${POST_ID}`)
        .set('Authorization', auth);
      expect(unsaved.status).toBe(200);
      expect((unsaved.body.data.rewards as RewardRow[]).filter((r) => r.reason === 'revoked')).toEqual([]);

      const um = await prisma.userMission.findUniqueOrThrow({
        where: { userId_missionId: { userId: user.id, missionId: save.id } },
      });
      expect(um).toEqual(expect.objectContaining({ completed: true, progress: 0 }));
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.coins).toBe(50);
      expect(stored.xp).toBe(20);
    });

    it('unliking below target still revokes like_10_posts (anti-abuse) with an exact negative reward', async () => {
      const missions = await seedDefaultsWithTargets({ like_10_posts: 1 });
      const like = missions.like_10_posts;
      const user = await seedUser({ withSystemFolders: true });
      const auth = bearerFor(user.firebaseUid, user.email);

      const liked = await request(app).post(`/post/${POST_ID}/like`).set('Authorization', auth).send({});
      expect(liked.status).toBe(200);
      expect(liked.body.data.rewards).toContainEqual({
        source: `MISSION:${like.id}`,
        reason: 'granted',
        coinsDelta: 50,
        xpDelta: 20,
      });

      const unliked = await request(app).post(`/post/${POST_ID}/like`).set('Authorization', auth).send({});
      expect(unliked.status).toBe(200);
      expect(unliked.body.data.liked).toBe(false);
      expect(unliked.body.data.rewards).toEqual([
        { source: `MISSION:${like.id}`, reason: 'revoked', coinsDelta: -50, xpDelta: -20 },
      ]);

      const um = await prisma.userMission.findUniqueOrThrow({
        where: { userId_missionId: { userId: user.id, missionId: like.id } },
      });
      expect(um).toEqual(expect.objectContaining({ completed: false, completedAt: null }));
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.coins).toBe(0);
      expect(stored.xp).toBe(0);
    });
  });
});
