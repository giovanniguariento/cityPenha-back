import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import request from 'supertest';
import {
  decryptWordpressPassword,
  encryptWordpressPassword,
  tryDecryptWordpressPassword,
} from '../../src/helpers/wordpressCredentials.helper';
import { prisma } from '../../src/lib/prisma';
import { wordpressService } from '../../src/services';
import { publishPressAuthorsService } from '../../src/services/publishPressAuthors.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import {
  bearerFor,
  seedAdminUser,
  seedPublishedExperience,
  seedUser,
  TEST_UIDS,
} from '../helpers/seed';
import { restoreWordpressMocks, stubCategory } from '../helpers/wordpressMock';

/**
 * M5 — WordPress access admin operations (Stage B6).
 *
 * `/admin/users/wordpress-access`, `/admin/users/:id/wordpress-access[/provision]` and the creator
 * permission toggles. WordPress REST / PublishPress are always mocked; the DB is real.
 */

const LOGIN_URL = 'https://wp.test.local/wp-login.php';
const OLD_PASSWORD = 'OldWpPassword-123!';
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
const ADMIN_ENV = {
  ENV_API_WORDPRESS_ADMIN_USER: 'wp-admin-test',
  ENV_API_WORDPRESS_ADMIN_PASSWORD: 'app-password-test',
} as const;
const ADMIN_AUTH = { username: 'wp-admin-test', password: 'app-password-test' };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySpy = MockInstance<(...args: any[]) => any>;

let wpIdSeq = 8000;

/** Seeds an app user that already has a WordPress link (and optionally credentials). */
async function seedLinkedUser(opts: {
  firebaseUid: string;
  email?: string;
  name?: string;
  wordpressId?: number | null;
  wordpressUsername?: string | null;
  password?: string | null;
  wordpressPasswordEnc?: string | null;
  canCreatePosts?: boolean;
  canCreateExperiences?: boolean;
  canCreateQrCodes?: boolean;
  createdAt?: Date;
}) {
  const user = await seedUser({ firebaseUid: opts.firebaseUid, email: opts.email, name: opts.name });
  const wordpressId = opts.wordpressId === undefined ? ++wpIdSeq : opts.wordpressId;
  return prisma.user.update({
    where: { id: user.id },
    data: {
      wordpressId,
      wordpressUsername: opts.wordpressUsername === undefined ? `wp_${user.firebaseUid}` : opts.wordpressUsername,
      wordpressPasswordEnc:
        opts.wordpressPasswordEnc !== undefined
          ? opts.wordpressPasswordEnc
          : opts.password === null
            ? null
            : encryptWordpressPassword(opts.password ?? OLD_PASSWORD),
      // Avoids the signup-photo lookup (`resolveSignupProfilePhoto`) during provisioning.
      photoUrl: 'https://cdn.example.com/avatar.jpg',
      canCreatePosts: opts.canCreatePosts ?? false,
      canCreateExperiences: opts.canCreateExperiences ?? false,
      canCreateQrCodes: opts.canCreateQrCodes ?? false,
      ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
    },
  });
}

