import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedAdminUser, seedMission, seedUser, TEST_UIDS } from '../helpers/seed';

/**
 * M4 — Admin gamification CRUD (Stage B4).
 *
 * Covers `/admin/missions|badges|levels`, `POST /admin/missions/:id/preview`,
 * `POST /admin/recompute/:userId` and `GET /admin/users/:userId/ledger` against a real DB.
 */

const PRISMA_LEAK = /prisma|invocation|unique constraint|P2002|P2025/i;

function expectNoPrismaLeak(body: unknown) {
  expect(JSON.stringify(body)).not.toMatch(PRISMA_LEAK);
}

type ZodIssue = { path: Array<string | number>; message: string };

function issuesOf(body: { details?: { issues?: ZodIssue[] } }): ZodIssue[] {
  return body.details?.issues ?? [];
}

const MISSING_ID = '00000000-0000-4000-8000-000000000000';

function missionBody(overrides: Record<string, unknown> = {}) {
  return {
    key: 'read_three_posts',
    title: 'Leia 3 posts',
    metricKey: 'total_reads',
    target: 3,
    ...overrides,
  };
}

function badgeBody(overrides: Record<string, unknown> = {}) {
  return {
    key: 'reader_badge',
    title: 'Leitor',
    metricKey: 'total_reads',
    threshold: 5,
    ...overrides,
  };
}

function levelBody(overrides: Record<string, unknown> = {}) {
  return {
    levelNumber: 2,
    ...overrides,
  };
}

