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
});
