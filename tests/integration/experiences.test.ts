import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import {
  bearerFor,
  seedAdminUser,
  seedPublishedExperience as seedExperienceWithStatus,
  seedQrCode,
  seedUser,
  TEST_UIDS,
} from '../helpers/seed';

const COVER_URL = 'https://example.com/experience-cover.jpg';

async function enableCreateExperiences(userId: string) {
  return prisma.user.update({
    where: { id: userId },
    data: { canCreateExperiences: true },
  });
}

async function seedPublishedExperience(creatorId: string, opts?: { slug?: string; title?: string }) {
  const startsAt = new Date('2026-12-01T15:00:00.000Z');
  return prisma.experience.create({
    data: {
      slug: opts?.slug ?? 'festa-na-praca',
      title: opts?.title ?? 'Festa na Praça',
      description: 'Evento cultural na praça central.',
      coverUrl: COVER_URL,
      venue: 'Praça Central',
      address: 'Centro, Penha',
      startsAt,
      endsAt: null,
      timeLabel: '12h',
      conditionLabel: null,
      tags: ['cultura'],
      status: 'published',
      createdByUserId: creatorId,
      xpReward: 0,
      featured: false,
      isAd: false,
    },
  });
}

/** Experience creator (`createdByUserId`) must never appear on public/API payloads. */
function assertNoExperienceAuthorLeak(payload: unknown, creatorId: string) {
  const json = JSON.stringify(payload);
  expect(json).not.toContain(creatorId);
  expect(json).not.toMatch(/createdByUserId|"createdBy"|organizer/i);
}