describe('admin gamification CRUD, preview, recompute & ledger (M4)', () => {
  const app = getTestApp();
  let auth: string;

  beforeEach(async () => {
    await resetAppTables();
    const admin = await seedAdminUser();
    auth = bearerFor(admin.firebaseUid, admin.email);
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  // ─── Missions ──────────────────────────────────────────────────────────────

  describe('missions', () => {
    it('creates a mission (201), applies defaults and persists it', async () => {
      const res = await request(app).post('/admin/missions').set('Authorization', auth).send(missionBody());

      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        key: 'read_three_posts',
        title: 'Leia 3 posts',
        description: null,
        iconUrl: null,
        category: null,
        isActive: true,
        startsAt: null,
        endsAt: null,
        metricKey: 'total_reads',
        metricParams: null,
        target: 3,
        criteria: null,
        coinReward: 0,
        xpReward: 0,
        isReversible: false,
      });
      expect(typeof res.body.data.id).toBe('string');

      const row = await prisma.mission.findUniqueOrThrow({ where: { id: res.body.data.id } });
      expect(row.key).toBe('read_three_posts');
      expect(row.target).toBe(3);
      expect(row.isActive).toBe(true);
      expect(row.coinReward).toBe(0);
      expect(await prisma.mission.count()).toBe(1);
    });

    it('creates a mission with every optional field, including a criteria tree and time window', async () => {
      const criteria = {
        all: [
          { metric: 'total_reads', op: '>=', value: 2 },
          { any: [{ metric: 'total_likes', op: '>=', value: 1 }, { metric: 'xp', op: '>', value: 50 }] },
        ],
      };
      const res = await request(app)
        .post('/admin/missions')
        .set('Authorization', auth)
        .send(
          missionBody({
            key: 'full_mission',
            description: 'Descrição completa',
            iconUrl: 'https://cdn.example.com/icon.png',
            category: 'weekly',
            isActive: false,
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T23:59:59.000Z',
            metricParams: { categoryId: 3 },
            criteria,
            coinReward: 30,
            xpReward: 10,
            isReversible: true,
          })
        );

      expect(res.status).toBe(201);
      const row = await prisma.mission.findUniqueOrThrow({ where: { id: res.body.data.id } });
      expect(row).toMatchObject({
        description: 'Descrição completa',
        iconUrl: 'https://cdn.example.com/icon.png',
        category: 'weekly',
        isActive: false,
        metricParams: { categoryId: 3 },
        criteria,
        coinReward: 30,
        xpReward: 10,
        isReversible: true,
      });
      expect(row.startsAt?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
      expect(row.endsAt?.toISOString()).toBe('2026-12-31T23:59:59.000Z');
    });

    it('lists missions ordered by key and fetches one by id', async () => {
      await seedMission({ key: 'b_mission', metricKey: 'total_reads', target: 1 });
      const a = await seedMission({ key: 'a_mission', metricKey: 'total_likes', target: 2, isActive: false });

      const list = await request(app).get('/admin/missions').set('Authorization', auth);
      expect(list.status).toBe(200);
      expect(list.body.data.map((m: { key: string }) => m.key)).toEqual(['a_mission', 'b_mission']);
      // Admin list includes inactive missions.
      expect(list.body.data[0].isActive).toBe(false);

      const one = await request(app).get(`/admin/missions/${a.id}`).set('Authorization', auth);
      expect(one.status).toBe(200);
      expect(one.body.data).toMatchObject({ id: a.id, key: 'a_mission', target: 2 });

      const missing = await request(app).get(`/admin/missions/${MISSING_ID}`).set('Authorization', auth);
      expect(missing.status).toBe(404);
      expect(missing.body.error).toBe('NOT_FOUND');
    });

    it('updates a mission partially (200) and persists only the sent fields', async () => {
      const mission = await seedMission({
        key: 'to_update',
        title: 'Antes',
        metricKey: 'total_reads',
        target: 2,
        coinReward: 5,
        xpReward: 6,
        isReversible: false,
      });

      const res = await request(app)
        .patch(`/admin/missions/${mission.id}`)
        .set('Authorization', auth)
        .send({
          title: 'Depois',
          target: 9,
          xpReward: 99,
          isReversible: true,
          isActive: false,
          startsAt: '2026-12-05T10:00:00.000Z',
        });

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        id: mission.id,
        key: 'to_update',
        title: 'Depois',
        target: 9,
        xpReward: 99,
        coinReward: 5,
        isReversible: true,
        isActive: false,
      });

      const row = await prisma.mission.findUniqueOrThrow({ where: { id: mission.id } });
      expect(row.key).toBe('to_update');
      expect(row.metricKey).toBe('total_reads');
      expect(row.title).toBe('Depois');
      expect(row.target).toBe(9);
      expect(row.coinReward).toBe(5);
      expect(row.xpReward).toBe(99);
      expect(row.isReversible).toBe(true);
      expect(row.isActive).toBe(false);
      expect(row.startsAt?.toISOString()).toBe('2026-12-05T10:00:00.000Z');

      // `null` explicitly clears a nullable field.
      const cleared = await request(app)
        .patch(`/admin/missions/${mission.id}`)
        .set('Authorization', auth)
        .send({ startsAt: null });
      expect(cleared.status).toBe(200);
      expect((await prisma.mission.findUniqueOrThrow({ where: { id: mission.id } })).startsAt).toBeNull();
    });

    it('rejects invalid updates (400) without touching the row', async () => {
      const mission = await seedMission({ key: 'stable', metricKey: 'total_reads', target: 4 });

      const zero = await request(app)
        .patch(`/admin/missions/${mission.id}`)
        .set('Authorization', auth)
        .send({ target: 0 });
      expect(zero.status).toBe(400);
      expect(zero.body.error).toBe('VALIDATION_ERROR');

      const unknownMetric = await request(app)
        .patch(`/admin/missions/${mission.id}`)
        .set('Authorization', auth)
        .send({ metricKey: 'ghost_metric' });
      expect(unknownMetric.status).toBe(400);
      expect(unknownMetric.body.error).toBe('BAD_REQUEST');
      expect(unknownMetric.body.message).toBe('Unknown metricKey "ghost_metric"');

      const unknownNested = await request(app)
        .patch(`/admin/missions/${mission.id}`)
        .set('Authorization', auth)
        .send({ criteria: { all: [{ metric: 'ghost_metric', op: '>=', value: 1 }] } });
      expect(unknownNested.status).toBe(400);
      expect(unknownNested.body.message).toBe('Unknown metricKey "ghost_metric" in criteria');

      const row = await prisma.mission.findUniqueOrThrow({ where: { id: mission.id } });
      expect(row.target).toBe(4);
      expect(row.metricKey).toBe('total_reads');
      expect(row.criteria).toBeNull();
    });

    it('deletes a mission (200 {id}), cascades user_missions, and a second delete is 404', async () => {
      const user = await seedUser();
      const mission = await seedMission({ key: 'to_delete', metricKey: 'total_reads', target: 1 });
      await prisma.userMission.create({
        data: { userId: user.id, missionId: mission.id, progress: 1, completed: true, completedAt: new Date() },
      });

      const res = await request(app).delete(`/admin/missions/${mission.id}`).set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ id: mission.id });
      expect(await prisma.mission.findUnique({ where: { id: mission.id } })).toBeNull();
      expect(await prisma.userMission.count({ where: { missionId: mission.id } })).toBe(0);

      const again = await request(app).delete(`/admin/missions/${mission.id}`).set('Authorization', auth);
      expect(again.status).toBe(404);
      expect(again.body.error).toBe('NOT_FOUND');
    });
  });

  // ─── Badges ────────────────────────────────────────────────────────────────

  describe('badges', () => {
    it('creates a badge with (metricKey + threshold), including threshold 0, and persists it', async () => {
      const res = await request(app).post('/admin/badges').set('Authorization', auth).send(badgeBody());

      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        key: 'reader_badge',
        title: 'Leitor',
        description: null,
        iconUrl: null,
        metricKey: 'total_reads',
        metricParams: null,
        threshold: 5,
        criteria: null,
        isActive: true,
      });
      const row = await prisma.badge.findUniqueOrThrow({ where: { id: res.body.data.id } });
      expect(row.threshold).toBe(5);

      const zero = await request(app)
        .post('/admin/badges')
        .set('Authorization', auth)
        .send(badgeBody({ key: 'zero_threshold', threshold: 0 }));
      expect(zero.status).toBe(201);
      expect(zero.body.data.threshold).toBe(0);
    });

    it('creates a criteria-only badge (no metricKey/threshold)', async () => {
      const criteria = { any: [{ metric: 'total_reads', op: '>=', value: 10 }] };
      const res = await request(app)
        .post('/admin/badges')
        .set('Authorization', auth)
        .send({ key: 'criteria_only', title: 'Só critério', criteria });

      expect(res.status).toBe(201);
      const row = await prisma.badge.findUniqueOrThrow({ where: { id: res.body.data.id } });
      expect(row.metricKey).toBeNull();
      expect(row.threshold).toBeNull();
      expect(row.criteria).toEqual(criteria);
    });

    it('lists badges ordered by key, gets one by id, 404 when missing', async () => {
      await prisma.badge.create({ data: { key: 'b_badge', title: 'B', metricKey: 'total_reads', threshold: 1 } });
      const a = await prisma.badge.create({
        data: { key: 'a_badge', title: 'A', metricKey: 'total_likes', threshold: 1, isActive: false },
      });

      const list = await request(app).get('/admin/badges').set('Authorization', auth);
      expect(list.status).toBe(200);
      expect(list.body.data.map((b: { key: string }) => b.key)).toEqual(['a_badge', 'b_badge']);

      const one = await request(app).get(`/admin/badges/${a.id}`).set('Authorization', auth);
      expect(one.status).toBe(200);
      expect(one.body.data).toMatchObject({ id: a.id, key: 'a_badge' });

      const missing = await request(app).get(`/admin/badges/${MISSING_ID}`).set('Authorization', auth);
      expect(missing.status).toBe(404);
    });

    it('updates a badge partially and persists it; rejects an unknown metricKey in update', async () => {
      const badge = await prisma.badge.create({
        data: { key: 'upd_badge', title: 'Antes', metricKey: 'total_reads', threshold: 1 },
      });

      const res = await request(app)
        .patch(`/admin/badges/${badge.id}`)
        .set('Authorization', auth)
        .send({ title: 'Depois', threshold: 7, isActive: false });

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ id: badge.id, key: 'upd_badge', title: 'Depois', threshold: 7, isActive: false });
      const row = await prisma.badge.findUniqueOrThrow({ where: { id: badge.id } });
      expect(row).toMatchObject({ title: 'Depois', threshold: 7, isActive: false, metricKey: 'total_reads' });

      const bad = await request(app)
        .patch(`/admin/badges/${badge.id}`)
        .set('Authorization', auth)
        .send({ metricKey: 'ghost_metric' });
      expect(bad.status).toBe(400);
      expect(bad.body.message).toBe('Unknown metricKey "ghost_metric"');
      expect((await prisma.badge.findUniqueOrThrow({ where: { id: badge.id } })).metricKey).toBe('total_reads');
    });

    it('deletes a badge (200 {id}), cascades user_badges, second delete is 404', async () => {
      const user = await seedUser();
      const badge = await prisma.badge.create({
        data: { key: 'del_badge', title: 'Del', metricKey: 'total_reads', threshold: 1 },
      });
      await prisma.userBadge.create({ data: { userId: user.id, badgeId: badge.id } });

      const res = await request(app).delete(`/admin/badges/${badge.id}`).set('Authorization', auth);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ id: badge.id });
      expect(await prisma.badge.findUnique({ where: { id: badge.id } })).toBeNull();
      expect(await prisma.userBadge.count({ where: { badgeId: badge.id } })).toBe(0);

      const again = await request(app).delete(`/admin/badges/${badge.id}`).set('Authorization', auth);
      expect(again.status).toBe(404);
    });
  });

  // ─── Levels ────────────────────────────────────────────────────────────────

  describe('levels', () => {
    it('creates a level with defaults and with every field, and persists both', async () => {
      const minimal = await request(app).post('/admin/levels').set('Authorization', auth).send(levelBody());
      expect(minimal.status).toBe(201);
      expect(minimal.body.data).toMatchObject({
        levelNumber: 2,
        minXp: 0,
        minCompletedMissions: 0,
        title: null,
        iconUrl: null,
        rewardCoins: 0,
        rewardXp: 0,
      });

      const full = await request(app)
        .post('/admin/levels')
        .set('Authorization', auth)
        .send(
          levelBody({
            levelNumber: 3,
            minXp: 300,
            minCompletedMissions: 4,
            title: 'Veterano',
            iconUrl: 'https://cdn.example.com/lvl3.png',
            rewardCoins: 50,
            rewardXp: 25,
          })
        );
      expect(full.status).toBe(201);
      const row = await prisma.level.findUniqueOrThrow({ where: { id: full.body.data.id } });
      expect(row).toMatchObject({
        levelNumber: 3,
        minXp: 300,
        minCompletedMissions: 4,
        title: 'Veterano',
        iconUrl: 'https://cdn.example.com/lvl3.png',
        rewardCoins: 50,
        rewardXp: 25,
      });
      expect(await prisma.level.count()).toBe(2);
    });

    it('lists levels ordered by levelNumber, gets one by id, 404 when missing', async () => {
      await prisma.level.create({ data: { levelNumber: 3, minXp: 300 } });
      const l1 = await prisma.level.create({ data: { levelNumber: 1 } });
      await prisma.level.create({ data: { levelNumber: 2, minXp: 100 } });

      const list = await request(app).get('/admin/levels').set('Authorization', auth);
      expect(list.status).toBe(200);
      expect(list.body.data.map((l: { levelNumber: number }) => l.levelNumber)).toEqual([1, 2, 3]);

      const one = await request(app).get(`/admin/levels/${l1.id}`).set('Authorization', auth);
      expect(one.status).toBe(200);
      expect(one.body.data).toMatchObject({ id: l1.id, levelNumber: 1 });

      expect((await request(app).get(`/admin/levels/${MISSING_ID}`).set('Authorization', auth)).status).toBe(404);
    });

    it('updates a level partially and persists it', async () => {
      const level = await prisma.level.create({ data: { levelNumber: 5, minXp: 500, title: 'Antes' } });

      const res = await request(app)
        .patch(`/admin/levels/${level.id}`)
        .set('Authorization', auth)
        .send({ minXp: 750, title: 'Depois', rewardCoins: 11 });

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ id: level.id, levelNumber: 5, minXp: 750, title: 'Depois', rewardCoins: 11 });
      const row = await prisma.level.findUniqueOrThrow({ where: { id: level.id } });
      expect(row).toMatchObject({ levelNumber: 5, minXp: 750, title: 'Depois', rewardCoins: 11, rewardXp: 0 });

      const bad = await request(app)
        .patch(`/admin/levels/${level.id}`)
        .set('Authorization', auth)
        .send({ levelNumber: 0 });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toBe('VALIDATION_ERROR');
      expect((await prisma.level.findUniqueOrThrow({ where: { id: level.id } })).levelNumber).toBe(5);
    });

    it('deletes a level (200 {id}) and a second delete is 404', async () => {
      const level = await prisma.level.create({ data: { levelNumber: 8 } });

      const res = await request(app).delete(`/admin/levels/${level.id}`).set('Authorization', auth);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ id: level.id });
      expect(await prisma.level.findUnique({ where: { id: level.id } })).toBeNull();

      const again = await request(app).delete(`/admin/levels/${level.id}`).set('Authorization', auth);
      expect(again.status).toBe(404);
      expect(again.body.error).toBe('NOT_FOUND');
    });
  });

  // ─── Validation (400) ──────────────────────────────────────────────────────

  describe('validation (400)', () => {
    const missionCases: Array<{ name: string; body: Record<string, unknown>; field?: string }> = [
      { name: 'key with uppercase', body: missionBody({ key: 'Read_Posts' }), field: 'key' },
      { name: 'key with hyphen', body: missionBody({ key: 'read-posts' }), field: 'key' },
      { name: 'key with space', body: missionBody({ key: 'read posts' }), field: 'key' },
      { name: 'key with accent', body: missionBody({ key: 'leitúra' }), field: 'key' },
      { name: 'empty key', body: missionBody({ key: '' }), field: 'key' },
      { name: 'key longer than 64 chars', body: missionBody({ key: 'a'.repeat(65) }), field: 'key' },
      { name: 'missing key', body: (({ key: _k, ...rest }) => rest)(missionBody()), field: 'key' },
      { name: 'target = 0', body: missionBody({ target: 0 }), field: 'target' },
      { name: 'target < 0', body: missionBody({ target: -3 }), field: 'target' },
      { name: 'target not an integer', body: missionBody({ target: 1.5 }), field: 'target' },
      { name: 'target as a string', body: missionBody({ target: '3' }), field: 'target' },
      { name: 'missing target', body: (({ target: _t, ...rest }) => rest)(missionBody()), field: 'target' },
      { name: 'missing title', body: (({ title: _t, ...rest }) => rest)(missionBody()), field: 'title' },
      { name: 'empty title', body: missionBody({ title: '' }), field: 'title' },
      { name: 'missing metricKey', body: (({ metricKey: _m, ...rest }) => rest)(missionBody()), field: 'metricKey' },
      { name: 'negative coinReward', body: missionBody({ coinReward: -1 }), field: 'coinReward' },
      { name: 'negative xpReward', body: missionBody({ xpReward: -1 }), field: 'xpReward' },
      { name: 'invalid iconUrl', body: missionBody({ iconUrl: 'not a url' }), field: 'iconUrl' },
      { name: 'invalid startsAt', body: missionBody({ startsAt: 'yesterday-ish' }), field: 'startsAt' },
      { name: 'isActive not boolean', body: missionBody({ isActive: 'yes' }), field: 'isActive' },
      { name: 'empty criteria `all` array', body: missionBody({ criteria: { all: [] } }), field: 'criteria' },
      {
        name: 'criteria node with invalid op',
        body: missionBody({ criteria: { metric: 'total_reads', op: '=>', value: 1 } }),
        field: 'criteria',
      },
    ];

    it.each(missionCases)('POST /admin/missions rejects $name', async ({ body, field }) => {
      const res = await request(app).post('/admin/missions').set('Authorization', auth).send(body);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toBe('Invalid payload');
      expect(issuesOf(res.body).some((i) => i.path[0] === field)).toBe(true);
      expect(await prisma.mission.count()).toBe(0);
    });

    it('POST /admin/missions rejects an unknown top-level metricKey (BAD_REQUEST, nothing persisted)', async () => {
      const res = await request(app)
        .post('/admin/missions')
        .set('Authorization', auth)
        .send(missionBody({ metricKey: 'does_not_exist' }));

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('BAD_REQUEST');
      expect(res.body.message).toBe('Unknown metricKey "does_not_exist"');
      expect(await prisma.mission.count()).toBe(0);
    });

    it('POST /admin/missions rejects an unknown metricKey nested inside criteria (any inside all)', async () => {
      const res = await request(app)
        .post('/admin/missions')
        .set('Authorization', auth)
        .send(
          missionBody({
            criteria: {
              all: [
                { metric: 'total_reads', op: '>=', value: 1 },
                { any: [{ metric: 'total_likes', op: '>=', value: 1 }, { metric: 'ghost_nested', op: '>=', value: 1 }] },
              ],
            },
          })
        );

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('BAD_REQUEST');
      expect(res.body.message).toBe('Unknown metricKey "ghost_nested" in criteria');
      expect(await prisma.mission.count()).toBe(0);
    });

    it('POST /admin/missions with an empty body is a VALIDATION_ERROR listing the required fields', async () => {
      const res = await request(app).post('/admin/missions').set('Authorization', auth).send({});

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      const fields = issuesOf(res.body).map((i) => i.path[0]);
      expect(fields).toEqual(expect.arrayContaining(['key', 'title', 'metricKey', 'target']));
    });

    const badgeCases: Array<{ name: string; body: Record<string, unknown>; field?: string; refine?: boolean }> = [
      { name: 'key with uppercase', body: badgeBody({ key: 'Reader' }), field: 'key' },
      { name: 'key with hyphen', body: badgeBody({ key: 'reader-badge' }), field: 'key' },
      { name: 'empty key', body: badgeBody({ key: '' }), field: 'key' },
      { name: 'missing title', body: (({ title: _t, ...rest }) => rest)(badgeBody()), field: 'title' },
      { name: 'negative threshold', body: badgeBody({ threshold: -1 }), field: 'threshold' },
      { name: 'fractional threshold', body: badgeBody({ threshold: 1.5 }), field: 'threshold' },
      { name: 'invalid iconUrl', body: badgeBody({ iconUrl: 'nope' }), field: 'iconUrl' },
      {
        name: 'neither (metricKey + threshold) nor criteria',
        body: { key: 'empty_rule', title: 'Sem regra' },
        refine: true,
      },
      {
        name: 'metricKey without threshold and no criteria',
        body: { key: 'half_rule', title: 'Metade', metricKey: 'total_reads' },
        refine: true,
      },
      {
        name: 'threshold without metricKey and no criteria',
        body: { key: 'half_rule', title: 'Metade', threshold: 3 },
        refine: true,
      },
      {
        name: 'empty metricKey string with threshold and no criteria',
        body: { key: 'blank_metric', title: 'Em branco', metricKey: '', threshold: 3 },
        refine: true,
      },
      {
        name: 'criteria null and no metric rule',
        body: { key: 'null_criteria', title: 'Nulo', criteria: null },
        refine: true,
      },
    ];

    it.each(badgeCases)('POST /admin/badges rejects $name', async ({ body, field, refine }) => {
      const res = await request(app).post('/admin/badges').set('Authorization', auth).send(body);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      if (field) {
        expect(issuesOf(res.body).some((i) => i.path[0] === field)).toBe(true);
      }
      if (refine) {
        expect(issuesOf(res.body).map((i) => i.message)).toContain(
          'Provide either (metricKey + threshold) or a criteria tree'
        );
      }
      expect(await prisma.badge.count()).toBe(0);
    });

    it('POST /admin/badges rejects an unknown metricKey (BAD_REQUEST)', async () => {
      const res = await request(app)
        .post('/admin/badges')
        .set('Authorization', auth)
        .send(badgeBody({ metricKey: 'does_not_exist' }));

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('BAD_REQUEST');
      expect(res.body.message).toBe('Unknown metricKey "does_not_exist"');
      expect(await prisma.badge.count()).toBe(0);
    });

    it('POST /admin/badges rejects an unknown metricKey nested inside criteria', async () => {
      const res = await request(app)
        .post('/admin/badges')
        .set('Authorization', auth)
        .send({
          key: 'nested_ghost',
          title: 'Fantasma',
          criteria: {
            any: [
              { metric: 'total_reads', op: '>=', value: 1 },
              { all: [{ metric: 'ghost_nested', op: '>=', value: 1 }] },
            ],
          },
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('BAD_REQUEST');
      expect(res.body.message).toBe('Unknown metricKey "ghost_nested" in criteria');
      expect(await prisma.badge.count()).toBe(0);
    });

    it('POST /admin/badges with valid (metricKey + threshold) but unknown nested criteria metric is rejected', async () => {
      const res = await request(app)
        .post('/admin/badges')
        .set('Authorization', auth)
        .send(badgeBody({ criteria: { metric: 'ghost_nested', op: '>=', value: 1 } }));

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Unknown metricKey "ghost_nested" in criteria');
      expect(await prisma.badge.count()).toBe(0);
    });

    const levelCases: Array<{ name: string; body: Record<string, unknown>; field: string }> = [
      { name: 'levelNumber = 0', body: levelBody({ levelNumber: 0 }), field: 'levelNumber' },
      { name: 'levelNumber < 0', body: levelBody({ levelNumber: -1 }), field: 'levelNumber' },
      { name: 'fractional levelNumber', body: levelBody({ levelNumber: 1.5 }), field: 'levelNumber' },
      { name: 'missing levelNumber', body: {}, field: 'levelNumber' },
      { name: 'negative minXp', body: levelBody({ minXp: -1 }), field: 'minXp' },
      { name: 'negative minCompletedMissions', body: levelBody({ minCompletedMissions: -1 }), field: 'minCompletedMissions' },
      { name: 'negative rewardCoins', body: levelBody({ rewardCoins: -5 }), field: 'rewardCoins' },
      { name: 'negative rewardXp', body: levelBody({ rewardXp: -5 }), field: 'rewardXp' },
      { name: 'invalid iconUrl', body: levelBody({ iconUrl: 'nope' }), field: 'iconUrl' },
      { name: 'title longer than 191 chars', body: levelBody({ title: 'x'.repeat(192) }), field: 'title' },
    ];

    it.each(levelCases)('POST /admin/levels rejects $name', async ({ body, field }) => {
      const res = await request(app).post('/admin/levels').set('Authorization', auth).send(body);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(issuesOf(res.body).some((i) => i.path[0] === field)).toBe(true);
      expect(await prisma.level.count()).toBe(0);
    });
  });

  // ─── Duplicate keys ────────────────────────────────────────────────────────

  describe('duplicate unique keys', () => {
    const duplicateCases = [
      {
        label: 'mission key',
        seed: () => seedMission({ key: 'dup_key', metricKey: 'total_reads', target: 1 }),
        url: '/admin/missions',
        body: () => missionBody({ key: 'dup_key' }),
        count: () => prisma.mission.count(),
      },
      {
        label: 'badge key',
        seed: () =>
          prisma.badge.create({ data: { key: 'dup_key', title: 'X', metricKey: 'total_reads', threshold: 1 } }),
        url: '/admin/badges',
        body: () => badgeBody({ key: 'dup_key' }),
        count: () => prisma.badge.count(),
      },
      {
        label: 'levelNumber',
        seed: () => prisma.level.create({ data: { levelNumber: 2 } }),
        url: '/admin/levels',
        body: () => levelBody({ levelNumber: 2 }),
        count: () => prisma.level.count(),
      },
    ];

    for (const c of duplicateCases) {
      it(`POST ${c.url} with a duplicate ${c.label} returns 400 BAD_REQUEST and keeps a single row`, async () => {
        await c.seed();

        const res = await request(app).post(c.url).set('Authorization', auth).send(c.body());

        expect(res.status).toBe(400);
        expect(res.body.error).toBe('BAD_REQUEST');
        expect(typeof res.body.message).toBe('string');
        expect(await c.count()).toBe(1);
      });

      // Production echoes `e.message` from Prisma: "Invalid `prisma.x.create()` invocation: Unique constraint failed…".
      it(`POST ${c.url} duplicate ${c.label} must not leak raw Prisma error text`, async () => {
        await c.seed();

        const res = await request(app).post(c.url).set('Authorization', auth).send(c.body());

        expectNoPrismaLeak(res.body);
      });
    }

    it('PATCH /admin/missions/:id to another mission key returns 400 and leaves both rows untouched', async () => {
      await seedMission({ key: 'taken_key', metricKey: 'total_reads', target: 1 });
      const other = await seedMission({ key: 'other_key', metricKey: 'total_reads', target: 1 });

      const res = await request(app)
        .patch(`/admin/missions/${other.id}`)
        .set('Authorization', auth)
        .send({ key: 'taken_key' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('BAD_REQUEST');
      expect((await prisma.mission.findUniqueOrThrow({ where: { id: other.id } })).key).toBe('other_key');
    });

    it('PATCH /admin/missions/:id duplicate key must not leak raw Prisma error text', async () => {
      await seedMission({ key: 'taken_key', metricKey: 'total_reads', target: 1 });
      const other = await seedMission({ key: 'other_key', metricKey: 'total_reads', target: 1 });

      const res = await request(app)
        .patch(`/admin/missions/${other.id}`)
        .set('Authorization', auth)
        .send({ key: 'taken_key' });

      expectNoPrismaLeak(res.body);
    });
  });

  // ─── Missing entities ──────────────────────────────────────────────────────

  describe('missing entities', () => {
    const resources = ['missions', 'badges', 'levels'] as const;

    it.each(resources)('DELETE /admin/%s/:id for a missing id returns 404 NOT_FOUND', async (resource) => {
      const res = await request(app).delete(`/admin/${resource}/${MISSING_ID}`).set('Authorization', auth);

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
    });

    // `notFound(e.message)` forwards the Prisma "Invalid `prisma.x.delete()` invocation … No record was found".
    for (const resource of resources) {
      it(`DELETE /admin/${resource}/:id missing must not leak raw Prisma error text`, async () => {
        const res = await request(app).delete(`/admin/${resource}/${MISSING_ID}`).set('Authorization', auth);

        expectNoPrismaLeak(res.body);
      });
    }

    // docs/API.md §4.6: "404 NOT_FOUND — Recurso não existe". PATCH catches every error as 400 BAD_REQUEST.
    for (const resource of resources) {
      it(`PATCH /admin/${resource}/:id for a missing id must be 404`, async () => {
        const res = await request(app)
          .patch(`/admin/${resource}/${MISSING_ID}`)
          .set('Authorization', auth)
          .send({ title: 'Ghost' });

        expect(res.status).toBe(404);
      });

      it(`PATCH /admin/${resource}/:id for a missing id fails (4xx) and creates nothing`, async () => {
        const res = await request(app)
          .patch(`/admin/${resource}/${MISSING_ID}`)
          .set('Authorization', auth)
          .send({ title: 'Ghost' });

        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect(await prisma.mission.count()).toBe(0);
        expect(await prisma.badge.count()).toBe(0);
        expect(await prisma.level.count()).toBe(0);
      });
    }
  });

  // ─── Mission preview (dry run) ─────────────────────────────────────────────

  describe('mission preview', () => {
    async function seedReader(reads: number) {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user });
      await prisma.user.update({ where: { id: user.id }, data: { xp: 7, coins: 3 } });
      await prisma.readPost.createMany({
        data: Array.from({ length: reads }, (_, i) => ({ userId: user.id, wordpressPostId: 1000 + i })),
      });
      return user;
    }

    async function snapshot(userId: string) {
      const [user, userMissions, ledger, userBadges] = await Promise.all([
        prisma.user.findUniqueOrThrow({ where: { id: userId } }),
        prisma.userMission.count(),
        prisma.rewardLedger.count(),
        prisma.userBadge.count(),
      ]);
      return { xp: user.xp, coins: user.coins, userMissions, ledger, userBadges };
    }

    it('reports wouldComplete=true without writing UserMission / RewardLedger or changing xp/coins', async () => {
      const user = await seedReader(3);
      const mission = await seedMission({
        key: 'preview_reads',
        metricKey: 'total_reads',
        target: 3,
        coinReward: 100,
        xpReward: 200,
      });
      const before = await snapshot(user.id);
      expect(before).toEqual({ xp: 7, coins: 3, userMissions: 0, ledger: 0, userBadges: 0 });

      const res = await request(app)
        .post(`/admin/missions/${mission.id}/preview`)
        .set('Authorization', auth)
        .send({ userId: user.id });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        missionId: mission.id,
        missionKey: 'preview_reads',
        userId: user.id,
        target: 3,
        primaryMetric: 'total_reads',
        primaryValue: 3,
        progress: 3,
        wouldComplete: true,
        observedMetrics: { total_reads: 3 },
      });

      expect(await snapshot(user.id)).toEqual(before);
    });

    it('caps progress at target and reports wouldComplete=false below target; still writes nothing', async () => {
      const user = await seedReader(2);
      const below = await seedMission({ key: 'preview_below', metricKey: 'total_reads', target: 5, xpReward: 50 });
      const over = await seedMission({ key: 'preview_over', metricKey: 'total_reads', target: 1, xpReward: 50 });
      const before = await snapshot(user.id);

      const belowRes = await request(app)
        .post(`/admin/missions/${below.id}/preview`)
        .set('Authorization', auth)
        .send({ userId: user.id });
      expect(belowRes.status).toBe(200);
      expect(belowRes.body.data).toMatchObject({ primaryValue: 2, progress: 2, wouldComplete: false });

      const overRes = await request(app)
        .post(`/admin/missions/${over.id}/preview`)
        .set('Authorization', auth)
        .send({ userId: user.id });
      expect(overRes.status).toBe(200);
      expect(overRes.body.data).toMatchObject({ primaryValue: 2, progress: 1, wouldComplete: true });

      expect(await snapshot(user.id)).toEqual(before);
    });

    it('evaluates a custom criteria tree and exposes every observed metric', async () => {
      const user = await seedReader(2);
      const mission = await prisma.mission.create({
        data: {
          key: 'preview_criteria',
          title: 'Critério composto',
          metricKey: 'total_reads',
          target: 2,
          criteria: {
            all: [
              { metric: 'total_reads', op: '>=', value: 2 },
              { metric: 'xp', op: '>=', value: 100 },
            ],
          },
          xpReward: 40,
        },
      });
      const before = await snapshot(user.id);

      const res = await request(app)
        .post(`/admin/missions/${mission.id}/preview`)
        .set('Authorization', auth)
        .send({ userId: user.id });

      expect(res.status).toBe(200);
      expect(res.body.data.wouldComplete).toBe(false);
      expect(res.body.data.observedMetrics).toEqual({ total_reads: 2, xp: 7 });
      expect(await snapshot(user.id)).toEqual(before);
    });

    it('writes nothing even when the mission references an unknown metricKey', async () => {
      const user = await seedReader(1);
      const mission = await seedMission({ key: 'preview_legacy', metricKey: 'legacy_metric', target: 1, xpReward: 9 });
      const before = await snapshot(user.id);

      await request(app)
        .post(`/admin/missions/${mission.id}/preview`)
        .set('Authorization', auth)
        .send({ userId: user.id });

      expect(await snapshot(user.id)).toEqual(before);
    });

    // The engine renders such missions as an inert view (never 500); preview instead throws
    // `Unknown metric "legacy_metric"` from MetricCache.get → 500 INTERNAL_ERROR.
    it('preview of a mission with an unknown metricKey must not 500', async () => {
      const user = await seedReader(1);
      const mission = await seedMission({ key: 'preview_legacy', metricKey: 'legacy_metric', target: 1, xpReward: 9 });

      const res = await request(app)
        .post(`/admin/missions/${mission.id}/preview`)
        .set('Authorization', auth)
        .send({ userId: user.id });

      expect(res.status).toBeLessThan(500);
    });

    it('returns 404 for a missing mission and 400 VALIDATION_ERROR for a missing/empty userId', async () => {
      const user = await seedReader(1);
      const mission = await seedMission({ key: 'preview_validation', metricKey: 'total_reads', target: 1 });

      const missing = await request(app)
        .post(`/admin/missions/${MISSING_ID}/preview`)
        .set('Authorization', auth)
        .send({ userId: user.id });
      expect(missing.status).toBe(404);
      expect(missing.body.error).toBe('NOT_FOUND');

      for (const body of [{}, { userId: '' }, { userId: 123 }]) {
        const res = await request(app)
          .post(`/admin/missions/${mission.id}/preview`)
          .set('Authorization', auth)
          .send(body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.error).toBe('VALIDATION_ERROR');
      }
    });
  });

  // ─── Recompute ─────────────────────────────────────────────────────────────

  describe('POST /admin/recompute/:userId', () => {
    async function seedUserWithReads(reads: number) {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user });
      await prisma.readPost.createMany({
        data: Array.from({ length: reads }, (_, i) => ({ userId: user.id, wordpressPostId: 2000 + i })),
      });
      return user;
    }

    it('grants a newly eligible mission once (ledger, user_missions, xp/coins) and is idempotent', async () => {
      const user = await seedUserWithReads(2);
      // Mission created *after* the reads happened: nothing evaluated it yet.
      const mission = await seedMission({
        key: 'recompute_grant',
        metricKey: 'total_reads',
        target: 2,
        coinReward: 10,
        xpReward: 20,
      });
      expect(await prisma.userMission.count()).toBe(0);

      const res = await request(app).post(`/admin/recompute/${user.id}`).set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data.user).toMatchObject({ id: user.id, xp: 20, coins: 10 });
      expect(res.body.data.completedMissionsCount).toBe(1);
      expect(res.body.data.rewards).toContainEqual(
        expect.objectContaining({
          source: `MISSION:${mission.id}`,
          reason: 'granted',
          coinsDelta: 10,
          xpDelta: 20,
        })
      );
      expect(res.body.data.missions).toContainEqual(
        expect.objectContaining({ id: mission.id, completed: true, progress: 2 })
      );

      const um = await prisma.userMission.findUniqueOrThrow({
        where: { userId_missionId: { userId: user.id, missionId: mission.id } },
      });
      expect(um.completed).toBe(true);
      expect(um.completedAt).not.toBeNull();
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.xp).toBe(20);
      expect(stored.coins).toBe(10);
      expect(await prisma.rewardLedger.count({ where: { userId: user.id, source: `MISSION:${mission.id}` } })).toBe(1);

      const again = await request(app).post(`/admin/recompute/${user.id}`).set('Authorization', auth);
      expect(again.status).toBe(200);
      expect(again.body.data.rewards).toEqual([]);
      expect(await prisma.rewardLedger.count({ where: { userId: user.id } })).toBe(1);
      const stillStored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stillStored.xp).toBe(20);
      expect(stillStored.coins).toBe(10);
    });

    it('revokes a reversible mission whose metric dropped, but keeps a non-reversible one completed', async () => {
      const user = await seedUserWithReads(2);
      const reversible = await seedMission({
        key: 'rec_reversible',
        metricKey: 'total_reads',
        target: 2,
        coinReward: 10,
        xpReward: 20,
        isReversible: true,
      });
      const permanent = await seedMission({
        key: 'rec_permanent',
        metricKey: 'total_reads',
        target: 2,
        coinReward: 1,
        xpReward: 2,
        isReversible: false,
      });

      const first = await request(app).post(`/admin/recompute/${user.id}`).set('Authorization', auth);
      expect(first.status).toBe(200);
      expect(first.body.data.user).toMatchObject({ xp: 22, coins: 11 });

      // Metric drops below target (e.g. data cleanup) — nothing notified the engine.
      await prisma.readPost.deleteMany({ where: { userId: user.id, wordpressPostId: 2000 } });
      expect(await prisma.readPost.count({ where: { userId: user.id } })).toBe(1);

      const res = await request(app).post(`/admin/recompute/${user.id}`).set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data.rewards).toEqual([
        expect.objectContaining({
          source: `MISSION:${reversible.id}`,
          reason: 'revoked',
          coinsDelta: -10,
          xpDelta: -20,
        }),
      ]);
      expect(res.body.data.user).toMatchObject({ xp: 2, coins: 1 });

      const revokedUm = await prisma.userMission.findUniqueOrThrow({
        where: { userId_missionId: { userId: user.id, missionId: reversible.id } },
      });
      expect(revokedUm.completed).toBe(false);
      expect(revokedUm.completedAt).toBeNull();
      expect(revokedUm.progress).toBe(1);

      const keptUm = await prisma.userMission.findUniqueOrThrow({
        where: { userId_missionId: { userId: user.id, missionId: permanent.id } },
      });
      expect(keptUm.completed).toBe(true);

      const ledger = await prisma.rewardLedger.findMany({
        where: { userId: user.id, source: `MISSION:${reversible.id}` },
        orderBy: { createdAt: 'asc' },
      });
      expect(ledger.map((r) => r.reason)).toEqual(['granted', 'revoked']);
      expect(ledger.reduce((s, r) => s + r.xpDelta, 0)).toBe(0);
      expect(ledger.reduce((s, r) => s + r.coinsDelta, 0)).toBe(0);
      expect(
        await prisma.rewardLedger.count({ where: { userId: user.id, source: `MISSION:${permanent.id}`, reason: 'revoked' } })
      ).toBe(0);
    });

    it('awards a newly eligible badge (user_badges row) after a rule change', async () => {
      const user = await seedUserWithReads(3);
      const badge = await prisma.badge.create({
        data: { key: 'rec_badge', title: 'Recompute', metricKey: 'total_reads', threshold: 3 },
      });
      expect(await prisma.userBadge.count()).toBe(0);

      const res = await request(app).post(`/admin/recompute/${user.id}`).set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data.badges).toContainEqual(expect.objectContaining({ id: badge.id, earned: true }));
      expect(await prisma.userBadge.count({ where: { userId: user.id, badgeId: badge.id } })).toBe(1);
    });

    it('does not change another user', async () => {
      const target = await seedUserWithReads(2);
      const bystander = await seedUser({ firebaseUid: TEST_UIDS.user2, email: 'bystander@test.local' });
      await prisma.readPost.createMany({
        data: [
          { userId: bystander.id, wordpressPostId: 3000 },
          { userId: bystander.id, wordpressPostId: 3001 },
        ],
      });
      await seedMission({ key: 'rec_isolation', metricKey: 'total_reads', target: 2, xpReward: 20, coinReward: 10 });

      const res = await request(app).post(`/admin/recompute/${target.id}`).set('Authorization', auth);
      expect(res.status).toBe(200);

      const other = await prisma.user.findUniqueOrThrow({ where: { id: bystander.id } });
      expect(other.xp).toBe(0);
      expect(other.coins).toBe(0);
      expect(await prisma.userMission.count({ where: { userId: bystander.id } })).toBe(0);
      expect(await prisma.rewardLedger.count({ where: { userId: bystander.id } })).toBe(0);
    });

    it('answers a missing user without a 5xx and without writing anything', async () => {
      await seedMission({ key: 'rec_missing_user', metricKey: 'total_reads', target: 1 });

      const res = await request(app).post(`/admin/recompute/${MISSING_ID}`).set('Authorization', auth);

      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await prisma.userMission.count()).toBe(0);
      expect(await prisma.rewardLedger.count()).toBe(0);
    });

    // `findUniqueOrThrow` inside the engine transaction surfaces as 500 INTERNAL_ERROR (+ Prisma text outside production).
    it('POST /admin/recompute/:userId for an unknown user must be 404, not 5xx', async () => {
      const res = await request(app).post(`/admin/recompute/${MISSING_ID}`).set('Authorization', auth);

      expect(res.status).toBe(404);
    });
  });

  // ─── Ledger listing ────────────────────────────────────────────────────────

  describe('GET /admin/users/:userId/ledger', () => {
    const BASE_MS = Date.UTC(2026, 10, 1, 12, 0, 0);

    /** Seeds `count` ledger rows with strictly increasing createdAt; returns ids newest → oldest. */
    async function seedLedger(userId: string, count: number, tag = 'T') {
      await prisma.rewardLedger.createMany({
        data: Array.from({ length: count }, (_, i) => ({
          userId,
          source: `${tag}:${i}`,
          reason: 'granted',
          xpDelta: 1,
          coinsDelta: 0,
          createdAt: new Date(BASE_MS + i * 1000),
        })),
      });
      const rows = await prisma.rewardLedger.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    }

    it('returns entries newest first with meta { count, nextCursor } and the full row shape', async () => {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user });
      const ids = await seedLedger(user.id, 5);

      const res = await request(app).get(`/admin/users/${user.id}/ledger`).set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data.map((r: { id: string }) => r.id)).toEqual(ids);
      expect(res.body.data[0]).toMatchObject({
        userId: user.id,
        source: 'T:4',
        reason: 'granted',
        xpDelta: 1,
        coinsDelta: 0,
      });
      expect(res.body.meta).toEqual({ count: 5, nextCursor: ids[ids.length - 1] });
    });

    it('returns an empty page with nextCursor null for a user without ledger entries', async () => {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user });

      const res = await request(app).get(`/admin/users/${user.id}/ledger`).set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
      expect(res.body.meta).toEqual({ count: 0, nextCursor: null });
    });

    it('paginates deterministically with cursor: no gaps, no duplicates, same order on replay', async () => {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user });
      const ids = await seedLedger(user.id, 5);

      async function walk() {
        const seen: string[] = [];
        let cursor: string | undefined;
        const sizes: number[] = [];
        for (let guard = 0; guard < 10; guard++) {
          const res = await request(app)
            .get(`/admin/users/${user.id}/ledger`)
            .query({ limit: 2, ...(cursor ? { cursor } : {}) })
            .set('Authorization', auth);
          expect(res.status).toBe(200);
          const page = res.body.data as Array<{ id: string }>;
          sizes.push(page.length);
          seen.push(...page.map((r) => r.id));
          if (page.length === 0) break;
          cursor = res.body.meta.nextCursor;
        }
        return { seen, sizes };
      }

      const first = await walk();
      expect(first.seen).toEqual(ids);
      expect(first.sizes).toEqual([2, 2, 1, 0]);
      expect(new Set(first.seen).size).toBe(5);

      const second = await walk();
      expect(second.seen).toEqual(first.seen);
    });

    it('does not mix entries of different users', async () => {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user });
      const other = await seedUser({ firebaseUid: TEST_UIDS.user2, email: 'other@test.local' });
      const mine = await seedLedger(user.id, 3, 'MINE');
      await seedLedger(other.id, 4, 'OTHER');

      const res = await request(app).get(`/admin/users/${user.id}/ledger`).set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data.map((r: { id: string }) => r.id)).toEqual(mine);
      expect(res.body.data.every((r: { source: string }) => r.source.startsWith('MINE:'))).toBe(true);
    });

    it('clamps limit to the 1..200 range', async () => {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user });
      const ids = await seedLedger(user.id, 205);

      const lowest = await request(app).get(`/admin/users/${user.id}/ledger?limit=1`).set('Authorization', auth);
      expect(lowest.body.data).toHaveLength(1);
      expect(lowest.body.data[0].id).toBe(ids[0]);

      const zero = await request(app).get(`/admin/users/${user.id}/ledger?limit=0`).set('Authorization', auth);
      expect(zero.status).toBe(200);
      // The query value is the truthy string "0" → Number(0) → clamped up to 1.
      expect(zero.body.data).toHaveLength(1);
      expect(zero.body.data[0].id).toBe(ids[0]);

      // An empty value is falsy → default page size (50).
      const empty = await request(app).get(`/admin/users/${user.id}/ledger?limit=`).set('Authorization', auth);
      expect(empty.status).toBe(200);
      expect(empty.body.data).toHaveLength(50);

      const negative = await request(app).get(`/admin/users/${user.id}/ledger?limit=-7`).set('Authorization', auth);
      expect(negative.status).toBe(200);
      expect(negative.body.data).toHaveLength(1);

      const max = await request(app).get(`/admin/users/${user.id}/ledger?limit=200`).set('Authorization', auth);
      expect(max.body.data).toHaveLength(200);

      const huge = await request(app).get(`/admin/users/${user.id}/ledger?limit=100000`).set('Authorization', auth);
      expect(huge.status).toBe(200);
      expect(huge.body.data).toHaveLength(200);
      expect(huge.body.data.map((r: { id: string }) => r.id)).toEqual(ids.slice(0, 200));

      const dflt = await request(app).get(`/admin/users/${user.id}/ledger`).set('Authorization', auth);
      expect(dflt.body.data).toHaveLength(50);
    });

    it('rejects a non-numeric limit with 400 VALIDATION_ERROR', async () => {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user });

      const res = await request(app).get(`/admin/users/${user.id}/ledger?limit=abc`).set('Authorization', auth);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toBe('Invalid limit');
    });

    it('a fractional limit is clamped, not a 5xx', async () => {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user });
      await seedLedger(user.id, 5);

      const res = await request(app).get(`/admin/users/${user.id}/ledger?limit=2.5`).set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBeLessThanOrEqual(3);
      expect(res.body.data.length).toBeGreaterThanOrEqual(2);
    });
  });
});
