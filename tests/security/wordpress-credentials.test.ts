import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { encryptWordpressPassword } from '../../src/helpers/wordpressCredentials.helper';
import { prisma } from '../../src/lib/prisma';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedAdminUser, seedUser, TEST_UIDS } from '../helpers/seed';

const PLAIN_PASSWORD = 'WpPlainSecret-42!';
const WP_USERNAME = 'wp-creator';
const WP_ID = 4242;
const LOGIN_URL = 'https://wp.test.local/wp-login.php';

async function seedUserWithWordpressCreds(opts?: { firebaseUid?: string; email?: string }) {
  const user = await seedUser({
    firebaseUid: opts?.firebaseUid ?? TEST_UIDS.user,
    email: opts?.email,
    name: 'WP Linked User',
  });

  return prisma.user.update({
    where: { id: user.id },
    data: {
      wordpressId: WP_ID,
      wordpressUsername: WP_USERNAME,
      wordpressPasswordEnc: encryptWordpressPassword(PLAIN_PASSWORD),
    },
  });
}

function assertNoWordpressSecrets(payload: unknown) {
  const json = JSON.stringify(payload);
  expect(json).not.toContain(PLAIN_PASSWORD);
  expect(json).not.toMatch(/wordpressPasswordEnc|wordpressPassword|wordpressUsername|wordpressId/i);
}

