import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { verifyFirebaseIdToken } from '../../src/config/firebase';
import * as wordpressDefaultAvatar from '../../src/helpers/wordpressDefaultAvatar.helper';
import { decryptWordpressPassword } from '../../src/helpers/wordpressCredentials.helper';
import { prisma } from '../../src/lib/prisma';
import {
  SYSTEM_FOLDER_KEY_DEFAULT_SAVED,
  SYSTEM_FOLDER_KEY_LIKES,
} from '../../src/services/postFolder.service';
import { userAvatarService } from '../../src/services/userAvatar.service';
import { wordpressService } from '../../src/services/wordpress.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedUser, TEST_UIDS } from '../helpers/seed';
import { mockWordpressSignupCreate, restoreWordpressMocks } from '../helpers/wordpressMock';

/** Skip WordPress default-avatar resolution (runs before uid/email binding checks). */
const SAFE_PHOTO = 'https://example.com/avatar.png';

describe('POST /user/signup auth binding', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('rejects when firebaseUid does not match Bearer uid', async () => {
    const res = await request(app)
      .post('/user/signup')
      .set('Authorization', bearerFor(TEST_UIDS.user, 'user@test.local'))
      .send({
        email: 'user@test.local',
        firebaseUid: 'other-uid',
        name: 'Someone',
        photoUrl: SAFE_PHOTO,
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN');
    expect(res.body.message).toMatch(/firebaseUid/i);
  });

  it('rejects when email does not match token email', async () => {
    const res = await request(app)
      .post('/user/signup')
      .set('Authorization', bearerFor(TEST_UIDS.user, 'token@test.local'))
      .send({
        email: 'other@test.local',
        firebaseUid: TEST_UIDS.user,
        name: 'Someone',
        photoUrl: SAFE_PHOTO,
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN');
    expect(res.body.message).toMatch(/email/i);
  });

  it('is idempotent when user already exists', async () => {
    const existing = await seedUser({
      firebaseUid: TEST_UIDS.user,
      email: 'user@test.local',
    });

    const res = await request(app)
      .post('/user/signup')
      .set('Authorization', bearerFor(TEST_UIDS.user, 'user@test.local'))
      .send({
        email: 'user@test.local',
        firebaseUid: TEST_UIDS.user,
        name: 'Someone',
        photoUrl: SAFE_PHOTO,
      });

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(existing.id);
  });
});

describe('POST /user/signup create path (H5)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterEach(() => {
    restoreWordpressMocks();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('creates user with WP stub, encrypted password, and system folders (201)', async () => {
    const wp = mockWordpressSignupCreate({
      wordpressUserId: 4242,
      username: 'newuser_wp',
      password: 'plain-wp-secret',
    });
    const email = 'newuser@test.local';

    const res = await request(app)
      .post('/user/signup')
      .set('Authorization', bearerFor(TEST_UIDS.user, email))
      .send({
        email,
        firebaseUid: TEST_UIDS.user,
        name: 'New User',
        photoUrl: SAFE_PHOTO,
      });

    expect(res.status).toBe(201);
    expect(res.body.data.email).toBe(email);
    expect(res.body.data.firebaseUid).toBe(TEST_UIDS.user);
    expect(res.body.data.name).toBe('New User');
    expect(res.body.data.photoUrl).toBe(SAFE_PHOTO);
    expect(res.body.data.wordpressPasswordEnc).toBeUndefined();
    expect(res.body.data.wordpressUsername).toBeUndefined();

    expect(wp.findUserByEmail).toHaveBeenCalled();
    expect(wp.createUser).toHaveBeenCalledWith(
      expect.objectContaining({ email, name: 'New User' })
    );
    expect(wp.provisionAuthor).toHaveBeenCalledWith(
      expect.objectContaining({
        wordpressUserId: wp.wordpressUserId,
        displayName: 'New User',
        email,
      })
    );
    expect(wp.deleteUser).not.toHaveBeenCalled();

    const stored = await prisma.user.findUniqueOrThrow({
      where: { firebaseUid: TEST_UIDS.user },
    });
    expect(stored.id).toBe(res.body.data.id);
    expect(stored.wordpressId).toBe(wp.wordpressUserId);
    expect(stored.wordpressUsername).toBe(wp.username);
    expect(stored.wordpressPasswordEnc).toBeTruthy();
    expect(decryptWordpressPassword(stored.wordpressPasswordEnc!)).toBe(wp.password);

    const folders = await prisma.postFolder.findMany({
      where: { userId: stored.id },
      select: { internalKey: true },
    });
    const keys = folders.map((f) => f.internalKey).sort();
    expect(keys).toEqual([SYSTEM_FOLDER_KEY_DEFAULT_SAVED, SYSTEM_FOLDER_KEY_LIKES].sort());
  });

  it('returns 409 when email already belongs to another app user', async () => {
    const email = 'taken@test.local';
    await seedUser({
      firebaseUid: TEST_UIDS.user2,
      email,
      name: 'Existing Owner',
    });
    const wp = mockWordpressSignupCreate();

    const res = await request(app)
      .post('/user/signup')
      .set('Authorization', bearerFor(TEST_UIDS.user, email))
      .send({
        email,
        firebaseUid: TEST_UIDS.user,
        name: 'Conflict User',
        photoUrl: SAFE_PHOTO,
      });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('CONFLICT');
    expect(res.body.message).toMatch(/email already registered/i);
    expect(wp.createUser).not.toHaveBeenCalled();
    expect(wp.provisionAuthor).not.toHaveBeenCalled();

    const count = await prisma.user.count({ where: { email } });
    expect(count).toBe(1);
  });

  it('compensates by deleting WP user when provisioning fails after create', async () => {
    const wp = mockWordpressSignupCreate({ wordpressUserId: 7777 });
    wp.provisionAuthor.mockRejectedValue(new Error('PPMA provision failed'));
    const email = 'orphan-risk@test.local';

    const res = await request(app)
      .post('/user/signup')
      .set('Authorization', bearerFor(TEST_UIDS.user, email))
      .send({
        email,
        firebaseUid: TEST_UIDS.user,
        name: 'Will Fail',
        photoUrl: SAFE_PHOTO,
      });

    expect(res.status).toBe(500);
    expect(wp.createUser).toHaveBeenCalled();
    expect(wp.deleteUser).toHaveBeenCalledWith(wp.wordpressUserId);

    const created = await prisma.user.findUnique({ where: { firebaseUid: TEST_UIDS.user } });
    expect(created).toBeNull();
  });
});

/** Every WordPress side effect the signup flow can trigger. */
function expectNoWordpressCalls(wp: ReturnType<typeof mockWordpressSignupCreate>): void {
  expect(wp.findUserByEmail).not.toHaveBeenCalled();
  expect(wp.createUser).not.toHaveBeenCalled();
  expect(wp.provisionAuthor).not.toHaveBeenCalled();
  expect(wp.deleteUser).not.toHaveBeenCalled();
}

/**
 * Makes `prisma.user.create` reject until the returned restore fn runs.
 * `vi.spyOn(prisma.user, 'create')` + `mockRestore()` corrupts the lazy Prisma delegate
 * (the method ends up `undefined` for the rest of the file), and deleting the override hides it
 * for good, so swap the method by plain assignment and put the original back.
 */
function failPrismaUserCreate(error: Error = new Error('db down')): () => void {
  const target = prisma.user as unknown as Record<string, unknown>;
  const original = target.create;
  target.create = vi.fn().mockRejectedValue(error);
  return () => {
    target.create = original;
  };
}

async function expectNoSignupRows(): Promise<void> {
  expect(await prisma.user.count()).toBe(0);
  expect(await prisma.postFolder.count()).toBe(0);
}

describe('POST /user/signup hardening (M6 / Stage B6)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterEach(() => {
    restoreWordpressMocks();
    delete process.env.EXTERNAL_FETCH_ALLOWED_HOSTS;
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  describe('token without email claim', () => {
    it(
      'rejects with 403 when the Firebase token has no email claim',
      async () => {
        const wp = mockWordpressSignupCreate();
        // Default test mock derives `<uid>@test.local`; simulate a token with truly no email claim.
        vi.mocked(verifyFirebaseIdToken).mockImplementationOnce(
          async () => ({ uid: TEST_UIDS.user }) as never
        );

        const res = await request(app)
          .post('/user/signup')
          .set('Authorization', 'Bearer no-email-token')
          .send({
            email: 'attacker-chosen@victim.test',
            firebaseUid: TEST_UIDS.user,
            name: 'Impostor',
            photoUrl: SAFE_PHOTO,
          });

        expect(res.status).toBe(403);
        expect(res.body.error).toBe('FORBIDDEN');
        expect(wp.createUser).not.toHaveBeenCalled();
        expect(await prisma.user.count()).toBe(0);
      }
    );
  });

  describe('missing required fields', () => {
    const full = {
      email: 'user@test.local',
      firebaseUid: TEST_UIDS.user,
      name: 'Someone',
      photoUrl: SAFE_PHOTO,
    };

    it.each(['firebaseUid', 'email', 'name'] as const)(
      'returns 400 with zero WP calls and zero DB rows when %s is missing',
      async (field) => {
        const wp = mockWordpressSignupCreate();
        const body: Record<string, unknown> = { ...full };
        delete body[field];

        const res = await request(app)
          .post('/user/signup')
          .set('Authorization', bearerFor(TEST_UIDS.user, 'user@test.local'))
          .send(body);

        expect(res.status).toBe(400);
        expect(res.body.error).toBe('VALIDATION_ERROR');
        expect(res.body.message).toMatch(/missing required fields/i);
        expectNoWordpressCalls(wp);
        await expectNoSignupRows();
      }
    );

    it('treats empty-string fields as missing (400, no side effects)', async () => {
      const wp = mockWordpressSignupCreate();

      const res = await request(app)
        .post('/user/signup')
        .set('Authorization', bearerFor(TEST_UIDS.user, 'user@test.local'))
        .send({ ...full, name: '' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expectNoWordpressCalls(wp);
      await expectNoSignupRows();
    });
  });

  describe('disallowed photoUrl falls back safely', () => {
    const WP_DEFAULT_AVATAR = 'https://wp.example.com/wp-content/uploads/default-avatar.png';
    const email = 'photo@test.local';

    const unsafeUrls: Array<[label: string, url: string, allowlist?: string]> = [
      ['loopback IPv4', 'http://127.0.0.1/a.png'],
      ['cloud metadata IP', 'http://169.254.169.254/latest/meta-data'],
      ['private RFC1918 IP', 'http://10.0.0.5/a.png'],
      ['localhost hostname', 'http://localhost/a.png'],
      ['IPv4-mapped IPv6 loopback', 'http://[::ffff:7f00:1]/a.png'],
      ['javascript: scheme', 'javascript:alert(1)'],
      ['non-http scheme', 'file:///etc/passwd'],
      ['host outside EXTERNAL_FETCH_ALLOWED_HOSTS', 'https://not-allowed.test/a.png', 'example.com'],
    ];

    it.each(unsafeUrls)(
      'ignores %s, uses the WP default avatar and never fetches the URL',
      async (_label, unsafeUrl, allowlist) => {
        if (allowlist) process.env.EXTERNAL_FETCH_ALLOWED_HOSTS = allowlist;
        const wp = mockWordpressSignupCreate({ wordpressUserId: 6001 });
        const resolveSpy = vi
          .spyOn(wordpressDefaultAvatar, 'resolveSignupProfilePhoto')
          .mockResolvedValue({ photoUrl: WP_DEFAULT_AVATAR, defaultAvatarAttachmentId: 55 });
        const syncSpy = vi.spyOn(userAvatarService, 'syncExternalPhoto');
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        const res = await request(app)
          .post('/user/signup')
          .set('Authorization', bearerFor(TEST_UIDS.user, email))
          .send({ email, firebaseUid: TEST_UIDS.user, name: 'Photo User', photoUrl: unsafeUrl });

        // Signup must not fail because of a bad photoUrl.
        expect(res.status).toBe(201);
        expect(res.body.data.photoUrl).toBe(WP_DEFAULT_AVATAR);

        expect(resolveSpy).toHaveBeenCalledWith(email);
        expect(wp.provisionAuthor).toHaveBeenCalledWith(
          expect.objectContaining({ defaultAvatarAttachmentId: 55 })
        );

        // The unsafe URL must never be stored nor fetched/mirrored server-side.
        const stored = await prisma.user.findUniqueOrThrow({
          where: { firebaseUid: TEST_UIDS.user },
        });
        expect(stored.photoUrl).toBe(WP_DEFAULT_AVATAR);
        expect(syncSpy).not.toHaveBeenCalled();
        const fetchedUrls = fetchSpy.mock.calls.map((c) => String(c[0]));
        expect(fetchedUrls.some((u) => u.includes(unsafeUrl))).toBe(false);
        expect(fetchSpy).not.toHaveBeenCalled();
      }
    );

    it('falls back to Gravatar (derived from email, no HTTP) when no WP default avatar is configured', async () => {
      const previousEnvAvatar = process.env.DEFAULT_PROFILE_AVATAR_URL;
      delete process.env.DEFAULT_PROFILE_AVATAR_URL;
      // citypenha_test has no wp_options/wp_posts; cache may retain a prior env default.
      wordpressDefaultAvatar.clearWordpressDefaultAvatarCache();
      try {
        const wp = mockWordpressSignupCreate({ wordpressUserId: 6002 });
        const syncSpy = vi.spyOn(userAvatarService, 'syncExternalPhoto');
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        const res = await request(app)
          .post('/user/signup')
          .set('Authorization', bearerFor(TEST_UIDS.user, email))
          .send({
            email,
            firebaseUid: TEST_UIDS.user,
            name: 'Photo User',
            photoUrl: 'http://127.0.0.1/a.png',
          });

        expect(res.status).toBe(201);
        expect(res.body.data.photoUrl).toMatch(
          /^https:\/\/www\.gravatar\.com\/avatar\/[0-9a-f]{32}\?/
        );
        expect(res.body.data.photoUrl).not.toContain('127.0.0.1');
        expect(wp.provisionAuthor).toHaveBeenCalled();
        expect(syncSpy).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        if (previousEnvAvatar === undefined) delete process.env.DEFAULT_PROFILE_AVATAR_URL;
        else process.env.DEFAULT_PROFILE_AVATAR_URL = previousEnvAvatar;
        wordpressDefaultAvatar.clearWordpressDefaultAvatarCache();
      }
    });
  });

  describe('orphan WordPress user adoption', () => {
    const email = 'orphan@test.local';
    const orphan = { id: 3030, username: 'orphan_wp' };
    const adoptedPassword = 'adopted-wp-password';

    function mockAdoption() {
      const wp = mockWordpressSignupCreate({ wordpressUserId: 9999 });
      wp.findUserByEmail.mockResolvedValue(orphan);
      const adoptUser = vi.spyOn(wordpressService, 'adoptUser').mockResolvedValue({
        id: orphan.id,
        username: orphan.username,
        password: adoptedPassword,
        createdNow: false,
      });
      return { wp, adoptUser };
    }

    it('adopts the pre-existing WP user instead of creating a duplicate', async () => {
      const { wp, adoptUser } = mockAdoption();

      const res = await request(app)
        .post('/user/signup')
        .set('Authorization', bearerFor(TEST_UIDS.user, email))
        .send({ email, firebaseUid: TEST_UIDS.user, name: 'Adopted', photoUrl: SAFE_PHOTO });

      expect(res.status).toBe(201);
      expect(wp.findUserByEmail).toHaveBeenCalledWith(email);
      expect(adoptUser).toHaveBeenCalledWith(
        expect.objectContaining({ wordpressUserId: orphan.id, username: orphan.username, email })
      );
      expect(wp.createUser).not.toHaveBeenCalled();
      expect(wp.provisionAuthor).toHaveBeenCalledWith(
        expect.objectContaining({ wordpressUserId: orphan.id, email })
      );
      expect(wp.deleteUser).not.toHaveBeenCalled();

      const stored = await prisma.user.findUniqueOrThrow({
        where: { firebaseUid: TEST_UIDS.user },
      });
      expect(stored.wordpressId).toBe(orphan.id);
      expect(stored.wordpressUsername).toBe(orphan.username);
      expect(decryptWordpressPassword(stored.wordpressPasswordEnc!)).toBe(adoptedPassword);
      expect(await prisma.postFolder.count({ where: { userId: stored.id } })).toBe(2);
    });

    it('does NOT delete the adopted WP user when prisma.user.create fails afterwards', async () => {
      const { wp, adoptUser } = mockAdoption();
      const restoreCreate = failPrismaUserCreate();

      let res: request.Response;
      try {
        res = await request(app)
          .post('/user/signup')
          .set('Authorization', bearerFor(TEST_UIDS.user, email))
          .send({ email, firebaseUid: TEST_UIDS.user, name: 'Adopted', photoUrl: SAFE_PHOTO });
      } finally {
        restoreCreate();
      }

      expect(res.status).toBe(500);
      expect(adoptUser).toHaveBeenCalledTimes(1);
      expect(wp.createUser).not.toHaveBeenCalled();
      expect(wp.provisionAuthor).toHaveBeenCalled();
      // Pre-existing (adopted) WP account belongs to someone else's data: never compensate it away.
      expect(wp.deleteUser).not.toHaveBeenCalled();

      expect(await prisma.user.count()).toBe(0);
    });

    it('returns 409 and never adopts when the WP user is already linked to another app user', async () => {
      await seedUser({
        firebaseUid: TEST_UIDS.user2,
        email: 'someone-else@test.local',
        withSystemFolders: false,
      }).then((u) =>
        prisma.user.update({ where: { id: u.id }, data: { wordpressId: orphan.id } })
      );
      const { wp, adoptUser } = mockAdoption();

      const res = await request(app)
        .post('/user/signup')
        .set('Authorization', bearerFor(TEST_UIDS.user, email))
        .send({ email, firebaseUid: TEST_UIDS.user, name: 'Adopted', photoUrl: SAFE_PHOTO });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('CONFLICT');
      expect(adoptUser).not.toHaveBeenCalled();
      expect(wp.createUser).not.toHaveBeenCalled();
      expect(wp.deleteUser).not.toHaveBeenCalled();
      expect(await prisma.user.count({ where: { firebaseUid: TEST_UIDS.user } })).toBe(0);
    });
  });

  describe('fresh WP user compensation on DB failure', () => {
    it('deletes the newly created WP user when prisma.user.create fails', async () => {
      const wp = mockWordpressSignupCreate({ wordpressUserId: 5151 });
      const email = 'fresh@test.local';
      const restoreCreate = failPrismaUserCreate();

      let res: request.Response;
      try {
        res = await request(app)
          .post('/user/signup')
          .set('Authorization', bearerFor(TEST_UIDS.user, email))
          .send({ email, firebaseUid: TEST_UIDS.user, name: 'Fresh', photoUrl: SAFE_PHOTO });
      } finally {
        restoreCreate();
      }

      expect(res.status).toBe(500);
      expect(wp.createUser).toHaveBeenCalledTimes(1);
      expect(wp.provisionAuthor).toHaveBeenCalled();
      expect(wp.deleteUser).toHaveBeenCalledTimes(1);
      expect(wp.deleteUser).toHaveBeenCalledWith(5151);

      expect(await prisma.user.count()).toBe(0);
    });
  });
});
