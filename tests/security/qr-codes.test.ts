import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import {
  bearerFor,
  seedAdminUser,
  seedPublishedExperience,
  seedQrCode,
  seedUser,
  TEST_UIDS,
} from '../helpers/seed';

describe('qr-codes authorization', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('GET /admin/qr-codes returns 401 without auth', async () => {
    const res = await request(app).get('/admin/qr-codes');
    expect(res.status).toBe(401);
  });

  it('GET /admin/qr-codes returns 403 for registered non-admin', async () => {
    const user = await seedUser({ firebaseUid: TEST_UIDS.user });
    const res = await request(app)
      .get('/admin/qr-codes')
      .set('Authorization', bearerFor(user.firebaseUid, user.email));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN');
  });

  it('allows admin CRUD on /admin/qr-codes', async () => {
    const admin = await seedAdminUser();
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(creator.id);
    const auth = bearerFor(admin.firebaseUid, admin.email);

    const list = await request(app).get('/admin/qr-codes').set('Authorization', auth);
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.data)).toBe(true);

    const expiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const created = await request(app)
      .post('/admin/qr-codes')
      .set('Authorization', auth)
      .send({
        experienceId: experience.id,
        label: 'Entrada principal',
        xpReward: 40,
        coinReward: 5,
        expiresAt,
      });
    expect(created.status).toBe(201);
    expect(created.body.data.id).toBeTruthy();
    expect(created.body.data.code).toMatch(/^[a-f0-9]{32}$/);
    expect(created.body.data.status).toBe('active');

    const id = created.body.data.id as string;
    const get = await request(app).get(`/admin/qr-codes/${id}`).set('Authorization', auth);
    expect(get.status).toBe(200);
    expect(get.body.data.label).toBe('Entrada principal');

    const patched = await request(app)
      .patch(`/admin/qr-codes/${id}`)
      .set('Authorization', auth)
      .send({ label: 'Entrada renovada' });
    expect(patched.status).toBe(200);
    expect(patched.body.data.label).toBe('Entrada renovada');

    const revoked = await request(app)
      .delete(`/admin/qr-codes/${id}`)
      .set('Authorization', auth);
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.status).toBe('revoked');
    expect(revoked.body.data.revokedAt).toBeTruthy();
  });

  it('POST /qr-codes/scan returns 401 without auth', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(creator.id);
    const qr = await seedQrCode({ experienceId: experience.id, code: 'abc123scan401' });

    const res = await request(app).post('/qr-codes/scan').send({ code: qr.code });
    expect(res.status).toBe(401);
  });
});
