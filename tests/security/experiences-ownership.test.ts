import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { wordpressService } from '../../src/services';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedAdminUser, seedPublishedExperience, seedUser, TEST_UIDS } from '../helpers/seed';
import { restoreWordpressMocks } from '../helpers/wordpressMock';

/**
 * H4 — Experience PATCH/DELETE authorization (owner / non-owner / admin / missing id), including
 * the multipart `cover` path. `PATCH`/`DELETE /experiences/:id` intentionally do NOT use
 * `requireCanCreateExperiences` (docs/API.md §5); authorization lives in `experienceService`.
 */

const ADMIN_ENV = {
  ENV_API_WORDPRESS_ADMIN_USER: 'wp-admin-test',
  ENV_API_WORDPRESS_ADMIN_PASSWORD: 'app-password-test',
} as const;
const ADMIN_AUTH = { username: 'wp-admin-test', password: 'app-password-test' };

const UPLOADED_COVER_URL = 'https://wp.test.local/wp-content/uploads/experience-cover.png';
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
// Minimal PNG signature; the upload is mocked, so only mimetype/buffer matter.
/** 1x1 PNG — the cover middleware decodes the bytes, so a bare signature is not enough. */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function seedCreator(firebaseUid: string, name: string) {
  const user = await seedUser({ firebaseUid, name });
  return prisma.user.update({ where: { id: user.id }, data: { canCreateExperiences: true } });
}

function authOf(user: { firebaseUid: string; email: string }): string {
  return bearerFor(user.firebaseUid, user.email);
}