describe('admin WordPress credential access control (M7)', () => {
  const app = getTestApp();
  const previousLoginUrl = process.env.ENV_WORDPRESS_LOGIN_URL;

  beforeEach(async () => {
    await resetAppTables();
    process.env.ENV_WORDPRESS_LOGIN_URL = LOGIN_URL;
  });

  afterAll(async () => {
    if (previousLoginUrl === undefined) {
      delete process.env.ENV_WORDPRESS_LOGIN_URL;
    } else {
      process.env.ENV_WORDPRESS_LOGIN_URL = previousLoginUrl;
    }
    await disconnectPrisma();
  });

  it('returns 401 without auth on wordpress-access list', async () => {
    const res = await request(app).get('/admin/users/wordpress-access');
    expect(res.status).toBe(401);
  });

  it('returns 403 for registered non-admin on list and detail', async () => {
    const subject = await seedUserWithWordpressCreds();
    const nonAdmin = await seedUser({
      firebaseUid: TEST_UIDS.user2,
      email: 'nonadmin@test.local',
    });
    const auth = bearerFor(nonAdmin.firebaseUid, nonAdmin.email);

    const list = await request(app)
      .get('/admin/users/wordpress-access')
      .set('Authorization', auth);
    expect(list.status).toBe(403);
    expect(list.body.error).toBe('FORBIDDEN');
    expect(list.body.message).toMatch(/Admin role required/i);
    assertNoWordpressSecrets(list.body);

    const detail = await request(app)
      .get(`/admin/users/${subject.id}/wordpress-access`)
      .set('Authorization', auth);
    expect(detail.status).toBe(403);
    expect(detail.body.error).toBe('FORBIDDEN');
    assertNoWordpressSecrets(detail.body);
  });

  it('allows admin to read plaintext WordPress password on list and detail', async () => {
    const subject = await seedUserWithWordpressCreds();
    const admin = await seedAdminUser();
    const auth = bearerFor(admin.firebaseUid, admin.email);

    const list = await request(app)
      .get('/admin/users/wordpress-access')
      .set('Authorization', auth);

    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.data)).toBe(true);
    const listed = list.body.data.find((item: { userId: string }) => item.userId === subject.id);
    expect(listed).toBeDefined();
    expect(listed.wordpressId).toBe(WP_ID);
    expect(listed.wordpressUsername).toBe(WP_USERNAME);
    expect(listed.wordpressPassword).toBe(PLAIN_PASSWORD);
    expect(listed.credentialsStatus).toBe('ready');
    expect(listed.wordpressLoginUrl).toBe(LOGIN_URL);
    expect(listed).not.toHaveProperty('wordpressPasswordEnc');

    const detail = await request(app)
      .get(`/admin/users/${subject.id}/wordpress-access`)
      .set('Authorization', auth);

    expect(detail.status).toBe(200);
    expect(detail.body.data.userId).toBe(subject.id);
    expect(detail.body.data.wordpressPassword).toBe(PLAIN_PASSWORD);
    expect(detail.body.data.wordpressUsername).toBe(WP_USERNAME);
    expect(detail.body.data.wordpressId).toBe(WP_ID);
    expect(detail.body.data.credentialsStatus).toBe('ready');
    expect(detail.body.data).not.toHaveProperty('wordpressPasswordEnc');
  });

  // The exhaustive corruption matrix lives in integration/admin-wordpress-access.test.ts; this is the
  // security-facing regression for the two cases the crypto layer must reject: a flipped AES-GCM auth
  // tag and a payload sealed with another key.
  it('reports credentialsStatus "missing" and leaks neither plaintext nor ciphertext when the stored secret is tampered or sealed with another key', async () => {
    const admin = await seedAdminUser();
    const adminAuth = bearerFor(admin.firebaseUid, admin.email);

    const [iv, tag, data] = encryptWordpressPassword(PLAIN_PASSWORD).split(':');
    const flippedTag = Buffer.from(tag!, 'base64');
    flippedTag[0] ^= 0xff;
    const tamperedTag = [iv, flippedTag.toString('base64'), data].join(':');

    const previousKey = process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY;
    let sealedWithOtherKey: string;
    try {
      process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = 'f'.repeat(64);
      sealedWithOtherKey = encryptWordpressPassword(PLAIN_PASSWORD);
    } finally {
      process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = previousKey;
    }

    const cases: Array<[string, string, string]> = [
      ['tampered auth tag', TEST_UIDS.user, tamperedTag],
      ['wrong key', TEST_UIDS.user2, sealedWithOtherKey],
    ];

    for (const [index, [label, firebaseUid, enc]] of cases.entries()) {
      const subject = await seedUser({ firebaseUid, name: `Unreadable ${label}` });
      await prisma.user.update({
        where: { id: subject.id },
        data: { wordpressId: WP_ID + 100 + index, wordpressUsername: `unreadable-${firebaseUid}`, wordpressPasswordEnc: enc },
      });

      const list = await request(app)
        .get('/admin/users/wordpress-access')
        .query({ q: `unreadable-${firebaseUid}` })
        .set('Authorization', adminAuth);
      expect(list.status, label).toBe(200);
      expect(list.body.data, label).toHaveLength(1);
      expect(list.body.data[0], label).toMatchObject({
        userId: subject.id,
        wordpressPassword: null,
        credentialsStatus: 'missing',
      });
      expect(JSON.stringify(list.body), label).not.toContain(PLAIN_PASSWORD);
      expect(JSON.stringify(list.body), label).not.toContain(enc);

      const detail = await request(app)
        .get(`/admin/users/${subject.id}/wordpress-access`)
        .set('Authorization', adminAuth);
      expect(detail.status, label).toBe(200);
      expect(detail.body.data, label).toMatchObject({ wordpressPassword: null, credentialsStatus: 'missing' });
      expect(detail.body.data, label).not.toHaveProperty('wordpressPasswordEnc');
      expect(JSON.stringify(detail.body), label).not.toContain(enc);

      // The unreadable ciphertext is never modified/"repaired" by a read.
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: subject.id } });
      expect(stored.wordpressPasswordEnc, label).toBe(enc);
    }
  });

  it('never exposes WordPress credentials on public user endpoints', async () => {
    const subject = await seedUserWithWordpressCreds();
    const auth = bearerFor(subject.firebaseUid, subject.email);

    const me = await request(app).get('/user/me').set('Authorization', auth);
    expect(me.status).toBe(200);
    expect(me.body.data.user.id).toBe(subject.id);
    expect(me.body.data.user.email).toBe(subject.email);
    assertNoWordpressSecrets(me.body);

    const patched = await request(app)
      .patch('/user/me')
      .set('Authorization', auth)
      .send({ name: 'Updated Name' });
    expect(patched.status).toBe(200);
    expect(patched.body.data.id).toBe(subject.id);
    expect(patched.body.data.name).toBe('Updated Name');
    assertNoWordpressSecrets(patched.body);

    // Encrypted secret remains only in DB — never echoed on public APIs.
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: subject.id } });
    expect(stored.wordpressPasswordEnc).toBeTruthy();
    expect(stored.wordpressPasswordEnc).not.toBe(PLAIN_PASSWORD);
  });
});