describe('admin WordPress access operations (M5)', () => {
  const app = getTestApp();
  const savedEnv: Record<string, string | undefined> = {};
  let auth: string;
  let spies: {
    updateUserPassword: AnySpy;
    ensureAuthorProfile: AnySpy;
    ensureEditOwnProfileCapability: AnySpy;
    setAuthorAvatarAttachment: AnySpy;
    getPostsByAuthorPaged: AnySpy;
    getCategoriesById: AnySpy;
  };

  function expectNoWordpressWrites() {
    expect(spies.updateUserPassword).not.toHaveBeenCalled();
    expect(spies.ensureAuthorProfile).not.toHaveBeenCalled();
    expect(spies.ensureEditOwnProfileCapability).not.toHaveBeenCalled();
    expect(spies.setAuthorAvatarAttachment).not.toHaveBeenCalled();
  }

  beforeEach(async () => {
    await resetAppTables();

    for (const key of ['ENV_WORDPRESS_LOGIN_URL', ...Object.keys(ADMIN_ENV)]) savedEnv[key] = process.env[key];
    process.env.ENV_WORDPRESS_LOGIN_URL = LOGIN_URL;
    Object.assign(process.env, ADMIN_ENV);

    spies = {
      updateUserPassword: vi.spyOn(wordpressService, 'updateUserPassword').mockResolvedValue(undefined),
      ensureAuthorProfile: vi.spyOn(publishPressAuthorsService, 'ensureAuthorProfile').mockResolvedValue(undefined),
      ensureEditOwnProfileCapability: vi
        .spyOn(publishPressAuthorsService, 'ensureEditOwnProfileCapability')
        .mockResolvedValue(undefined),
      setAuthorAvatarAttachment: vi
        .spyOn(publishPressAuthorsService, 'setAuthorAvatarAttachment')
        .mockResolvedValue(undefined),
      getPostsByAuthorPaged: vi
        .spyOn(wordpressService, 'getPostsByAuthorPaged')
        .mockResolvedValue({ posts: [], totalPages: 0, total: 0 }),
      getCategoriesById: vi
        .spyOn(wordpressService, 'getCategoriesById')
        .mockResolvedValue([stubCategory(3, 'Geral', 'geral')]),
    };

    const admin = await seedAdminUser();
    auth = bearerFor(admin.firebaseUid, admin.email);
  });

  afterEach(() => {
    restoreWordpressMocks();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  // ─── Provision ─────────────────────────────────────────────────────────────

  describe('POST /admin/users/:userId/wordpress-access/provision', () => {
    it('is idempotent without force: keeps the stored credentials and never calls WordPress', async () => {
      const user = await seedLinkedUser({ firebaseUid: TEST_UIDS.user, wordpressId: 4242, wordpressUsername: 'wp-creator' });
      const encBefore = user.wordpressPasswordEnc;

      const res = await request(app)
        .post(`/admin/users/${user.id}/wordpress-access/provision`)
        .set('Authorization', auth)
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        userId: user.id,
        wordpressId: 4242,
        wordpressUsername: 'wp-creator',
        wordpressPassword: OLD_PASSWORD,
        wordpressLoginUrl: LOGIN_URL,
        credentialsStatus: 'ready',
      });
      expectNoWordpressWrites();

      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      // AES-GCM uses a random IV: an unchanged ciphertext proves nothing was re-encrypted.
      expect(after.wordpressPasswordEnc).toBe(encBefore);
      expect(decryptWordpressPassword(after.wordpressPasswordEnc as string)).toBe(OLD_PASSWORD);
    });

    it.each([
      ['no body', undefined],
      ['force: false', { force: false }],
      ['force: "true" (string)', { force: 'true' }],
      ['force: 1 (number)', { force: 1 }],
    ])('does not rotate the password when the request has %s', async (_label, body) => {
      const user = await seedLinkedUser({ firebaseUid: TEST_UIDS.user });
      const encBefore = user.wordpressPasswordEnc;

      const req = request(app).post(`/admin/users/${user.id}/wordpress-access/provision`).set('Authorization', auth);
      const res = await (body === undefined ? req : req.send(body));

      expect(res.status).toBe(200);
      expect(res.body.data.wordpressPassword).toBe(OLD_PASSWORD);
      expectNoWordpressWrites();
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).wordpressPasswordEnc).toBe(encBefore);
    });

    it('with force: true regenerates the password, sends the exact plaintext to WordPress and stores it encrypted', async () => {
      const user = await seedLinkedUser({
        firebaseUid: TEST_UIDS.user,
        name: 'Maria Autora',
        email: 'maria@test.local',
        wordpressId: 4242,
        wordpressUsername: 'wp-creator',
      });
      const encBefore = user.wordpressPasswordEnc as string;

      const res = await request(app)
        .post(`/admin/users/${user.id}/wordpress-access/provision`)
        .set('Authorization', auth)
        .send({ force: true });

      expect(res.status).toBe(200);

      // WordPress received exactly one password update with the new plaintext.
      expect(spies.updateUserPassword).toHaveBeenCalledTimes(1);
      const [wpUserId, sentPassword] = spies.updateUserPassword.mock.calls[0] as [number, string];
      expect(wpUserId).toBe(4242);
      expect(typeof sentPassword).toBe('string');
      expect(sentPassword.length).toBeGreaterThanOrEqual(16);
      expect(sentPassword).not.toBe(OLD_PASSWORD);

      // PublishPress author profile is re-synced for the same WP account.
      expect(spies.ensureAuthorProfile).toHaveBeenCalledWith({
        wordpressUserId: 4242,
        displayName: 'Maria Autora',
        email: 'maria@test.local',
      });
      expect(spies.ensureEditOwnProfileCapability).toHaveBeenCalledWith(4242);
      // User already has a photo → no default-avatar attachment is assigned.
      expect(spies.setAuthorAvatarAttachment).not.toHaveBeenCalled();

      // Stored value is encrypted (not plaintext), rotated, and decrypts to exactly what WP received.
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.wordpressPasswordEnc).toBeTruthy();
      expect(stored.wordpressPasswordEnc).not.toBe(encBefore);
      expect(stored.wordpressPasswordEnc).not.toContain(sentPassword);
      expect(decryptWordpressPassword(stored.wordpressPasswordEnc as string)).toBe(sentPassword);
      expect(stored.wordpressUsername).toBe('wp-creator');
      expect(stored.wordpressId).toBe(4242);

      // The admin response exposes the same new plaintext and never the ciphertext.
      expect(res.body.data).toMatchObject({
        userId: user.id,
        wordpressId: 4242,
        wordpressUsername: 'wp-creator',
        wordpressPassword: sentPassword,
        credentialsStatus: 'ready',
      });
      expect(JSON.stringify(res.body)).not.toContain(stored.wordpressPasswordEnc as string);
      expect(res.body.data).not.toHaveProperty('wordpressPasswordEnc');
    });

    it('force generates a different password on every call (no reuse)', async () => {
      const user = await seedLinkedUser({ firebaseUid: TEST_UIDS.user });

      const first = await request(app)
        .post(`/admin/users/${user.id}/wordpress-access/provision`)
        .set('Authorization', auth)
        .send({ force: true });
      const second = await request(app)
        .post(`/admin/users/${user.id}/wordpress-access/provision`)
        .set('Authorization', auth)
        .send({ force: true });

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(spies.updateUserPassword).toHaveBeenCalledTimes(2);
      const [, p1] = spies.updateUserPassword.mock.calls[0] as [number, string];
      const [, p2] = spies.updateUserPassword.mock.calls[1] as [number, string];
      expect(p1).not.toBe(p2);
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(decryptWordpressPassword(stored.wordpressPasswordEnc as string)).toBe(p2);
    });

    it('provisions a legacy user (linked, no stored password) even without force', async () => {
      const user = await seedLinkedUser({
        firebaseUid: TEST_UIDS.user,
        wordpressId: 5151,
        wordpressUsername: 'legacy_login',
        password: null,
      });
      expect(user.wordpressPasswordEnc).toBeNull();

      const res = await request(app)
        .post(`/admin/users/${user.id}/wordpress-access/provision`)
        .set('Authorization', auth)
        .send({});

      expect(res.status).toBe(200);
      expect(spies.updateUserPassword).toHaveBeenCalledTimes(1);
      const [wpUserId, sentPassword] = spies.updateUserPassword.mock.calls[0] as [number, string];
      expect(wpUserId).toBe(5151);

      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(tryDecryptWordpressPassword(stored.wordpressPasswordEnc)).toBe(sentPassword);
      expect(res.body.data).toMatchObject({ wordpressPassword: sentPassword, credentialsStatus: 'ready' });
    });

    it('resolves a missing wordpressUsername from wp_users and persists it', async () => {
      const user = await seedLinkedUser({
        firebaseUid: TEST_UIDS.user,
        wordpressId: 6161,
        wordpressUsername: null,
        password: null,
      });
      const lookup = vi.spyOn(prisma.wp_users, 'findUnique').mockResolvedValue({ user_login: 'resolved_login' } as never);

      const res = await request(app)
        .post(`/admin/users/${user.id}/wordpress-access/provision`)
        .set('Authorization', auth)
        .send({});

      expect(res.status).toBe(200);
      expect(lookup).toHaveBeenCalledWith({ where: { ID: 6161 }, select: { user_login: true } });
      expect(res.body.data.wordpressUsername).toBe('resolved_login');
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.wordpressUsername).toBe('resolved_login');
      expect(stored.wordpressPasswordEnc).toBeTruthy();
      expect(spies.updateUserPassword).toHaveBeenCalledTimes(1);
    });

    it('returns 400 when wordpressUsername is missing and cannot be resolved; nothing is written', async () => {
      const user = await seedLinkedUser({
        firebaseUid: TEST_UIDS.user,
        wordpressId: 6162,
        wordpressUsername: null,
        password: null,
      });
      vi.spyOn(prisma.wp_users, 'findUnique').mockResolvedValue(null as never);

      const res = await request(app)
        .post(`/admin/users/${user.id}/wordpress-access/provision`)
        .set('Authorization', auth)
        .send({ force: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('BAD_REQUEST');
      expect(res.body.message).toBe('WordPress username could not be resolved');
      expectNoWordpressWrites();
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.wordpressUsername).toBeNull();
      expect(stored.wordpressPasswordEnc).toBeNull();
    });

    it('returns 404 for a nonexistent user and does not touch WordPress', async () => {
      const res = await request(app)
        .post(`/admin/users/${MISSING_ID}/wordpress-access/provision`)
        .set('Authorization', auth)
        .send({ force: true });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
      expect(res.body.message).toBe('User not found');
      expectNoWordpressWrites();
    });

    it('returns 400 when the user has no wordpressId link (even with force); nothing is written', async () => {
      const user = await seedLinkedUser({
        firebaseUid: TEST_UIDS.user,
        wordpressId: null,
        wordpressUsername: 'orphan_login',
        password: null,
      });

      const res = await request(app)
        .post(`/admin/users/${user.id}/wordpress-access/provision`)
        .set('Authorization', auth)
        .send({ force: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('BAD_REQUEST');
      expect(res.body.message).toBe('User has no linked WordPress account');
      expectNoWordpressWrites();
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.wordpressPasswordEnc).toBeNull();
      expect(stored.wordpressId).toBeNull();
    });

    it('does not overwrite the stored credentials when WordPress rejects the password update', async () => {
      const user = await seedLinkedUser({ firebaseUid: TEST_UIDS.user, wordpressId: 4243 });
      const encBefore = user.wordpressPasswordEnc;
      spies.updateUserPassword.mockRejectedValue(new Error('WP upstream unavailable'));

      const res = await request(app)
        .post(`/admin/users/${user.id}/wordpress-access/provision`)
        .set('Authorization', auth)
        .send({ force: true });

      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(spies.updateUserPassword).toHaveBeenCalledTimes(1);
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(stored.wordpressPasswordEnc).toBe(encBefore);
      expect(decryptWordpressPassword(stored.wordpressPasswordEnc as string)).toBe(OLD_PASSWORD);
      expect(spies.ensureAuthorProfile).not.toHaveBeenCalled();
    });

    it('is forbidden for a registered non-admin and for anonymous callers, with no side effects', async () => {
      const subject = await seedLinkedUser({ firebaseUid: TEST_UIDS.user });
      const encBefore = subject.wordpressPasswordEnc;
      const nonAdmin = await seedUser({ firebaseUid: TEST_UIDS.user2, email: 'plain@test.local' });

      const forbidden = await request(app)
        .post(`/admin/users/${subject.id}/wordpress-access/provision`)
        .set('Authorization', bearerFor(nonAdmin.firebaseUid, nonAdmin.email))
        .send({ force: true });
      expect(forbidden.status).toBe(403);

      const anonymous = await request(app)
        .post(`/admin/users/${subject.id}/wordpress-access/provision`)
        .send({ force: true });
      expect(anonymous.status).toBe(401);

      expectNoWordpressWrites();
      expect((await prisma.user.findUniqueOrThrow({ where: { id: subject.id } })).wordpressPasswordEnc).toBe(encBefore);
    });
  });

  // ─── List / detail ─────────────────────────────────────────────────────────

  describe('GET /admin/users/wordpress-access', () => {
    const BASE_MS = Date.UTC(2026, 9, 1, 12, 0, 0);

    it('returns the documented item shape', async () => {
      const user = await seedLinkedUser({
        firebaseUid: TEST_UIDS.user,
        email: 'shape@test.local',
        name: 'Shape User',
        wordpressId: 4242,
        wordpressUsername: 'shape_login',
        canCreatePosts: true,
      });

      const res = await request(app).get('/admin/users/wordpress-access?q=shape@test.local').set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0]).toEqual({
        userId: user.id,
        email: 'shape@test.local',
        name: 'Shape User',
        createdAt: user.createdAt.toISOString(),
        wordpressId: 4242,
        wordpressUsername: 'shape_login',
        wordpressPassword: OLD_PASSWORD,
        wordpressLoginUrl: LOGIN_URL,
        credentialsStatus: 'ready',
        canCreatePosts: true,
        canCreateExperiences: false,
        canCreateQrCodes: false,
      });
      expect(res.body.meta).toEqual({ count: 1, nextCursor: null });
    });

    it('q filters by email, name and wordpressUsername (substring) and trims the term', async () => {
      const alice = await seedLinkedUser({
        firebaseUid: 'uid-alice',
        email: 'alice.mail@test.local',
        name: 'Alice Silva',
        wordpressUsername: 'wp_alpha',
      });
      const bruno = await seedLinkedUser({
        firebaseUid: 'uid-bruno',
        email: 'bruno.silva@test.local',
        name: 'Bruno Costa',
        wordpressUsername: 'wp_bravo',
      });
      const carla = await seedLinkedUser({
        firebaseUid: 'uid-carla',
        email: 'carla@test.local',
        name: 'Carla Dias',
        wordpressUsername: 'wp_charlie',
      });

      const ids = async (q: string) => {
        const res = await request(app).get('/admin/users/wordpress-access').query({ q }).set('Authorization', auth);
        expect(res.status).toBe(200);
        return (res.body.data as Array<{ userId: string }>).map((i) => i.userId).sort();
      };

      expect(await ids('alice.mail')).toEqual([alice.id]); // by email
      expect(await ids('Bruno Costa')).toEqual([bruno.id]); // by name
      expect(await ids('wp_charlie')).toEqual([carla.id]); // by wordpressUsername
      expect(await ids('silva')).toEqual([alice.id, bruno.id].sort()); // name OR email
      expect(await ids('  wp_bravo  ')).toEqual([bruno.id]); // trimmed
      expect(await ids('no-such-user-anywhere')).toEqual([]);
    });

    it('a blank q behaves as no filter (lists every user, including the admin)', async () => {
      await seedLinkedUser({ firebaseUid: 'uid-one', email: 'one@test.local' });
      await seedLinkedUser({ firebaseUid: 'uid-two', email: 'two@test.local' });

      const res = await request(app).get('/admin/users/wordpress-access?q=%20%20').set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(3);
    });

    it('clamps limit to 1..100 and reports nextCursor when more rows exist', async () => {
      await prisma.user.createMany({
        data: Array.from({ length: 104 }, (_, i) => ({
          firebaseUid: `bulk-${i}`,
          email: `bulk-${i}@test.local`,
          name: `Bulk ${i}`,
          createdAt: new Date(BASE_MS + i * 1000),
        })),
      });
      // 104 bulk users + 1 admin = 105 rows.

      const huge = await request(app).get('/admin/users/wordpress-access?limit=100000').set('Authorization', auth);
      expect(huge.status).toBe(200);
      expect(huge.body.data).toHaveLength(100);
      expect(huge.body.meta.count).toBe(100);
      expect(huge.body.meta.nextCursor).toBe(huge.body.data[99].userId);

      const exactMax = await request(app).get('/admin/users/wordpress-access?limit=100').set('Authorization', auth);
      expect(exactMax.body.data).toHaveLength(100);

      const zero = await request(app).get('/admin/users/wordpress-access?limit=0').set('Authorization', auth);
      expect(zero.status).toBe(200);
      expect(zero.body.data).toHaveLength(1);

      const negative = await request(app).get('/admin/users/wordpress-access?limit=-9').set('Authorization', auth);
      expect(negative.status).toBe(200);
      expect(negative.body.data).toHaveLength(1);

      const dflt = await request(app).get('/admin/users/wordpress-access').set('Authorization', auth);
      expect(dflt.body.data).toHaveLength(50);
    });

    it('rejects a non-numeric limit with 400 VALIDATION_ERROR', async () => {
      const res = await request(app).get('/admin/users/wordpress-access?limit=abc').set('Authorization', auth);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toBe('Invalid limit');
    });

    it('paginates with cursor: newest first, no duplicates, final page has nextCursor null', async () => {
      await prisma.user.updateMany({ data: { createdAt: new Date(BASE_MS - 60_000) } }); // admin is oldest
      const created = [];
      for (let i = 0; i < 4; i++) {
        created.push(
          await seedLinkedUser({
            firebaseUid: `page-${i}`,
            email: `page-${i}@test.local`,
            createdAt: new Date(BASE_MS + i * 1000),
          })
        );
      }
      const expectedOrder = [...created.map((u) => u.id).reverse(), (await prisma.user.findFirstOrThrow({ where: { firebaseUid: TEST_UIDS.admin } })).id];

      const seen: string[] = [];
      let cursor: string | undefined;
      const sizes: number[] = [];
      for (let guard = 0; guard < 10; guard++) {
        const res = await request(app)
          .get('/admin/users/wordpress-access')
          .query({ limit: 2, ...(cursor ? { cursor } : {}) })
          .set('Authorization', auth);
        expect(res.status).toBe(200);
        const page = res.body.data as Array<{ userId: string }>;
        sizes.push(page.length);
        seen.push(...page.map((i) => i.userId));
        cursor = res.body.meta.nextCursor ?? undefined;
        if (!cursor) break;
      }

      expect(seen).toEqual(expectedOrder);
      expect(sizes).toEqual([2, 2, 1]);
      expect(new Set(seen).size).toBe(5);
    });

    it("credentialsStatus is 'missing' (password null) when the encrypted password is absent", async () => {
      const user = await seedLinkedUser({ firebaseUid: TEST_UIDS.user, password: null, wordpressUsername: 'legacy_no_pw' });

      const res = await request(app).get('/admin/users/wordpress-access?q=legacy_no_pw').set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0]).toMatchObject({
        userId: user.id,
        wordpressUsername: 'legacy_no_pw',
        wordpressPassword: null,
        credentialsStatus: 'missing',
      });
    });

    it("credentialsStatus is 'missing' (password null, no 5xx) when the stored value cannot be decrypted", async () => {
      const valid = encryptWordpressPassword(OLD_PASSWORD);
      const [iv, tag, data] = valid.split(':');
      const flipped = Buffer.from(data, 'base64');
      flipped[0] ^= 0xff;
      const corruptions: Array<[string, string]> = [
        ['garbage', 'not-a-valid-payload'],
        ['wrong part count', `${iv}:${tag}`],
        ['tampered ciphertext (auth tag mismatch)', `${iv}:${tag}:${flipped.toString('base64')}`],
        ['empty parts', '::'],
      ];

      for (const [i, [label, enc]] of corruptions.entries()) {
        const user = await seedLinkedUser({
          firebaseUid: `corrupt-${i}`,
          email: `corrupt-${i}@test.local`,
          wordpressUsername: `corrupt_login_${i}`,
          wordpressPasswordEnc: enc,
        });

        const list = await request(app)
          .get('/admin/users/wordpress-access')
          .query({ q: `corrupt_login_${i}` })
          .set('Authorization', auth);
        expect(list.status, label).toBe(200);
        expect(list.body.data[0], label).toMatchObject({
          userId: user.id,
          wordpressPassword: null,
          credentialsStatus: 'missing',
        });
        expect(JSON.stringify(list.body), label).not.toContain(enc);

        const detail = await request(app).get(`/admin/users/${user.id}/wordpress-access`).set('Authorization', auth);
        expect(detail.status, label).toBe(200);
        expect(detail.body.data, label).toMatchObject({ wordpressPassword: null, credentialsStatus: 'missing' });
      }
    });

    it("an encrypted password that is valid but unreadable with the current key is reported as 'missing'", async () => {
      const previousKey = process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY;
      let encWithOtherKey: string;
      try {
        process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = 'f'.repeat(64);
        encWithOtherKey = encryptWordpressPassword(OLD_PASSWORD);
      } finally {
        process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = previousKey;
      }
      const user = await seedLinkedUser({
        firebaseUid: TEST_UIDS.user,
        wordpressUsername: 'rotated_key_user',
        wordpressPasswordEnc: encWithOtherKey,
      });

      const res = await request(app).get(`/admin/users/${user.id}/wordpress-access`).set('Authorization', auth);

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ wordpressPassword: null, credentialsStatus: 'missing' });
    });

    it('detail returns 404 for a nonexistent user', async () => {
      const res = await request(app).get(`/admin/users/${MISSING_ID}/wordpress-access`).set('Authorization', auth);

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
    });
  });

  // ─── Creator permission toggles ────────────────────────────────────────────

  describe('creator permission toggles', () => {
    const toggles = [
      { flag: 'canCreatePosts', path: 'can-create-posts', other: 'canCreateExperiences' },
      { flag: 'canCreateExperiences', path: 'can-create-experiences', other: 'canCreatePosts' },
      { flag: 'canCreateQrCodes', path: 'can-create-qr-codes', other: 'canCreateExperiences' },
    ] as const;

    for (const { flag, path, other } of toggles) {
      describe(`PATCH /admin/users/:userId/${path}`, () => {
        it.each([
          ['a string', { enabled: 'true' }],
          ['a number', { enabled: 1 }],
          ['null', { enabled: null }],
          ['an object', { enabled: {} }],
          ['missing', {}],
        ])('returns 400 VALIDATION_ERROR when enabled is %s and leaves the flag untouched', async (_label, body) => {
          const user = await seedLinkedUser({ firebaseUid: TEST_UIDS.user, [flag]: false });

          const res = await request(app).patch(`/admin/users/${user.id}/${path}`).set('Authorization', auth).send(body);

          expect(res.status).toBe(400);
          expect(res.body.error).toBe('VALIDATION_ERROR');
          expect(res.body.message).toBe('Body must include enabled: boolean');
          expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } }))[flag]).toBe(false);
        });

        it('returns 400 when there is no JSON body at all', async () => {
          const user = await seedLinkedUser({ firebaseUid: TEST_UIDS.user });

          const res = await request(app).patch(`/admin/users/${user.id}/${path}`).set('Authorization', auth);

          expect(res.status).toBe(400);
          expect(res.body.error).toBe('VALIDATION_ERROR');
        });

        it('returns 404 for a missing user (valid body) and creates nothing', async () => {
          const usersBefore = await prisma.user.count();

          const res = await request(app)
            .patch(`/admin/users/${MISSING_ID}/${path}`)
            .set('Authorization', auth)
            .send({ enabled: true });

          expect(res.status).toBe(404);
          expect(res.body.error).toBe('NOT_FOUND');
          expect(res.body.message).toBe('User not found');
          expect(await prisma.user.count()).toBe(usersBefore);
        });

        it(`toggles ${flag} on and off, persists it, is idempotent, and does not touch ${other}`, async () => {
          const user = await seedLinkedUser({ firebaseUid: TEST_UIDS.user, [other]: true });

          const on = await request(app).patch(`/admin/users/${user.id}/${path}`).set('Authorization', auth).send({ enabled: true });
          expect(on.status).toBe(200);
          expect(on.body.data).toMatchObject({ userId: user.id, [flag]: true, [other]: true });
          expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } }))[flag]).toBe(true);

          const onAgain = await request(app).patch(`/admin/users/${user.id}/${path}`).set('Authorization', auth).send({ enabled: true });
          expect(onAgain.status).toBe(200);
          expect(onAgain.body.data[flag]).toBe(true);

          const off = await request(app).patch(`/admin/users/${user.id}/${path}`).set('Authorization', auth).send({ enabled: false });
          expect(off.status).toBe(200);
          expect(off.body.data).toMatchObject({ [flag]: false, [other]: true });

          const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
          expect(stored[flag]).toBe(false);
          expect(stored[other]).toBe(true);
        });

        it('a registered non-admin cannot grant themselves the permission (403, DB unchanged)', async () => {
          const user = await seedLinkedUser({ firebaseUid: TEST_UIDS.user, [flag]: false });

          const res = await request(app)
            .patch(`/admin/users/${user.id}/${path}`)
            .set('Authorization', bearerFor(user.firebaseUid, user.email))
            .send({ enabled: true });

          expect(res.status).toBe(403);
          expect(res.body.error).toBe('FORBIDDEN');
          expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } }))[flag]).toBe(false);
        });
      });
    }

    it('toggling canCreatePosts unlocks requireCanCreatePosts on /post/mine and toggling back blocks with 403', async () => {
      const creator = await seedLinkedUser({ firebaseUid: TEST_UIDS.user, wordpressId: 7001 });
      const creatorAuth = bearerFor(creator.firebaseUid, creator.email);

      const before = await request(app).get('/post/mine').set('Authorization', creatorAuth);
      expect(before.status).toBe(403);
      expect(before.body.message).toBe('User is not allowed to create posts');
      expect(spies.getPostsByAuthorPaged).not.toHaveBeenCalled();

      const enable = await request(app)
        .patch(`/admin/users/${creator.id}/can-create-posts`)
        .set('Authorization', auth)
        .send({ enabled: true });
      expect(enable.status).toBe(200);

      const unlocked = await request(app).get('/post/mine').set('Authorization', creatorAuth);
      expect(unlocked.status).toBe(200);
      expect(unlocked.body.data.items).toEqual([]);
      expect(spies.getPostsByAuthorPaged).toHaveBeenCalledTimes(1);
      expect(spies.getPostsByAuthorPaged).toHaveBeenCalledWith(7001, 1, 20, ADMIN_AUTH);

      const disable = await request(app)
        .patch(`/admin/users/${creator.id}/can-create-posts`)
        .set('Authorization', auth)
        .send({ enabled: false });
      expect(disable.status).toBe(200);

      const blocked = await request(app).get('/post/mine').set('Authorization', creatorAuth);
      expect(blocked.status).toBe(403);
      expect(blocked.body.error).toBe('FORBIDDEN');
      expect(blocked.body.message).toBe('User is not allowed to create posts');
      expect(spies.getPostsByAuthorPaged).toHaveBeenCalledTimes(1);
    });

    it('canCreatePosts alone is not enough without a WordPress link (403 "no WordPress author account")', async () => {
      const creator = await seedLinkedUser({ firebaseUid: TEST_UIDS.user, wordpressId: null, password: null });
      const creatorAuth = bearerFor(creator.firebaseUid, creator.email);

      await request(app).patch(`/admin/users/${creator.id}/can-create-posts`).set('Authorization', auth).send({ enabled: true });

      const res = await request(app).get('/post/mine').set('Authorization', creatorAuth);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('User has no WordPress author account');
      expect(spies.getPostsByAuthorPaged).not.toHaveBeenCalled();
    });

    it('toggling canCreateExperiences unlocks POST /experiences and toggling back blocks with 403', async () => {
      const creator = await seedLinkedUser({ firebaseUid: TEST_UIDS.user, wordpressId: null, password: null });
      const creatorAuth = bearerFor(creator.firebaseUid, creator.email);
      const payload = {
        title: 'Evento liberado pelo admin',
        description: 'Criado após a liberação.',
        coverUrl: 'https://example.com/experience-cover.jpg',
        venue: 'Praça Central',
        startsAt: '2026-12-10T20:00:00.000Z',
      };

      const before = await request(app).post('/experiences').set('Authorization', creatorAuth).send(payload);
      expect(before.status).toBe(403);
      expect(before.body.message).toMatch(/not allowed to create experiences/i);
      expect(await prisma.experience.count()).toBe(0);

      const enable = await request(app)
        .patch(`/admin/users/${creator.id}/can-create-experiences`)
        .set('Authorization', auth)
        .send({ enabled: true });
      expect(enable.status).toBe(200);

      const created = await request(app).post('/experiences').set('Authorization', creatorAuth).send(payload);
      expect(created.status).toBe(201);
      expect(await prisma.experience.count()).toBe(1);

      const disable = await request(app)
        .patch(`/admin/users/${creator.id}/can-create-experiences`)
        .set('Authorization', auth)
        .send({ enabled: false });
      expect(disable.status).toBe(200);

      const blocked = await request(app).post('/experiences').set('Authorization', creatorAuth).send(payload);
      expect(blocked.status).toBe(403);
      expect(await prisma.experience.count()).toBe(1);
    });

    it('canCreateExperiences does not unlock the posts write path (permissions are independent)', async () => {
      const creator = await seedLinkedUser({ firebaseUid: TEST_UIDS.user, wordpressId: 7002 });
      const creatorAuth = bearerFor(creator.firebaseUid, creator.email);

      await request(app)
        .patch(`/admin/users/${creator.id}/can-create-experiences`)
        .set('Authorization', auth)
        .send({ enabled: true });

      const res = await request(app).get('/post/mine').set('Authorization', creatorAuth);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('User is not allowed to create posts');
    });

    it('toggling canCreateQrCodes unlocks POST /qr-codes and toggling back blocks with 403', async () => {
      const creator = await seedLinkedUser({
        firebaseUid: TEST_UIDS.user,
        wordpressId: null,
        password: null,
      });
      const creatorAuth = bearerFor(creator.firebaseUid, creator.email);
      await prisma.user.update({
        where: { id: creator.id },
        data: { canCreateExperiences: true },
      });
      const experience = await seedPublishedExperience(creator.id);
      const payload = {
        experienceId: experience.id,
        label: 'Portão A',
        xpReward: 25,
        coinReward: 3,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      };

      const before = await request(app).post('/qr-codes').set('Authorization', creatorAuth).send(payload);
      expect(before.status).toBe(403);
      expect(before.body.message).toMatch(/not allowed to create QR codes/i);
      expect(await prisma.qrCode.count()).toBe(0);

      const enable = await request(app)
        .patch(`/admin/users/${creator.id}/can-create-qr-codes`)
        .set('Authorization', auth)
        .send({ enabled: true });
      expect(enable.status).toBe(200);

      const created = await request(app).post('/qr-codes').set('Authorization', creatorAuth).send(payload);
      expect(created.status).toBe(201);
      expect(await prisma.qrCode.count()).toBe(1);

      const disable = await request(app)
        .patch(`/admin/users/${creator.id}/can-create-qr-codes`)
        .set('Authorization', auth)
        .send({ enabled: false });
      expect(disable.status).toBe(200);

      const blocked = await request(app).post('/qr-codes').set('Authorization', creatorAuth).send(payload);
      expect(blocked.status).toBe(403);
      expect(await prisma.qrCode.count()).toBe(1);
    });

    it('canCreateQrCodes alone does not unlock POST /experiences', async () => {
      const creator = await seedLinkedUser({
        firebaseUid: TEST_UIDS.user,
        wordpressId: null,
        password: null,
        canCreateQrCodes: true,
      });
      const creatorAuth = bearerFor(creator.firebaseUid, creator.email);

      const res = await request(app)
        .post('/experiences')
        .set('Authorization', creatorAuth)
        .send({
          title: 'Sem Agenda',
          description: 'Flag QR sozinha.',
          coverUrl: 'https://example.com/cover.jpg',
          venue: 'Praça',
          startsAt: '2026-12-10T20:00:00.000Z',
        });
      expect(res.status).toBe(403);
      expect(await prisma.experience.count()).toBe(0);
    });

    it('canCreateExperiences alone does not unlock POST /qr-codes', async () => {
      const creator = await seedLinkedUser({
        firebaseUid: TEST_UIDS.user,
        wordpressId: null,
        password: null,
        canCreateExperiences: true,
      });
      const creatorAuth = bearerFor(creator.firebaseUid, creator.email);
      const experience = await seedPublishedExperience(creator.id);

      const res = await request(app)
        .post('/qr-codes')
        .set('Authorization', creatorAuth)
        .send({
          experienceId: experience.id,
          label: 'Sem flag QR',
          xpReward: 10,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        });
      expect(res.status).toBe(403);
      expect(await prisma.qrCode.count()).toBe(0);
    });
  });
});
