import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { brazilTodayYyyyMmDd } from '../../src/lib/brTime';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import {
  bearerFor,
  seedAdminUser,
  seedMission,
  seedPublishedExperience,
  seedQrCode,
  seedUser,
  TEST_UIDS,
} from '../helpers/seed';

function tomorrowIso(): string {
  return new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
}

function shiftYyyyMmDd(ymd: string, dayDelta: number): string {
  const [y, m, d] = ymd.split('-').map((p) => Number(p.trim()));
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + dayDelta);
  return dt.toISOString().slice(0, 10);
}

describe('qr-codes API', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('admin create rejects past expiresAt and missing experience', async () => {
    const admin = await seedAdminUser();
    const auth = bearerFor(admin.firebaseUid, admin.email);

    const past = await request(app)
      .post('/admin/qr-codes')
      .set('Authorization', auth)
      .send({
        experienceId: 'missing',
        label: 'X',
        xpReward: 10,
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
    expect(past.status).toBe(400);

    const missing = await request(app)
      .post('/admin/qr-codes')
      .set('Authorization', auth)
      .send({
        experienceId: '00000000-0000-0000-0000-000000000000',
        label: 'X',
        xpReward: 10,
        expiresAt: tomorrowIso(),
      });
    expect(missing.status).toBe(404);
  });

  it('admin renew reactivates expired QR; revoke blocks updates', async () => {
    const admin = await seedAdminUser();
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    const experience = await seedPublishedExperience(creator.id);
    const qr = await seedQrCode({
      experienceId: experience.id,
      expiresAt: new Date(Date.now() - 60_000),
    });
    const auth = bearerFor(admin.firebaseUid, admin.email);

    const before = await request(app)
      .get(`/admin/qr-codes/${qr.id}`)
      .set('Authorization', auth);
    expect(before.status).toBe(200);
    expect(before.body.data.status).toBe('expired');

    const renewed = await request(app)
      .patch(`/admin/qr-codes/${qr.id}`)
      .set('Authorization', auth)
      .send({ expiresAt: tomorrowIso() });
    expect(renewed.status).toBe(200);
    expect(renewed.body.data.status).toBe('active');
    expect(renewed.body.data.code).toBe(qr.code);

    const revoked = await request(app)
      .delete(`/admin/qr-codes/${qr.id}`)
      .set('Authorization', auth);
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.status).toBe('revoked');

    const updateRevoked = await request(app)
      .patch(`/admin/qr-codes/${qr.id}`)
      .set('Authorization', auth)
      .send({ label: 'Nope' });
    expect(updateRevoked.status).toBe(400);
  });

  it('GET /qr-codes/:code/preview returns public reward + experience for an active QR', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(creator.id, {
      slug: 'preview-event',
      title: 'Show Preview',
      xpReward: 999,
    });
    const qr = await seedQrCode({
      experienceId: experience.id,
      code: 'previewactive001',
      xpReward: 30,
      coinReward: 10,
    });

    const beforeScans = await prisma.qrCodeScan.count();
    const beforeLedger = await prisma.rewardLedger.count();
    const beforeUserXp = await prisma.user.aggregate({ _sum: { xp: true } });

    const res = await request(app).get(`/qr-codes/${qr.code}/preview`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    expect(res.body.data).toEqual({
      code: 'previewactive001',
      xpReward: 30,
      coinReward: 10,
      experience: {
        title: 'Show Preview',
        slug: 'preview-event',
        venue: 'Praça Central',
        coverImageUrl: 'https://example.com/experience-cover.jpg',
      },
    });
    expect(res.body.data).not.toHaveProperty('label');
    expect(res.body.data).not.toHaveProperty('revokedAt');
    expect(res.body.data).not.toHaveProperty('expiresAt');
    expect(res.body.data).not.toHaveProperty('experienceId');
    expect(res.body.data).not.toHaveProperty('scanCount');
    expect(res.body.data.experience).not.toHaveProperty('id');
    expect(res.body.data.experience).not.toHaveProperty('status');

    expect(await prisma.qrCodeScan.count()).toBe(beforeScans);
    expect(await prisma.rewardLedger.count()).toBe(beforeLedger);
    const afterUserXp = await prisma.user.aggregate({ _sum: { xp: true } });
    expect(afterUserXp._sum.xp).toBe(beforeUserXp._sum.xp);
  });

  it('GET /qr-codes/:code/preview returns 404 for inactive or missing codes', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const published = await seedPublishedExperience(creator.id, { slug: 'preview-pub' });
    const draft = await seedPublishedExperience(creator.id, {
      slug: 'preview-draft',
      status: 'draft',
    });

    const expired = await seedQrCode({
      experienceId: published.id,
      code: 'previewexpired01',
      expiresAt: new Date(Date.now() - 1000),
    });
    const revoked = await seedQrCode({
      experienceId: published.id,
      code: 'previewrevoked01',
      revokedAt: new Date(),
    });
    const draftQr = await seedQrCode({
      experienceId: draft.id,
      code: 'previewdraft0001',
    });

    for (const code of [expired.code, revoked.code, draftQr.code, 'does-not-exist-qr']) {
      const res = await request(app).get(`/qr-codes/${code}/preview`);
      expect(res.status, code).toBe(404);
      expect(res.body.error, code).toBe('NOT_FOUND');
    }
  });

  it('scan grants points once per day and redirects payload includes experience', async () => {
    const user = await seedUser({ firebaseUid: TEST_UIDS.user });
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(creator.id, { slug: 'show-na-praca' });
    const qr = await seedQrCode({
      experienceId: experience.id,
      xpReward: 50,
      coinReward: 3,
      code: 'scanonceaday001',
    });
    const auth = bearerFor(user.firebaseUid, user.email);

    const first = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', auth)
      .send({ code: qr.code });
    expect(first.status).toBe(200);
    expect(first.body.data.status).toBe('granted');
    expect(first.body.data.xpGranted).toBe(50);
    expect(first.body.data.coinsGranted).toBe(3);
    expect(first.body.data.experience.slug).toBe('show-na-praca');
    expect(first.body.data.rewards.some((r: { source: string }) => r.source.startsWith('QR_SCAN:'))).toBe(
      true
    );

    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.xp).toBe(50);
    expect(after.coins).toBe(3);

    const second = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', auth)
      .send({ code: qr.code });
    expect(second.status).toBe(200);
    expect(second.body.data.status).toBe('already_scanned_today');
    expect(
      second.body.data.rewards.filter((r: { source: string }) => r.source.startsWith('QR_SCAN:'))
    ).toHaveLength(0);

    const after2 = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after2.xp).toBe(50);
    expect(after2.coins).toBe(3);
  });

  it('scan grants again on a new Brazil calendar day', async () => {
    const user = await seedUser({ firebaseUid: TEST_UIDS.user });
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(creator.id);
    const qr = await seedQrCode({
      experienceId: experience.id,
      xpReward: 20,
      code: 'scandaytwo00001',
    });
    const yesterday = shiftYyyyMmDd(brazilTodayYyyyMmDd(), -1);

    await prisma.qrCodeScan.create({
      data: {
        qrCodeId: qr.id,
        userId: user.id,
        scanDay: yesterday,
        xpGranted: 20,
        coinsGranted: 0,
      },
    });
    await prisma.rewardLedger.create({
      data: {
        userId: user.id,
        source: `QR_SCAN:${qr.id}:${yesterday}`,
        reason: 'granted',
        xpDelta: 20,
        coinsDelta: 0,
      },
    });
    await prisma.user.update({
      where: { id: user.id },
      data: { xp: 20 },
    });

    const res = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', bearerFor(user.firebaseUid, user.email))
      .send({ code: qr.code });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('granted');

    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.xp).toBe(40);
  });

  it('rejects expired, revoked, missing and unpublished-event QR codes', async () => {
    const user = await seedUser({ firebaseUid: TEST_UIDS.user });
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const published = await seedPublishedExperience(creator.id, { slug: 'pub-event' });
    const draft = await seedPublishedExperience(creator.id, {
      slug: 'draft-event',
      status: 'draft',
    });
    const auth = bearerFor(user.firebaseUid, user.email);

    const expired = await seedQrCode({
      experienceId: published.id,
      code: 'expiredqr000001',
      expiresAt: new Date(Date.now() - 1000),
    });
    const revoked = await seedQrCode({
      experienceId: published.id,
      code: 'revokedqr000001',
      revokedAt: new Date(),
    });
    const draftQr = await seedQrCode({
      experienceId: draft.id,
      code: 'draftqr00000001',
    });

    const expiredRes = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', auth)
      .send({ code: expired.code });
    expect(expiredRes.status).toBe(404);
    expect(expiredRes.body.details?.reason).toBe('expired');

    const revokedRes = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', auth)
      .send({ code: revoked.code });
    expect(revokedRes.status).toBe(404);
    expect(revokedRes.body.details?.reason).toBe('invalid');

    const missingRes = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', auth)
      .send({ code: 'doesnotexist0001' });
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.details?.reason).toBe('invalid');

    const draftRes = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', auth)
      .send({ code: draftQr.code });
    expect(draftRes.status).toBe(404);
    expect(draftRes.body.details?.reason).toBe('invalid');
  });

  it('scan isolation: user A scan does not grant points to user B', async () => {
    const userA = await seedUser({ firebaseUid: TEST_UIDS.user });
    const userB = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(userA.id);
    const qr = await seedQrCode({
      experienceId: experience.id,
      xpReward: 15,
      code: 'isolationqr0001',
    });

    const a = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', bearerFor(userA.firebaseUid, userA.email))
      .send({ code: qr.code });
    expect(a.status).toBe(200);
    expect(a.body.data.status).toBe('granted');

    const b = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', bearerFor(userB.firebaseUid, userB.email))
      .send({ code: qr.code });
    expect(b.status).toBe(200);
    expect(b.body.data.status).toBe('granted');

    const aUser = await prisma.user.findUniqueOrThrow({ where: { id: userA.id } });
    const bUser = await prisma.user.findUniqueOrThrow({ where: { id: userB.id } });
    expect(aUser.xp).toBe(15);
    expect(bUser.xp).toBe(15);
  });

  it('completes mission based on total_qr_scans metric', async () => {
    const user = await seedUser({ firebaseUid: TEST_UIDS.user });
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(creator.id);
    const qr = await seedQrCode({
      experienceId: experience.id,
      xpReward: 10,
      code: 'missionqr000001',
    });
    await seedMission({
      key: 'checkin_1',
      title: 'Primeiro check-in',
      metricKey: 'total_qr_scans',
      target: 1,
      coinReward: 7,
      xpReward: 3,
    });

    const res = await request(app)
      .post('/qr-codes/scan')
      .set('Authorization', bearerFor(user.firebaseUid, user.email))
      .send({ code: qr.code });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('granted');

    const mission = (res.body.data.missions as Array<{ key: string; completed: boolean }>).find(
      (m) => m.key === 'checkin_1'
    );
    expect(mission?.completed).toBe(true);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    // 10 from QR + 3 from mission
    expect(after.xp).toBe(13);
    expect(after.coins).toBe(7);
  });

  it('exposes QR metrics in GET /admin/metrics', async () => {
    const admin = await seedAdminUser();
    const res = await request(app)
      .get('/admin/metrics')
      .set('Authorization', bearerFor(admin.firebaseUid, admin.email));
    expect(res.status).toBe(200);
    const keys = (res.body.data as Array<{ key: string }>).map((m) => m.key);
    expect(keys).toContain('total_qr_scans');
    expect(keys).toContain('distinct_qr_events');
    expect(keys).toContain('qr_scan_days_in_event');
  });

  describe('creator QR codes (canCreateQrCodes)', () => {
    async function seedQrCreator(uid = TEST_UIDS.user) {
      const user = await seedUser({ firebaseUid: uid });
      await prisma.user.update({
        where: { id: user.id },
        data: { canCreateQrCodes: true },
      });
      return prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    }

    it('creates QR on own experience with rewards and lists it in mine', async () => {
      const creator = await seedQrCreator();
      const experience = await seedPublishedExperience(creator.id, { title: 'Show próprio' });
      const auth = bearerFor(creator.firebaseUid, creator.email);

      const created = await request(app)
        .post('/qr-codes')
        .set('Authorization', auth)
        .send({
          experienceId: experience.id,
          label: 'Entrada VIP',
          xpReward: 40,
          coinReward: 8,
          expiresAt: tomorrowIso(),
        });
      expect(created.status).toBe(201);
      expect(created.body.data.label).toBe('Entrada VIP');
      expect(created.body.data.xpReward).toBe(40);
      expect(created.body.data.coinReward).toBe(8);
      expect(created.body.data.code).toMatch(/^[a-f0-9]{32}$/);

      const row = await prisma.qrCode.findUniqueOrThrow({ where: { id: created.body.data.id } });
      expect(row.createdByUserId).toBe(creator.id);

      const mine = await request(app).get('/qr-codes/mine').set('Authorization', auth);
      expect(mine.status).toBe(200);
      expect(mine.body.data).toHaveLength(1);
      expect(mine.body.data[0].id).toBe(created.body.data.id);
    });

    it('rejects create on someone else’s experience with 404 and zero rows', async () => {
      const owner = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const experience = await seedPublishedExperience(owner.id);
      const creator = await seedQrCreator(TEST_UIDS.user);
      const before = await prisma.qrCode.count();

      const res = await request(app)
        .post('/qr-codes')
        .set('Authorization', bearerFor(creator.firebaseUid, creator.email))
        .send({
          experienceId: experience.id,
          label: 'Hijack',
          xpReward: 99,
          expiresAt: tomorrowIso(),
        });
      expect(res.status).toBe(404);
      expect(await prisma.qrCode.count()).toBe(before);
    });

    it('GET /experiences/mine works with only canCreateQrCodes', async () => {
      const creator = await seedQrCreator();
      await seedPublishedExperience(creator.id, { title: 'Só QR' });

      const res = await request(app)
        .get('/experiences/mine')
        .set('Authorization', bearerFor(creator.firebaseUid, creator.email));
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].title).toBe('Só QR');
    });

    it('IDOR: PATCH/DELETE mine of another user returns 404 and leaves DB unchanged', async () => {
      const owner = await seedQrCreator(TEST_UIDS.user);
      const experience = await seedPublishedExperience(owner.id);
      const qr = await seedQrCode({
        experienceId: experience.id,
        createdByUserId: owner.id,
        label: 'Original',
        xpReward: 15,
      });

      const other = await seedQrCreator(TEST_UIDS.user2);
      const otherAuth = bearerFor(other.firebaseUid, other.email);

      const patch = await request(app)
        .patch(`/qr-codes/mine/${qr.id}`)
        .set('Authorization', otherAuth)
        .send({ label: 'Stolen' });
      expect(patch.status).toBe(404);

      const del = await request(app)
        .delete(`/qr-codes/mine/${qr.id}`)
        .set('Authorization', otherAuth);
      expect(del.status).toBe(404);

      const row = await prisma.qrCode.findUniqueOrThrow({ where: { id: qr.id } });
      expect(row.label).toBe('Original');
      expect(row.revokedAt).toBeNull();
    });

    it('owner can update and revoke own QR via mine routes', async () => {
      const creator = await seedQrCreator();
      const experience = await seedPublishedExperience(creator.id);
      const qr = await seedQrCode({
        experienceId: experience.id,
        createdByUserId: creator.id,
        label: 'Antes',
      });
      const auth = bearerFor(creator.firebaseUid, creator.email);

      const patched = await request(app)
        .patch(`/qr-codes/mine/${qr.id}`)
        .set('Authorization', auth)
        .send({ label: 'Depois', xpReward: 22, coinReward: 4 });
      expect(patched.status).toBe(200);
      expect(patched.body.data.label).toBe('Depois');
      expect(patched.body.data.xpReward).toBe(22);
      expect(patched.body.data.coinReward).toBe(4);

      const revoked = await request(app)
        .delete(`/qr-codes/mine/${qr.id}`)
        .set('Authorization', auth);
      expect(revoked.status).toBe(200);
      expect(revoked.body.data.status).toBe('revoked');
    });
  });
});