describe('experiences API (M3)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('rejects create when user lacks canCreateExperiences (403)', async () => {
    const user = await seedUser({ firebaseUid: TEST_UIDS.user });
    const auth = bearerFor(user.firebaseUid, user.email);

    const res = await request(app)
      .post('/experiences')
      .set('Authorization', auth)
      .send({
        title: 'Blocked Event',
        description: 'Should not create',
        coverUrl: COVER_URL,
        venue: 'Praça',
        startsAt: '2026-12-01T15:00:00.000Z',
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN');
    expect(res.body.message).toMatch(/not allowed to create experiences/i);

    const count = await prisma.experience.count();
    expect(count).toBe(0);
  });

  it('rejects create without auth (401)', async () => {
    const res = await request(app).post('/experiences').send({
      title: 'Anon Event',
      description: 'Should not create',
      coverUrl: COVER_URL,
      venue: 'Praça',
      startsAt: '2026-12-01T15:00:00.000Z',
    });

    expect(res.status).toBe(401);
    expect(await prisma.experience.count()).toBe(0);
  });

  it('allows create when canCreateExperiences is true and does not leak author on public reads', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user, name: 'Secret Organizer' });
    await enableCreateExperiences(creator.id);
    const auth = bearerFor(creator.firebaseUid, creator.email);

    const created = await request(app)
      .post('/experiences')
      .set('Authorization', auth)
      .send({
        title: 'Show ao Ar Livre',
        description: 'Música ao vivo',
        coverUrl: COVER_URL,
        venue: 'Orla',
        address: 'Beira-mar',
        startsAt: '2026-12-10T20:00:00.000Z',
        tags: ['musica'],
        status: 'published',
      });

    expect(created.status).toBe(201);
    expect(created.body.data.title).toBe('Show ao Ar Livre');
    expect(created.body.data.slug).toMatch(/show-ao-ar-livre/);
    expect(created.body.data.status).toBe('published');
    assertNoExperienceAuthorLeak(created.body.data, creator.id);

    const stored = await prisma.experience.findUniqueOrThrow({
      where: { id: created.body.data.id },
    });
    expect(stored.createdByUserId).toBe(creator.id);

    const list = await request(app).get('/experiences');
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.data)).toBe(true);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].id).toBe(created.body.data.id);
    assertNoExperienceAuthorLeak(list.body.data, creator.id);

    const detail = await request(app).get(`/experiences/${created.body.data.slug}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.id).toBe(created.body.data.id);
    expect(detail.body.data.description).toBe('Música ao vivo');
    assertNoExperienceAuthorLeak(detail.body.data, creator.id);
  });

  it('grants EXPERIENCE_LIKE_XP on like and revokes on unlike', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    const liker = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(creator.id);
    const auth = bearerFor(liker.firebaseUid, liker.email);
    const xpSource = `EXPERIENCE_LIKE_XP:${experience.id}`;

    const liked = await request(app)
      .post(`/experiences/${experience.id}/like`)
      .set('Authorization', auth)
      .send({});

    expect(liked.status).toBe(200);
    expect(liked.body.data.liked).toBe(true);
    expect(liked.body.data.likeCount).toBe(1);
    expect(
      liked.body.data.rewards.some(
        (r: { source: string; xpDelta: number }) => r.source === xpSource && r.xpDelta === 5
      )
    ).toBe(true);
    expect(liked.body.data.user.xp).toBe(5);

    const likeRow = await prisma.experienceLike.findUnique({
      where: { experienceId_userId: { experienceId: experience.id, userId: liker.id } },
    });
    expect(likeRow).not.toBeNull();

    const ledgerGranted = await prisma.rewardLedger.count({
      where: { userId: liker.id, source: xpSource, reason: 'granted' },
    });
    expect(ledgerGranted).toBe(1);

    const unliked = await request(app)
      .post(`/experiences/${experience.id}/like`)
      .set('Authorization', auth)
      .send({});

    expect(unliked.status).toBe(200);
    expect(unliked.body.data.liked).toBe(false);
    expect(unliked.body.data.likeCount).toBe(0);
    expect(
      unliked.body.data.rewards.some(
        (r: { source: string; xpDelta: number }) => r.source === xpSource && r.xpDelta === -5
      )
    ).toBe(true);
    expect(unliked.body.data.user.xp).toBe(0);

    const afterUnlike = await prisma.user.findUniqueOrThrow({ where: { id: liker.id } });
    expect(afterUnlike.xp).toBe(0);

    const revoked = await prisma.rewardLedger.count({
      where: { userId: liker.id, source: xpSource, reason: 'revoked' },
    });
    expect(revoked).toBe(1);
  });

  it('grants EXPERIENCE_SHARE_XP once per experience', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    const sharer = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(creator.id);
    const auth = bearerFor(sharer.firebaseUid, sharer.email);
    const xpSource = `EXPERIENCE_SHARE_XP:${experience.id}`;

    const first = await request(app)
      .post(`/experiences/${experience.id}/share`)
      .set('Authorization', auth)
      .send({});

    expect(first.status).toBe(200);
    expect(first.body.data.shared).toBe(true);
    expect(first.body.data.alreadyShared).toBe(false);
    expect(first.body.data.shareCount).toBe(1);
    expect(
      first.body.data.rewards.some(
        (r: { source: string; xpDelta: number }) => r.source === xpSource && r.xpDelta === 5
      )
    ).toBe(true);
    expect(first.body.data.user.xp).toBe(5);

    const second = await request(app)
      .post(`/experiences/${experience.id}/share`)
      .set('Authorization', auth)
      .send({});

    expect(second.status).toBe(200);
    expect(second.body.data.shared).toBe(true);
    expect(second.body.data.alreadyShared).toBe(true);
    expect(second.body.data.shareCount).toBe(1);
    expect(
      second.body.data.rewards.some((r: { source: string }) => r.source === xpSource)
    ).toBe(false);
    expect(second.body.data.user.xp).toBe(5);

    const ledgerCount = await prisma.rewardLedger.count({
      where: { userId: sharer.id, source: xpSource },
    });
    expect(ledgerCount).toBe(1);

    const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: sharer.id } });
    expect(refreshed.xp).toBe(5);
  });

  it('grants EXPERIENCE_COMMENT_XP once per created comment (+1 XP)', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    const commenter = await seedUser({ firebaseUid: TEST_UIDS.user2, name: 'Commenter' });
    const experience = await seedPublishedExperience(creator.id);
    const auth = bearerFor(commenter.firebaseUid, commenter.email);

    const res = await request(app)
      .post(`/experiences/${experience.id}/comments`)
      .set('Authorization', auth)
      .send({ content: '  Ótimo evento  ' });

    expect(res.status).toBe(201);
    expect(res.body.data.comment.content).toBe('Ótimo evento');
    expect(res.body.data.comment.author.id).toBe(commenter.id);
    expect(res.body.data.comment.isOwn).toBe(true);

    const commentId = res.body.data.comment.id as string;
    const xpSource = `EXPERIENCE_COMMENT_XP:${commentId}`;
    expect(
      res.body.data.rewards.some(
        (r: { source: string; xpDelta: number }) => r.source === xpSource && r.xpDelta === 1
      )
    ).toBe(true);
    expect(res.body.data.user.xp).toBe(1);

    const stored = await prisma.experienceComment.findUniqueOrThrow({ where: { id: commentId } });
    expect(stored.experienceId).toBe(experience.id);
    expect(stored.userId).toBe(commenter.id);
    expect(stored.content).toBe('Ótimo evento');

    const ledgerCount = await prisma.rewardLedger.count({
      where: { userId: commenter.id, source: xpSource },
    });
    expect(ledgerCount).toBe(1);

    const refreshedExp = await prisma.experience.findUniqueOrThrow({
      where: { id: experience.id },
    });
    expect(refreshedExp.commentCount).toBe(1);

    // Experience creator must not appear in the comment create response.
    assertNoExperienceAuthorLeak(res.body.data, creator.id);
  });

  describe('experience comment XP revocation on delete / anti-farming (H7 / Stage B3)', () => {
    async function ledgerFor(userId: string, source: string) {
      const rows = await prisma.rewardLedger.findMany({
        where: { userId, source },
        orderBy: { createdAt: 'asc' },
      });
      return { rows, netXp: rows.reduce((sum, r) => sum + r.xpDelta, 0) };
    }

    async function userXp(userId: string): Promise<number> {
      return (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).xp;
    }

    async function commentCount(experienceId: string): Promise<number> {
      return (await prisma.experience.findUniqueOrThrow({ where: { id: experienceId } }))
        .commentCount;
    }

    async function createComment(auth: string, experienceId: string, content: string) {
      const res = await request(app)
        .post(`/experiences/${experienceId}/comments`)
        .set('Authorization', auth)
        .send({ content });
      expect(res.status).toBe(201);
      return res.body.data.comment.id as string;
    }

    it('revokes EXPERIENCE_COMMENT_XP when the author deletes the comment (xp back to baseline, net ledger 0)', async () => {
      const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
      const commenter = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const experience = await seedPublishedExperience(creator.id);
      const auth = bearerFor(commenter.firebaseUid, commenter.email);
      const baseline = await userXp(commenter.id);
      expect(baseline).toBe(0);

      const commentId = await createComment(auth, experience.id, 'Farm me');
      const source = `EXPERIENCE_COMMENT_XP:${commentId}`;
      expect(await userXp(commenter.id)).toBe(baseline + 1);
      expect((await ledgerFor(commenter.id, source)).netXp).toBe(1);
      expect(await commentCount(experience.id)).toBe(1);

      const del = await request(app)
        .delete(`/experience-comments/${commentId}`)
        .set('Authorization', auth);
      expect(del.status).toBe(200);
      expect(await prisma.experienceComment.findUnique({ where: { id: commentId } })).toBeNull();
      expect(await commentCount(experience.id)).toBe(0);
      // P0-09: exact revoked delta + snapshot in the response; legacy `deleted` flag kept.
      expect(del.body.data).toEqual(
        expect.objectContaining({
          deleted: true,
          id: commentId,
          rewards: [{ source, reason: 'revoked', coinsDelta: 0, xpDelta: -1 }],
          user: { id: commenter.id, xp: baseline, coins: 0 },
          completedMissionsCount: 0,
        })
      );
      expect(Array.isArray(del.body.data.missions)).toBe(true);

      expect(await userXp(commenter.id)).toBe(baseline);

      const { rows, netXp } = await ledgerFor(commenter.id, source);
      expect(netXp).toBe(0);
      expect(rows).toHaveLength(2);
      expect(rows.filter((r) => r.reason === 'granted' && r.xpDelta === 1)).toHaveLength(1);
      expect(rows.filter((r) => r.reason === 'revoked' && r.xpDelta === -1)).toHaveLength(1);
    });

    it('deleting a root experience comment returns revoked entries for the author\'s cascaded replies only (P0-09)', async () => {
      const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
      const author = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const other = await seedUser({ firebaseUid: 'firebase-user-3' });
      const experience = await seedPublishedExperience(creator.id);
      const authorAuth = bearerFor(author.firebaseUid, author.email);
      const otherAuth = bearerFor(other.firebaseUid, other.email);

      const rootId = await createComment(authorAuth, experience.id, 'Root');
      const reply = async (auth: string, content: string): Promise<string> => {
        const res = await request(app)
          .post(`/experiences/${experience.id}/comments`)
          .set('Authorization', auth)
          .send({ content, parentId: rootId });
        expect(res.status).toBe(201);
        return res.body.data.comment.id as string;
      };
      const ownReplyId = await reply(authorAuth, 'Own reply');
      const foreignReplyId = await reply(otherAuth, 'Third-party reply');
      expect(await userXp(author.id)).toBe(2);

      const del = await request(app)
        .delete(`/experience-comments/${rootId}`)
        .set('Authorization', authorAuth);

      expect(del.status).toBe(200);
      expect(del.body.data.id).toBe(rootId);
      expect(del.body.data.rewards).toHaveLength(2);
      expect(del.body.data.rewards).toEqual(
        expect.arrayContaining([
          { source: `EXPERIENCE_COMMENT_XP:${rootId}`, reason: 'revoked', coinsDelta: 0, xpDelta: -1 },
          { source: `EXPERIENCE_COMMENT_XP:${ownReplyId}`, reason: 'revoked', coinsDelta: 0, xpDelta: -1 },
        ])
      );
      expect(JSON.stringify(del.body.data.rewards)).not.toContain(foreignReplyId);
      expect(await userXp(author.id)).toBe(0);
      expect(await userXp(other.id)).toBe(1);
      expect((await ledgerFor(other.id, `EXPERIENCE_COMMENT_XP:${foreignReplyId}`)).netXp).toBe(1);
    });

    it('repeated experience comment create→delete cycles cannot accumulate net positive XP', async () => {
      const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
      const commenter = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const experience = await seedPublishedExperience(creator.id);
      const auth = bearerFor(commenter.firebaseUid, commenter.email);
      const cycles = 4;
      const sources: string[] = [];

      for (let i = 0; i < cycles; i += 1) {
        const commentId = await createComment(auth, experience.id, `Cycle ${i}`);
        sources.push(`EXPERIENCE_COMMENT_XP:${commentId}`);
        const del = await request(app)
          .delete(`/experience-comments/${commentId}`)
          .set('Authorization', auth);
        expect(del.status).toBe(200);
      }

      expect(await prisma.experienceComment.count({ where: { userId: commenter.id } })).toBe(0);
      expect(await commentCount(experience.id)).toBe(0);
      expect(await userXp(commenter.id)).toBe(0);

      const allRows = await prisma.rewardLedger.findMany({
        where: { userId: commenter.id, source: { startsWith: 'EXPERIENCE_COMMENT_XP:' } },
      });
      expect(allRows.filter((r) => r.xpDelta > 0)).toHaveLength(cycles);
      expect(allRows.reduce((sum, r) => sum + r.xpDelta, 0)).toBe(0);
      for (const source of sources) {
        expect((await ledgerFor(commenter.id, source)).netXp).toBe(0);
      }
    });
  });
});

describe('experience comment cursor pagination under tied createdAt', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  async function walk(url: string): Promise<string[]> {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 20; guard += 1) {
      const res = await request(app)
        .get(url)
        .query({ limit: 2, ...(cursor ? { cursor } : {}) });
      expect(res.status).toBe(200);
      seen.push(...(res.body.data as Array<{ id: string }>).map((c) => c.id));
      cursor = res.body.meta.nextCursor ?? undefined;
      if (!cursor) break;
    }
    return seen;
  }

  it('walks top-level comments and replies without duplicates or skips', async () => {
    const author = await seedUser({ firebaseUid: TEST_UIDS.user });
    const experience = await seedPublishedExperience(author.id);
    const sameInstant = new Date('2026-03-01T00:00:00.000Z');

    await prisma.experienceComment.createMany({
      data: Array.from({ length: 7 }, (_, i) => ({
        userId: author.id,
        experienceId: experience.id,
        content: `Tied ${i}`,
        createdAt: sameInstant,
      })),
    });
    const root = await prisma.experienceComment.findFirstOrThrow({
      where: { experienceId: experience.id, parentId: null },
    });
    await prisma.experienceComment.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({
        userId: author.id,
        experienceId: experience.id,
        parentId: root.id,
        content: `Tied reply ${i}`,
        createdAt: sameInstant,
      })),
    });

    const topLevel = await walk(`/experiences/${experience.id}/comments`);
    expect(topLevel).toHaveLength(7);
    expect(new Set(topLevel).size).toBe(7);

    const replies = await walk(`/experience-comments/${root.id}/replies`);
    expect(replies).toHaveLength(5);
    expect(new Set(replies).size).toBe(5);
  });
});

const HIDDEN_STATUSES = ['draft', 'archived'] as const;

function createPayload(overrides: Record<string, unknown> = {}) {
  return {
    title: 'Evento Teste',
    description: 'Descrição do evento.',
    coverUrl: COVER_URL,
    venue: 'Praça',
    startsAt: '2026-12-10T20:00:00.000Z',
    ...overrides,
  };
}

describe('experiences visibility (M7 / Stage B3)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('public list/detail xpReward prefers max active QR reward and falls back without QR', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    const withQr = await seedExperienceWithStatus(creator.id, {
      slug: 'evento-com-qr',
      title: 'Com QR',
      xpReward: 50,
    });
    const withoutQr = await seedExperienceWithStatus(creator.id, {
      slug: 'evento-sem-qr',
      title: 'Sem QR',
      xpReward: 40,
    });
    await seedQrCode({
      experienceId: withQr.id,
      code: 'expqrlow0000001',
      xpReward: 20,
    });
    await seedQrCode({
      experienceId: withQr.id,
      code: 'expqrhigh000001',
      xpReward: 35,
    });
    await seedQrCode({
      experienceId: withQr.id,
      code: 'expqrexpired0001',
      xpReward: 99,
      expiresAt: new Date(Date.now() - 1000),
    });

    const list = await request(app).get('/experiences');
    expect(list.status).toBe(200);
    const items = list.body.data as Array<{ slug: string; xpReward: number }>;
    expect(items.find((i) => i.slug === 'evento-com-qr')?.xpReward).toBe(35);
    expect(items.find((i) => i.slug === 'evento-sem-qr')?.xpReward).toBe(40);

    const detailWithQr = await request(app).get('/experiences/evento-com-qr');
    expect(detailWithQr.status).toBe(200);
    expect(detailWithQr.body.data.xpReward).toBe(35);

    const detailWithoutQr = await request(app).get('/experiences/evento-sem-qr');
    expect(detailWithoutQr.status).toBe(200);
    expect(detailWithoutQr.body.data.xpReward).toBe(40);
  });

  it('GET /experiences/:slug returns check-in metadata and personalized cache headers (zero writes)', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    const visitor = await seedUser({ firebaseUid: TEST_UIDS.user2, email: 'visitor@test.com' });
    const other = await seedUser({ firebaseUid: TEST_UIDS.admin, email: 'other@test.com' });
    const experience = await seedExperienceWithStatus(creator.id, {
      slug: 'checkin-meta',
      title: 'Check-in Meta',
      xpReward: 10,
    });
    const qr = await seedQrCode({
      experienceId: experience.id,
      code: 'checkinmeta00001',
      xpReward: 30,
      coinReward: 12,
    });

    const scansBefore = await prisma.qrCodeScan.count();

    const anon = await request(app).get('/experiences/checkin-meta');
    expect(anon.status).toBe(200);
    expect(anon.body.data).toMatchObject({
      hasActiveQrCode: true,
      activeQrCoinReward: 12,
      checkedInToday: false,
      xpReward: 30,
    });
    expect(anon.headers['cache-control']).toMatch(/public/);

    const visitorAuth = bearerFor(visitor.firebaseUid, visitor.email);
    const beforeScan = await request(app)
      .get('/experiences/checkin-meta')
      .set('Authorization', visitorAuth);
    expect(beforeScan.status).toBe(200);
    expect(beforeScan.body.data.checkedInToday).toBe(false);
    expect(beforeScan.headers['cache-control']).toBe('private, no-store');
    expect(beforeScan.headers['vary']).toMatch(/Authorization/i);

    const scan = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', visitorAuth)
      .send({ code: qr.code });
    expect(scan.status).toBe(200);
    expect(scan.body.data.status).toBe('granted');
    expect(scan.body.data.scanDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(scan.body.data.xpGranted).toBe(30);
    expect(scan.body.data.coinsGranted).toBe(12);
    expect(scan.body.data.experience.venue).toBeTruthy();

    const afterScan = await request(app)
      .get('/experiences/checkin-meta')
      .set('Authorization', visitorAuth);
    expect(afterScan.status).toBe(200);
    expect(afterScan.body.data.checkedInToday).toBe(true);
    expect(afterScan.headers['cache-control']).toBe('private, no-store');

    const otherAuth = bearerFor(other.firebaseUid, other.email);
    const otherView = await request(app)
      .get('/experiences/checkin-meta')
      .set('Authorization', otherAuth);
    expect(otherView.status).toBe(200);
    expect(otherView.body.data.checkedInToday).toBe(false);

    const noQr = await seedExperienceWithStatus(creator.id, {
      slug: 'sem-qr-checkin',
      title: 'Sem QR',
    });
    const noQrRes = await request(app).get(`/experiences/${noQr.slug}`);
    expect(noQrRes.status).toBe(200);
    expect(noQrRes.body.data).toMatchObject({
      hasActiveQrCode: false,
      activeQrCoinReward: 0,
      checkedInToday: false,
    });

    // GET detail must never create scans or mutate ledger-related tables.
    expect(await prisma.qrCodeScan.count()).toBe(scansBefore + 1);
  });

  it('omits draft and archived experiences from GET /experiences and the featured list', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    const published = await seedExperienceWithStatus(creator.id, {
      slug: 'publicado',
      title: 'Publicado',
    });
    const draft = await seedExperienceWithStatus(creator.id, {
      slug: 'rascunho',
      title: 'Rascunho',
      status: 'draft',
    });
    const archived = await seedExperienceWithStatus(creator.id, {
      slug: 'arquivado',
      title: 'Arquivado',
      status: 'archived',
    });
    await prisma.experience.updateMany({
      where: { id: { in: [published.id, draft.id, archived.id] } },
      data: { featured: true },
    });

    const list = await request(app).get('/experiences');
    expect(list.status).toBe(200);
    const listedIds = (list.body.data as Array<{ id: string }>).map((e) => e.id);
    expect(listedIds).toEqual([published.id]);

    const featured = await request(app).get('/experiences').query({ featured: 'true' });
    expect(featured.status).toBe(200);
    expect((featured.body.data as Array<{ id: string }>).map((e) => e.id)).toEqual([
      published.id,
    ]);

    const search = await request(app).get('/experiences').query({ q: 'a' });
    expect(search.status).toBe(200);
    const searchedIds = (search.body.data as Array<{ id: string }>).map((e) => e.id);
    expect(searchedIds).not.toContain(draft.id);
    expect(searchedIds).not.toContain(archived.id);
  });

  it.each(HIDDEN_STATUSES)(
    'returns 404 on GET /experiences/:slug for a %s experience (anonymous and its own creator)',
    async (status) => {
      const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
      await seedExperienceWithStatus(creator.id, { slug: `evento-${status}`, status });

      const anon = await request(app).get(`/experiences/evento-${status}`);
      expect(anon.status).toBe(404);
      expect(anon.body.error).toBe('NOT_FOUND');

      const asCreator = await request(app)
        .get(`/experiences/evento-${status}`)
        .set('Authorization', bearerFor(creator.firebaseUid, creator.email));
      expect(asCreator.status).toBe(404);
    }
  );

  it.each(HIDDEN_STATUSES)(
    'returns 404 on GET /experiences/:id/comments for a %s experience',
    async (status) => {
      const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
      const experience = await seedExperienceWithStatus(creator.id, { status });

      const res = await request(app).get(`/experiences/${experience.id}/comments`);
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
    }
  );

  describe.each(HIDDEN_STATUSES)('like / share / comment on a %s experience', (status) => {
    const actions: Array<[label: string, path: (id: string) => string, body: object]> = [
      ['like', (id) => `/experiences/${id}/like`, {}],
      ['share', (id) => `/experiences/${id}/share`, {}],
      ['comment', (id) => `/experiences/${id}/comments`, { content: 'Olá!' }],
    ];

    it.each(actions)(
      `returns 404 on %s with zero XP / ledger / counter side effects (${status})`,
      async (_label, path, body) => {
        const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
        const actor = await seedUser({ firebaseUid: TEST_UIDS.user2 });
        const experience = await seedExperienceWithStatus(creator.id, { status });

        const res = await request(app)
          .post(path(experience.id))
          .set('Authorization', bearerFor(actor.firebaseUid, actor.email))
          .send(body);

        expect(res.status).toBe(404);
        expect(res.body.error).toBe('NOT_FOUND');

        expect(await prisma.experienceLike.count()).toBe(0);
        expect(await prisma.experienceShare.count()).toBe(0);
        expect(await prisma.experienceComment.count()).toBe(0);
        expect(await prisma.rewardLedger.count()).toBe(0);

        const refreshedActor = await prisma.user.findUniqueOrThrow({ where: { id: actor.id } });
        expect(refreshedActor.xp).toBe(0);
        expect(refreshedActor.coins).toBe(0);

        const refreshedExperience = await prisma.experience.findUniqueOrThrow({
          where: { id: experience.id },
        });
        expect(refreshedExperience.likeCount).toBe(0);
        expect(refreshedExperience.shareCount).toBe(0);
        expect(refreshedExperience.commentCount).toBe(0);
      }
    );
  });

  it('restores like/share/comment once the same experience is published again', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    const actor = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedExperienceWithStatus(creator.id, { status: 'draft' });
    const auth = bearerFor(actor.firebaseUid, actor.email);

    const blocked = await request(app).post(`/experiences/${experience.id}/like`).set('Authorization', auth).send({});
    expect(blocked.status).toBe(404);

    await prisma.experience.update({ where: { id: experience.id }, data: { status: 'published' } });

    const allowed = await request(app).post(`/experiences/${experience.id}/like`).set('Authorization', auth).send({});
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.liked).toBe(true);
  });
});

describe('experience slug collisions (M7 / Stage B3)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  async function createAs(auth: string, title: string) {
    return request(app).post('/experiences').set('Authorization', auth).send(createPayload({ title }));
  }

  it('appends -1 then -2 for repeated titles', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    await enableCreateExperiences(creator.id);
    const auth = bearerFor(creator.firebaseUid, creator.email);

    const first = await createAs(auth, 'Festa Junina');
    const second = await createAs(auth, 'Festa Junina');
    const third = await createAs(auth, 'Festa Junina');

    expect([first.status, second.status, third.status]).toEqual([201, 201, 201]);
    expect(first.body.data.slug).toBe('festa-junina');
    expect(second.body.data.slug).toBe('festa-junina-1');
    expect(third.body.data.slug).toBe('festa-junina-2');

    const slugs = (await prisma.experience.findMany({ select: { slug: true } })).map((e) => e.slug);
    expect(new Set(slugs).size).toBe(3);
  });

  it('treats titles that normalize to the same slug as a collision (accents/case/punctuation)', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    await enableCreateExperiences(creator.id);
    const auth = bearerFor(creator.firebaseUid, creator.email);

    const first = await createAs(auth, 'Festa da Praça');
    const second = await createAs(auth, 'FESTA da praca!!');

    expect(first.body.data.slug).toBe('festa-da-praca');
    expect(second.body.data.slug).toBe('festa-da-praca-1');
  });

  it('skips suffixes that are already taken (existing -1 → new one gets -2)', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    await enableCreateExperiences(creator.id);
    await seedExperienceWithStatus(creator.id, { slug: 'show', title: 'Show' });
    await seedExperienceWithStatus(creator.id, { slug: 'show-1', title: 'Show 1' });
    const auth = bearerFor(creator.firebaseUid, creator.email);

    const res = await createAs(auth, 'Show');

    expect(res.status).toBe(201);
    expect(res.body.data.slug).toBe('show-2');
  });

  it('collides with a draft experience slug too (slug uniqueness is global)', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    await enableCreateExperiences(creator.id);
    await seedExperienceWithStatus(creator.id, { slug: 'oculto', title: 'Oculto', status: 'draft' });
    const auth = bearerFor(creator.firebaseUid, creator.email);

    const res = await createAs(auth, 'Oculto');

    expect(res.status).toBe(201);
    expect(res.body.data.slug).toBe('oculto-1');
  });
});

describe('experience admin-only fields for non-admin creators (M7 / Stage B3)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  /**
   * Accepted safe outcomes: reject (400/403, nothing persisted) OR accept the request but
   * force defaults (featured=false, isAd=false, xpReward=0). Anything else is a privilege leak.
   */
  async function expectCreateIgnoredOrRejected(
    field: 'featured' | 'isAd' | 'xpReward',
    value: boolean | number
  ) {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    await enableCreateExperiences(creator.id);

    const res = await request(app)
      .post('/experiences')
      .set('Authorization', bearerFor(creator.firebaseUid, creator.email))
      .send(createPayload({ [field]: value }));

    if (res.status === 400 || res.status === 403) {
      expect(await prisma.experience.count()).toBe(0);
      return;
    }
    expect(res.status).toBe(201);
    const stored = await prisma.experience.findUniqueOrThrow({ where: { id: res.body.data.id } });
    expect(stored.featured).toBe(false);
    expect(stored.isAd).toBe(false);
    expect(stored.xpReward).toBe(0);
    expect(res.body.data.featured).toBe(false);
    expect(res.body.data.isAd).toBe(false);
    expect(res.body.data.xpReward).toBe(0);
  }

  async function expectPatchIgnoredOrRejected(
    field: 'featured' | 'isAd' | 'xpReward',
    value: boolean | number
  ) {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    await enableCreateExperiences(creator.id);
    const experience = await seedExperienceWithStatus(creator.id, { xpReward: 0 });

    const res = await request(app)
      .patch(`/experiences/${experience.id}`)
      .set('Authorization', bearerFor(creator.firebaseUid, creator.email))
      .send({ [field]: value });

    const stored = await prisma.experience.findUniqueOrThrow({ where: { id: experience.id } });
    if (res.status === 400 || res.status === 403) {
      // Rejected: row must be untouched.
    } else {
      expect(res.status).toBe(200);
      expect(res.body.data.featured).toBe(false);
      expect(res.body.data.isAd).toBe(false);
      expect(res.body.data.xpReward).toBe(0);
    }
    expect(stored.featured).toBe(false);
    expect(stored.isAd).toBe(false);
    expect(stored.xpReward).toBe(0);
  }

  const cases = [
    ['featured', true],
    ['isAd', true],
    ['xpReward', 999],
  ] as const;

  for (const [field, value] of cases) {
    it(
      `POST /experiences by a non-admin creator cannot persist ${field}=${value}`,
      async () => {
        await expectCreateIgnoredOrRejected(field, value);
      }
    );

    it(
      `PATCH /experiences/:id by a non-admin owner cannot persist ${field}=${value}`,
      async () => {
        await expectPatchIgnoredOrRejected(field, value);
      }
    );
  }

  it('still lets a non-admin creator create and edit ordinary fields (no over-blocking)', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    await enableCreateExperiences(creator.id);
    const auth = bearerFor(creator.firebaseUid, creator.email);

    const created = await request(app).post('/experiences').set('Authorization', auth).send(createPayload());
    expect(created.status).toBe(201);
    expect(created.body.data.featured).toBe(false);
    expect(created.body.data.isAd).toBe(false);
    expect(created.body.data.xpReward).toBe(0);

    const patched = await request(app)
      .patch(`/experiences/${created.body.data.id}`)
      .set('Authorization', auth)
      .send({ description: 'Nova descrição' });
    expect(patched.status).toBe(200);
    expect(patched.body.data.description).toBe('Nova descrição');
  });

  it('lets an admin creator set featured / isAd / xpReward on create and patch (positive control)', async () => {
    const admin = await seedAdminUser();
    await enableCreateExperiences(admin.id);
    const auth = bearerFor(admin.firebaseUid, admin.email);

    const created = await request(app)
      .post('/experiences')
      .set('Authorization', auth)
      .send(createPayload({ featured: true, isAd: true, xpReward: 120 }));
    expect(created.status).toBe(201);
    const stored = await prisma.experience.findUniqueOrThrow({ where: { id: created.body.data.id } });
    expect(stored.featured).toBe(true);
    expect(stored.isAd).toBe(true);
    expect(stored.xpReward).toBe(120);

    const patched = await request(app)
      .patch(`/experiences/${created.body.data.id}`)
      .set('Authorization', auth)
      .send({ featured: false, isAd: false, xpReward: 7 });
    expect(patched.status).toBe(200);
    const after = await prisma.experience.findUniqueOrThrow({ where: { id: created.body.data.id } });
    expect(after.featured).toBe(false);
    expect(after.isAd).toBe(false);
    expect(after.xpReward).toBe(7);
  });
});