describe('experiences PATCH/DELETE authorization (H4)', () => {
  const app = getTestApp();
  const savedEnv: Record<string, string | undefined> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let uploadMedia: MockInstance<(...args: any[]) => any>;

  beforeEach(async () => {
    await resetAppTables();
    for (const key of Object.keys(ADMIN_ENV)) savedEnv[key] = process.env[key];
    Object.assign(process.env, ADMIN_ENV);
    uploadMedia = vi
      .spyOn(wordpressService, 'uploadMedia')
      .mockResolvedValue({ id: 321, sourceUrl: UPLOADED_COVER_URL });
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

  describe('PATCH /experiences/:id', () => {
    it('returns 401 without Authorization and leaves the row unchanged', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const exp = await seedPublishedExperience(owner.id);

      const res = await request(app).patch(`/experiences/${exp.id}`).send({ title: 'Anon edit' });

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('UNAUTHORIZED');
      expect(await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } })).toEqual(exp);
    });

    it('lets the owner update their experience (200) and persists the change', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const exp = await seedPublishedExperience(owner.id, { title: 'Festa na Praça' });

      const res = await request(app)
        .patch(`/experiences/${exp.id}`)
        .set('Authorization', authOf(owner))
        .send({ title: 'Festa Atualizada', venue: 'Praça Nova' });

      expect(res.status).toBe(200);
      expect(res.body.data.id).toBe(exp.id);
      expect(res.body.data.title).toBe('Festa Atualizada');
      expect(res.body.data.slug).toMatch(/festa-atualizada/);
      expect(res.body.data.meta.venue).toBe('Praça Nova');

      const stored = await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } });
      expect(stored.title).toBe('Festa Atualizada');
      expect(stored.venue).toBe('Praça Nova');
      expect(stored.slug).toMatch(/festa-atualizada/);
      expect(stored.createdByUserId).toBe(owner.id);
      expect(uploadMedia).not.toHaveBeenCalled();
    });

    it.each([
      ['another experience creator', { canCreate: true }],
      ['a plain registered user', { canCreate: false }],
    ])('returns 403 for %s and leaves the row completely unchanged', async (_label, { canCreate }) => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const intruder = canCreate
        ? await seedCreator(TEST_UIDS.user2, 'Intruder')
        : await seedUser({ firebaseUid: TEST_UIDS.user2, name: 'Intruder' });
      const exp = await seedPublishedExperience(owner.id);
      const before = await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } });

      const res = await request(app)
        .patch(`/experiences/${exp.id}`)
        .set('Authorization', authOf(intruder))
        .send({
          title: 'Hijacked',
          description: 'Hijacked description',
          coverUrl: 'https://evil.example/cover.jpg',
          featured: true,
          isAd: true,
          xpReward: 9999,
          status: 'archived',
        });

      expect(res.status).toBe(403);
      expect(res.body.error).toBe('FORBIDDEN');
      expect(res.body.message).toBe('You can only edit your own experiences');

      const after = await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } });
      expect(after).toEqual(before);
      expect(after.createdByUserId).toBe(owner.id);
    });

    it('lets an admin edit someone else’s experience (200) without changing its owner', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const admin = await seedAdminUser();
      const exp = await seedPublishedExperience(owner.id, { title: 'Original' });

      const res = await request(app)
        .patch(`/experiences/${exp.id}`)
        .set('Authorization', authOf(admin))
        .send({ title: 'Edited by admin', status: 'archived' });

      expect(res.status).toBe(200);
      expect(res.body.data.title).toBe('Edited by admin');
      expect(res.body.data.status).toBe('archived');

      const stored = await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } });
      expect(stored.title).toBe('Edited by admin');
      expect(stored.status).toBe('archived');
      expect(stored.createdByUserId).toBe(owner.id);
    });

    it('returns 404 for a missing id', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');

      const res = await request(app)
        .patch(`/experiences/${MISSING_ID}`)
        .set('Authorization', authOf(owner))
        .send({ title: 'Ghost' });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
      expect(res.body.message).toBe('Experience not found');
      expect(await prisma.experience.count()).toBe(0);
    });

    it('returns 404 (not 403) for a missing id even when the caller is admin', async () => {
      const admin = await seedAdminUser();

      const res = await request(app)
        .patch(`/experiences/${MISSING_ID}`)
        .set('Authorization', authOf(admin))
        .send({ title: 'Ghost' });

      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Experience not found');
    });
  });

  describe('PATCH /experiences/:id — multipart cover upload (R2: authorize BEFORE uploading to WordPress)', () => {
    function patchWithCover(id: string, auth: string) {
      return request(app)
        .patch(`/experiences/${id}`)
        .set('Authorization', auth)
        .field('title', 'Capa nova')
        .attach('cover', PNG_BYTES, { filename: 'cover.png', contentType: 'image/png' });
    }

    it('positive control: the owner can replace the cover; the uploaded URL is stored', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const exp = await seedPublishedExperience(owner.id);

      const res = await patchWithCover(exp.id, authOf(owner));

      expect(res.status).toBe(200);
      expect(res.body.data.coverUrl).toBe(UPLOADED_COVER_URL);
      expect(uploadMedia).toHaveBeenCalledTimes(1);
      expect(uploadMedia).toHaveBeenCalledWith(
        expect.objectContaining({
          mimeType: 'image/png',
          auth: ADMIN_AUTH,
          filename: expect.stringMatching(
            /^experience-cover-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/
          ),
        })
      );
      const stored = await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } });
      expect(stored.coverUrl).toBe(UPLOADED_COVER_URL);
      expect(stored.title).toBe('Capa nova');
    });

    it('positive control: an admin can replace someone else’s cover', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const admin = await seedAdminUser();
      const exp = await seedPublishedExperience(owner.id);

      const res = await patchWithCover(exp.id, authOf(admin));

      expect(res.status).toBe(200);
      expect(uploadMedia).toHaveBeenCalledTimes(1);
      const stored = await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } });
      expect(stored.coverUrl).toBe(UPLOADED_COVER_URL);
      expect(stored.createdByUserId).toBe(owner.id);
    });

    it('non-owner: 403, row unchanged and wordpressService.uploadMedia is NOT called', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const intruder = await seedUser({ firebaseUid: TEST_UIDS.user2, name: 'Intruder' });
      const exp = await seedPublishedExperience(owner.id);
      const before = await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } });

      const res = await patchWithCover(exp.id, authOf(intruder));

      expect(res.status).toBe(403);
      expect(res.body.message).toBe('You can only edit your own experiences');
      expect(await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } })).toEqual(before);
      expect(uploadMedia).not.toHaveBeenCalled();
    });

    it('missing id: 404 and wordpressService.uploadMedia is NOT called', async () => {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user, name: 'Any user' });

      const res = await patchWithCover(MISSING_ID, authOf(user));

      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Experience not found');
      expect(uploadMedia).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /experiences/:id', () => {
    it('returns 401 without Authorization and keeps the row', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const exp = await seedPublishedExperience(owner.id);

      const res = await request(app).delete(`/experiences/${exp.id}`);

      expect(res.status).toBe(401);
      expect(await prisma.experience.count({ where: { id: exp.id } })).toBe(1);
    });

    it('lets the owner delete their experience (200) and removes the row', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const exp = await seedPublishedExperience(owner.id);

      const res = await request(app)
        .delete(`/experiences/${exp.id}`)
        .set('Authorization', authOf(owner));

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ deleted: true });
      expect(await prisma.experience.findUnique({ where: { id: exp.id } })).toBeNull();
    });

    it.each([
      ['another experience creator', { canCreate: true }],
      ['a plain registered user', { canCreate: false }],
    ])('returns 403 for %s and keeps the row intact', async (_label, { canCreate }) => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const intruder = canCreate
        ? await seedCreator(TEST_UIDS.user2, 'Intruder')
        : await seedUser({ firebaseUid: TEST_UIDS.user2, name: 'Intruder' });
      const exp = await seedPublishedExperience(owner.id);
      const before = await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } });

      const res = await request(app)
        .delete(`/experiences/${exp.id}`)
        .set('Authorization', authOf(intruder));

      expect(res.status).toBe(403);
      expect(res.body.error).toBe('FORBIDDEN');
      expect(res.body.message).toBe('You can only delete your own experiences');
      expect(await prisma.experience.findUniqueOrThrow({ where: { id: exp.id } })).toEqual(before);
    });

    it('lets an admin delete someone else’s experience (200)', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const admin = await seedAdminUser();
      const exp = await seedPublishedExperience(owner.id);

      const res = await request(app)
        .delete(`/experiences/${exp.id}`)
        .set('Authorization', authOf(admin));

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ deleted: true });
      expect(await prisma.experience.findUnique({ where: { id: exp.id } })).toBeNull();
    });

    it('returns 404 for a missing id and deletes nothing', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const other = await seedPublishedExperience(owner.id, { slug: 'outro-evento' });

      const res = await request(app)
        .delete(`/experiences/${MISSING_ID}`)
        .set('Authorization', authOf(owner));

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
      expect(res.body.message).toBe('Experience not found');
      expect(await prisma.experience.count({ where: { id: other.id } })).toBe(1);
    });

    it('a second DELETE of the same id returns 404 (not 200)', async () => {
      const owner = await seedCreator(TEST_UIDS.user, 'Owner');
      const exp = await seedPublishedExperience(owner.id);
      const auth = authOf(owner);

      const first = await request(app).delete(`/experiences/${exp.id}`).set('Authorization', auth);
      const second = await request(app).delete(`/experiences/${exp.id}`).set('Authorization', auth);

      expect(first.status).toBe(200);
      expect(second.status).toBe(404);
    });
  });
});
