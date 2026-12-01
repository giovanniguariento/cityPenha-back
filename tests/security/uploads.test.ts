import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import multer from 'multer';
import sharp from 'sharp';
import request from 'supertest';
import * as publishPressAuthorsHelper from '../../src/helpers/publishPressAuthors.helper';
import { prisma } from '../../src/lib/prisma';
import { wordpressService } from '../../src/services/wordpress.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedPublishedExperience, seedUser, TEST_UIDS } from '../helpers/seed';
import { restoreWordpressMocks, stubCategory } from '../helpers/wordpressMock';

/**
 * H9 — upload size limits, MIME validation and limiter ordering.
 *
 * Runs under `vitest.uploads.config.ts` (see `tests/setup/env.uploads.ts`): the `*_MAX_BYTES`
 * ceilings and upload rate limits are read at module load, so they are tightened for this
 * process only. Effective limits here:
 *
 *   SHORT_VIDEO_MAX_BYTES / ARTICLE_MEDIA_MAX_BYTES = 6 MiB  (Multer `fileSize`)
 *   thumbnail / article image ceiling               = 5 MiB  (fixed, checked *after* Multer)
 *   meta ceiling                                    = 512 KiB (fixed, checked *after* Multer)
 *   EXPERIENCE_COVER_MAX_BYTES / AVATAR_MAX_UPLOAD_BYTES = 1024 bytes
 *   SHORT_POST / ARTICLE_MEDIA / AVATAR / WRITE rate limits = 3 per user
 */

const MIB = 1024 * 1024;
const VIDEO_MAX = 6 * MIB;
const THUMB_MAX = 5 * MIB;
const META_MAX = 512 * 1024;
const SMALL_MAX = 1024;

const ADMIN_ENV = {
  ENV_API_WORDPRESS_ADMIN_USER: 'wp-admin-test',
  ENV_API_WORDPRESS_ADMIN_PASSWORD: 'app-password-test',
} as const;

const WP_ID = 7001;

/** 1x1 PNG (67 bytes) — a real image that sharp can decode. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
/** 2x2 JPEG generated with sharp — a real image for thumbnail controls. */
const TINY_JPEG = await sharp({
  create: { width: 2, height: 2, channels: 3, background: '#ffffff' },
})
  .jpeg()
  .toBuffer();
const PHP_PAYLOAD = Buffer.from('<?php system($_GET["c"]); ?>');

/** Generated WordPress filename: `<prefix>-<uuid>.<ext>` (never the client `originalname`). */
const SAFE_NAME = (prefix: string, ext: string) =>
  new RegExp(`^${prefix}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.${ext}$`);

function bytes(size: number): Buffer {
  return Buffer.alloc(size, 0x61);
}

/** Zero-pads real media to an exact byte size (decoders ignore trailing bytes). */
function padTo(buffer: Buffer, size: number): Buffer {
  return Buffer.concat([buffer, Buffer.alloc(size - buffer.length)]);
}

/** ISO BMFF `ftyp` box (major brand `isom`, compatible `isom`/`mp41`) + padding. */
function mp4(size: number): Buffer {
  const ftyp = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom', 'latin1'),
    Buffer.from([0x00, 0x00, 0x02, 0x00]),
    Buffer.from('isommp41', 'latin1'),
  ]);
  return padTo(ftyp, size);
}

/** Fields that make `POST /experiences` pass body validation. */
const VALID_EXPERIENCE_FIELDS = {
  title: 'Show na Orla',
  description: 'Música ao vivo',
  venue: 'Orla',
  startsAt: '2026-12-10T20:00:00.000Z',
} as const;

function uploadedFilenames(spy: AnySpy): string[] {
  return spy.mock.calls.map(([input]) => (input as { filename: string }).filename);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySpy = MockInstance<(...args: any[]) => any>;

interface Part {
  field: string;
  buffer: Buffer;
  filename: string;
  contentType: string;
}

interface UploadRoute {
  label: string;
  method: 'post' | 'patch';
  /** Experience id is only known at runtime (PATCH). */
  path: (ctx: Ctx) => string;
  /** Multipart field that carries the (primary) file. */
  field: string;
  /** Error message a MIME rejection must produce. */
  mimeMessage: RegExp;
  /** Mime a legitimate upload on this route would use. */
  goodMime: string;
}

interface Ctx {
  experienceId: string;
}

const UPLOAD_ROUTES: UploadRoute[] = [
  {
    label: 'POST /post/create (video)',
    method: 'post',
    path: () => '/post/create',
    field: 'video',
    mimeMessage: /Video must be MP4, WebM or QuickTime/,
    goodMime: 'video/mp4',
  },
  {
    label: 'POST /post/create (thumbnail)',
    method: 'post',
    path: () => '/post/create',
    field: 'thumbnail',
    mimeMessage: /Thumbnail must be JPEG, PNG or WebP/,
    goodMime: 'image/jpeg',
  },
  {
    label: 'POST /post/media',
    method: 'post',
    path: () => '/post/media',
    field: 'file',
    mimeMessage: /File must be JPEG, PNG, WebP, MP4, WebM or QuickTime/,
    goodMime: 'image/png',
  },
  {
    label: 'POST /experiences (cover)',
    method: 'post',
    path: () => '/experiences',
    field: 'cover',
    mimeMessage: /Cover must be JPEG, PNG or WebP/,
    goodMime: 'image/png',
  },
  {
    label: 'PATCH /experiences/:id (cover)',
    method: 'patch',
    path: (ctx) => `/experiences/${ctx.experienceId}`,
    field: 'cover',
    mimeMessage: /Cover must be JPEG, PNG or WebP/,
    goodMime: 'image/png',
  },
  {
    label: 'POST /user/me/avatar',
    method: 'post',
    path: () => '/user/me/avatar',
    field: 'file',
    mimeMessage: /Avatar must be a JPEG, PNG or WebP image/,
    goodMime: 'image/png',
  },
];

/** Routes where the *limiter runs before Multer* (what H9 asserts). */
const LIMITED_ROUTES = UPLOAD_ROUTES.filter((r) => r.field !== 'thumbnail');

const DANGEROUS_MIMES = [
  'image/svg+xml',
  'application/x-php',
  'text/html',
  'application/javascript',
  'application/x-msdownload',
];

describe('upload limits, MIME validation & limiter ordering (H9)', () => {
  const app = getTestApp();
  const savedEnv: Record<string, string | undefined> = {};

  let ctx: Ctx;
  let auth: string;
  let userId: string;
  let fetchSpy: AnySpy;
  let storageSpy: AnySpy;
  let wp: {
    uploadMedia: AnySpy;
    createPost: AnySpy;
    deleteMedia: AnySpy;
    getCategoriesById: AnySpy;
    userExists: AnySpy;
  };

  function expectNoWordpressCalls() {
    expect(fetchSpy, 'global fetch (WordPress REST) must not be called').not.toHaveBeenCalled();
    for (const [name, spy] of Object.entries(wp)) {
      expect(spy, `wordpressService.${name} must not be called`).not.toHaveBeenCalled();
    }
  }

  /** Multer never wrote a part to its memory storage ⇒ nothing was buffered. */
  function expectMulterNeverBuffered() {
    expect(storageSpy, 'Multer MemoryStorage._handleFile must not run').not.toHaveBeenCalled();
  }

  function sendUpload(route: UploadRoute, parts: Part[], token: string | null = auth) {
    let req = request(app)[route.method](route.path(ctx));
    if (token) req = req.set('Authorization', token);
    for (const p of parts) {
      req = req.attach(p.field, p.buffer, { filename: p.filename, contentType: p.contentType });
    }
    return req;
  }

  /** A multipart request with no file: cheap, but still consumes one limiter slot. */
  function sendEmptyMultipart(route: UploadRoute) {
    return request(app)
      [route.method](route.path(ctx))
      .set('Authorization', auth)
      .field('noop', '1');
  }

  function part(route: UploadRoute, buffer: Buffer, contentType: string, filename = 'upload.bin'): Part {
    return { field: route.field, buffer, filename, contentType };
  }

  async function countRows() {
    const [experiences, ledger] = await Promise.all([
      prisma.experience.count(),
      prisma.rewardLedger.count(),
    ]);
    return { experiences, ledger };
  }

  beforeEach(async () => {
    await resetAppTables();
    for (const key of Object.keys(ADMIN_ENV)) savedEnv[key] = process.env[key];
    Object.assign(process.env, ADMIN_ENV);

    // A creator allowed on every upload route (posts + experiences), linked to WordPress.
    const seeded = await seedUser({ firebaseUid: TEST_UIDS.user });
    const user = await prisma.user.update({
      where: { id: seeded.id },
      data: { canCreatePosts: true, canCreateExperiences: true, wordpressId: WP_ID },
    });
    userId = user.id;
    auth = bearerFor(user.firebaseUid, user.email);
    const experience = await seedPublishedExperience(user.id);
    ctx = { experienceId: experience.id };

    // Any real WordPress REST call becomes an observable failure.
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected WordPress fetch')) as unknown as AnySpy;
    wp = {
      uploadMedia: vi
        .spyOn(wordpressService, 'uploadMedia')
        .mockResolvedValue({ id: 11, sourceUrl: 'https://wp.test.local/wp-content/uploads/x.png' }),
      createPost: vi
        .spyOn(wordpressService, 'createPost')
        .mockResolvedValue({ id: 999, slug: 'created' }),
      deleteMedia: vi.spyOn(wordpressService, 'deleteMedia').mockResolvedValue(undefined),
      getCategoriesById: vi
        .spyOn(wordpressService, 'getCategoriesById')
        .mockResolvedValue([stubCategory(1, 'Geral', 'geral')]),
      userExists: vi.spyOn(wordpressService, 'userExists').mockResolvedValue(true),
    };
    // Every Multer instance in the app shares MemoryStorage's prototype.
    const storageProto = Object.getPrototypeOf(multer.memoryStorage()) as {
      _handleFile: (...args: unknown[]) => unknown;
    };
    storageSpy = vi.spyOn(storageProto, '_handleFile') as unknown as AnySpy;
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

  it('runs with the tightened env from env.uploads.ts (guards against the wrong config)', () => {
    expect(process.env.SHORT_VIDEO_MAX_BYTES).toBe(String(VIDEO_MAX));
    expect(process.env.EXPERIENCE_COVER_MAX_BYTES).toBe(String(SMALL_MAX));
    expect(process.env.AVATAR_MAX_UPLOAD_BYTES).toBe(String(SMALL_MAX));
    expect(process.env.SHORT_POST_RATE_LIMIT).toBe('3');
    expect(process.env.ARTICLE_MEDIA_UPLOAD_RATE_LIMIT).toBe('3');
    expect(process.env.AVATAR_UPLOAD_RATE_LIMIT).toBe('3');
    expect(process.env.WRITE_RATE_LIMIT_MAX).toBe('3');
  });

  // ─── Positive controls: the harness really reaches the upload pipeline ─────────────────
  describe('controls (a legitimate upload is NOT blocked by these checks)', () => {
    it('POST /post/create accepts a small MP4 + thumbnail + meta and reaches WordPress', async () => {
      const meta = Buffer.from(
        JSON.stringify({ type: 'video', categoryId: 1, descriptionText: 'Legenda do vídeo' })
      );
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('video', mp4(2048), { filename: 'clip.mp4', contentType: 'video/mp4' })
        .attach('thumbnail', padTo(TINY_JPEG, 2048), { filename: 'poster.jpg', contentType: 'image/jpeg' })
        .attach('meta', meta, { filename: 'meta.json', contentType: 'application/json' });

      expect(res.status).toBe(200);
      expect(storageSpy).toHaveBeenCalledTimes(3);
      expect(wp.uploadMedia).toHaveBeenCalledTimes(2);
      expect(wp.createPost).toHaveBeenCalledTimes(1);
      const [videoName, posterName] = uploadedFilenames(wp.uploadMedia);
      expect(videoName).toMatch(SAFE_NAME('short', 'mp4'));
      expect(posterName).toMatch(SAFE_NAME('short-poster', 'jpg'));
      expect(wp.uploadMedia.mock.calls.map(([input]) => input.mimeType)).toEqual([
        'video/mp4',
        'image/jpeg',
      ]);
    });

    it('POST /post/create accepts a video one byte under SHORT_VIDEO_MAX_BYTES', async () => {
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('video', mp4(VIDEO_MAX - 1), { filename: 'clip.mp4', contentType: 'video/mp4' })
        .attach(
          'meta',
          Buffer.from(JSON.stringify({ type: 'video', categoryId: 1, descriptionText: 'ok' })),
          { filename: 'meta.json', contentType: 'application/json' }
        );
      expect(res.status).toBe(200);
      expect(wp.uploadMedia).toHaveBeenCalledTimes(1);
    });

    it('POST /post/media accepts a small PNG and forwards it to WordPress', async () => {
      const res = await request(app)
        .post('/post/media')
        .set('Authorization', auth)
        .attach('file', TINY_PNG, { filename: 'pic.png', contentType: 'image/png' });
      expect(res.status).toBe(200);
      expect(res.body.data.mimeType).toBe('image/png');
      expect(wp.uploadMedia).toHaveBeenCalledTimes(1);
      expect(uploadedFilenames(wp.uploadMedia)[0]).toMatch(SAFE_NAME('article-image', 'png'));
    });

    it('POST /experiences accepts a cover under EXPERIENCE_COVER_MAX_BYTES (reaches the WP upload)', async () => {
      let req = request(app).post('/experiences').set('Authorization', auth);
      for (const [key, value] of Object.entries(VALID_EXPERIENCE_FIELDS)) req = req.field(key, value);
      const res = await req.attach('cover', padTo(TINY_PNG, SMALL_MAX - 1), {
        filename: 'cover.png',
        contentType: 'image/png',
      });
      expect(res.body.message ?? '').not.toMatch(/exceeds the maximum size|Cover must be/);
      expect(res.status).toBe(201);
      expect(storageSpy).toHaveBeenCalledTimes(1);
      expect(wp.uploadMedia).toHaveBeenCalledTimes(1);
      expect(uploadedFilenames(wp.uploadMedia)[0]).toMatch(SAFE_NAME('experience-cover', 'png'));
    });

    it('POST /experiences validates the body BEFORE uploading the cover (invalid body → zero uploads)', async () => {
      const before = await countRows();
      const res = await request(app)
        .post('/experiences')
        .set('Authorization', auth)
        .attach('cover', TINY_PNG, { filename: 'cover.png', contentType: 'image/png' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toBe('startsAt is required');
      expectNoWordpressCalls();
      expect(await countRows()).toEqual(before);
    });

    it('POST /user/me/avatar accepts an image under AVATAR_MAX_UPLOAD_BYTES', async () => {
      const unlinked = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const res = await request(app)
        .post('/user/me/avatar')
        .set('Authorization', bearerFor(unlinked.firebaseUid, unlinked.email))
        .attach('file', padTo(TINY_PNG, SMALL_MAX - 1), { filename: 'me.png', contentType: 'image/png' });
      // User 2 has no WordPress link: the controller stops there — proof the middleware passed.
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/no linked WordPress account/);
      expect(storageSpy).toHaveBeenCalledTimes(1);
      expectNoWordpressCalls();
    });
  });

  // ─── Size limits ───────────────────────────────────────────────────────────────────────
  describe('size limits', () => {
    it('POST /post/create rejects a video above SHORT_VIDEO_MAX_BYTES with zero WordPress calls', async () => {
      const before = await countRows();
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('video', bytes(VIDEO_MAX + 1), { filename: 'clip.mp4', contentType: 'video/mp4' })
        .attach(
          'meta',
          Buffer.from(JSON.stringify({ type: 'video', categoryId: 1, descriptionText: 'x' })),
          { filename: 'meta.json', contentType: 'application/json' }
        );

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toBe(`Upload exceeds the maximum size of ${VIDEO_MAX} bytes`);
      expectNoWordpressCalls();
      expect(await countRows()).toEqual(before);
    });

    it('POST /post/create rejects a thumbnail above 5 MiB (video itself is within limit)', async () => {
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('video', bytes(1024), { filename: 'clip.mp4', contentType: 'video/mp4' })
        .attach('thumbnail', bytes(THUMB_MAX + 1), { filename: 'p.jpg', contentType: 'image/jpeg' })
        .attach(
          'meta',
          Buffer.from(JSON.stringify({ type: 'video', categoryId: 1, descriptionText: 'x' })),
          { filename: 'meta.json', contentType: 'application/json' }
        );

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toBe(
        `Thumbnail exceeds the maximum size of ${THUMB_MAX} bytes`
      );
      expectNoWordpressCalls();
    });

    it('POST /post/create accepts a thumbnail of exactly 5 MiB (boundary is inclusive)', async () => {
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('video', mp4(1024), { filename: 'clip.mp4', contentType: 'video/mp4' })
        .attach('thumbnail', padTo(TINY_JPEG, THUMB_MAX), { filename: 'p.jpg', contentType: 'image/jpeg' })
        .attach(
          'meta',
          Buffer.from(JSON.stringify({ type: 'video', categoryId: 1, descriptionText: 'x' })),
          { filename: 'meta.json', contentType: 'application/json' }
        );
      expect(res.status).toBe(200);
    });

    it('POST /post/create rejects a meta blob above 512 KiB', async () => {
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('video', bytes(1024), { filename: 'clip.mp4', contentType: 'video/mp4' })
        .attach('meta', bytes(META_MAX + 1), { filename: 'meta.json', contentType: 'application/json' });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe(`Meta exceeds the maximum size of ${META_MAX} bytes`);
      expectNoWordpressCalls();
    });

    it('POST /post/create (article) rejects an oversized thumbnail without a video part', async () => {
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('thumbnail', bytes(THUMB_MAX + 1), { filename: 'p.jpg', contentType: 'image/jpeg' })
        .attach(
          'meta',
          Buffer.from(
            JSON.stringify({ type: 'article', categoryId: 1, contentHtml: '<p>corpo</p>', title: 't' })
          ),
          { filename: 'meta.json', contentType: 'application/json' }
        );
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Thumbnail exceeds the maximum size/);
      expectNoWordpressCalls();
    });

    it('POST /post/media rejects a video above ARTICLE_MEDIA_MAX_BYTES', async () => {
      const res = await request(app)
        .post('/post/media')
        .set('Authorization', auth)
        .attach('file', bytes(VIDEO_MAX + 1), { filename: 'big.mp4', contentType: 'video/mp4' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toBe(`Upload exceeds the maximum size of ${VIDEO_MAX} bytes`);
      expectNoWordpressCalls();
    });

    it('POST /post/media rejects an image above 5 MiB even though the article ceiling is higher', async () => {
      const res = await request(app)
        .post('/post/media')
        .set('Authorization', auth)
        .attach('file', bytes(THUMB_MAX + 1), { filename: 'big.png', contentType: 'image/png' });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe(`Image exceeds the maximum size of ${THUMB_MAX} bytes`);
      expectNoWordpressCalls();
    });

    it('POST /experiences rejects a cover above EXPERIENCE_COVER_MAX_BYTES and creates nothing', async () => {
      const before = await countRows();
      const res = await request(app)
        .post('/experiences')
        .set('Authorization', auth)
        .attach('cover', bytes(SMALL_MAX + 1), { filename: 'cover.png', contentType: 'image/png' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toBe(`Cover exceeds the maximum size of ${SMALL_MAX} bytes`);
      expectNoWordpressCalls();
      expect(await countRows()).toEqual(before);
    });

    it('PATCH /experiences/:id rejects a cover above the limit and leaves the row untouched', async () => {
      const before = await prisma.experience.findUniqueOrThrow({ where: { id: ctx.experienceId } });
      const res = await request(app)
        .patch(`/experiences/${ctx.experienceId}`)
        .set('Authorization', auth)
        .field('title', 'Hijacked title')
        .attach('cover', bytes(SMALL_MAX + 1), { filename: 'cover.png', contentType: 'image/png' });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe(`Cover exceeds the maximum size of ${SMALL_MAX} bytes`);
      expectNoWordpressCalls();
      const after = await prisma.experience.findUniqueOrThrow({ where: { id: ctx.experienceId } });
      expect(after).toEqual(before);
    });

    it('POST /user/me/avatar rejects an image above AVATAR_MAX_UPLOAD_BYTES', async () => {
      const res = await request(app)
        .post('/user/me/avatar')
        .set('Authorization', auth)
        .attach('file', bytes(SMALL_MAX + 1), { filename: 'me.png', contentType: 'image/png' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toBe(`Avatar exceeds the maximum size of ${SMALL_MAX} bytes`);
      expectNoWordpressCalls();
      const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
      expect(user.photoUrl).toBeNull();
    });

    it('rejects more files than the field allows (two avatars, two covers) cleanly', async () => {
      const avatar = await request(app)
        .post('/user/me/avatar')
        .set('Authorization', auth)
        .attach('file', TINY_PNG, { filename: 'a.png', contentType: 'image/png' })
        .attach('file', TINY_PNG, { filename: 'b.png', contentType: 'image/png' });
      expect(avatar.status).toBe(400);
      expect(avatar.body.error).toBe('VALIDATION_ERROR');

      const cover = await request(app)
        .post('/experiences')
        .set('Authorization', auth)
        .attach('cover', TINY_PNG, { filename: 'a.png', contentType: 'image/png' })
        .attach('cover', TINY_PNG, { filename: 'b.png', contentType: 'image/png' });
      expect(cover.status).toBe(400);
      expect(cover.body.error).toBe('VALIDATION_ERROR');
      expectNoWordpressCalls();
    });
  });

  // ─── MIME validation ───────────────────────────────────────────────────────────────────
  describe('MIME validation (declared Content-Type)', () => {
    const cases = UPLOAD_ROUTES.flatMap((route) =>
      DANGEROUS_MIMES.map((mime) => ({ label: route.label, route, mime }))
    );

    it.each(cases)('$label rejects $mime with zero WordPress calls', async ({ route, mime }) => {
      const before = await countRows();
      const res = await sendUpload(route, [part(route, TINY_PNG, mime, 'payload.bin')]);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toMatch(route.mimeMessage);
      expectNoWordpressCalls();
      expect(await countRows()).toEqual(before);
    });

    it.each(
      UPLOAD_ROUTES.filter((r) => r.field !== 'video').map((route) => ({ label: route.label, route }))
    )('$label rejects a wrong-kind MIME (video on image routes, PDF on article media)', async ({ route }) => {
      const wrongMime = route.label.includes('/post/media') ? 'application/pdf' : 'video/mp4';
      const res = await sendUpload(route, [part(route, TINY_PNG, wrongMime)]);
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(route.mimeMessage);
      expectNoWordpressCalls();
    });

    it('POST /post/create rejects a PHP payload declared as image/svg+xml in the meta part', async () => {
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('video', bytes(1024), { filename: 'clip.mp4', contentType: 'video/mp4' })
        .attach('meta', PHP_PAYLOAD, { filename: 'meta.svg', contentType: 'image/svg+xml' });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Meta must be a JSON blob');
      expectNoWordpressCalls();
    });

    it('POST /post/create rejects an unexpected multipart field name', async () => {
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('shell', PHP_PAYLOAD, { filename: 'shell.php', contentType: 'application/x-php' });
      expect(res.status).toBe(400);
      // Multer rejects unknown field names before the fileFilter runs.
      expect(res.body.message).toBe('Upload error: Unexpected field');
      expectNoWordpressCalls();
    });

    it('POST /post/media rejects a spoofed extension: shell.php declared as image/svg+xml', async () => {
      const res = await request(app)
        .post('/post/media')
        .set('Authorization', auth)
        .attach('file', PHP_PAYLOAD, { filename: 'shell.php', contentType: 'image/svg+xml' });
      expect(res.status).toBe(400);
      expectNoWordpressCalls();
    });

    it('POST /user/me/avatar rejects SVG even when the file is named avatar.png', async () => {
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      const res = await request(app)
        .post('/user/me/avatar')
        .set('Authorization', auth)
        .attach('file', svg, { filename: 'avatar.png', contentType: 'image/svg+xml' });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Avatar must be a JPEG, PNG or WebP image/);
      expectNoWordpressCalls();
    });
  });

  // ─── Spoofed content: the bytes are sniffed, the declared MIME / filename are not trusted ──
  describe('spoofed content: PHP payload declared as image/png (magic-byte sniffing)', () => {
    it('POST /post/media must reject a shell.php payload declared as image/png', async () => {
      const res = await request(app)
        .post('/post/media')
        .set('Authorization', auth)
        .attach('file', PHP_PAYLOAD, { filename: 'shell.php', contentType: 'image/png' });
      expect(res.status).toBe(400);
      expectNoWordpressCalls();
    });

    it('POST /post/create must reject a non-video payload declared as video/mp4 (.php name)', async () => {
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('video', PHP_PAYLOAD, { filename: 'clip.php', contentType: 'video/mp4' })
        .attach(
          'meta',
          Buffer.from(JSON.stringify({ type: 'video', categoryId: 1, descriptionText: 'x' })),
          { filename: 'meta.json', contentType: 'application/json' }
        );
      expect(res.status).toBe(400);
      expectNoWordpressCalls();
    });

    it('POST /experiences must reject a PHP payload declared as image/png cover', async () => {
      const res = await request(app)
        .post('/experiences')
        .set('Authorization', auth)
        .attach('cover', PHP_PAYLOAD, { filename: 'cover.png', contentType: 'image/png' });
      expect(res.status).toBe(400);
      expectNoWordpressCalls();
    });

    it('POST /user/me/avatar must answer 4xx (not 5xx) for a non-image declared as image/png', async () => {
      vi.spyOn(publishPressAuthorsHelper, 'getPublishPressAuthorAvatarAttachmentId').mockResolvedValue(
        null
      );
      const res = await request(app)
        .post('/user/me/avatar')
        .set('Authorization', auth)
        .attach('file', PHP_PAYLOAD, { filename: 'avatar.png', contentType: 'image/png' });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expectNoWordpressCalls();
    });

    it.each([
      { label: 'POST /post/create (video, video/webm)', field: 'video', mime: 'video/webm', message: /Video content is not a valid/ },
      { label: 'POST /post/create (video, video/quicktime)', field: 'video', mime: 'video/quicktime', message: /Video content is not a valid/ },
      { label: 'POST /post/create (thumbnail)', field: 'thumbnail', mime: 'image/jpeg', message: /Thumbnail content is not a valid/ },
    ])('$label rejects a PHP payload with VALIDATION_ERROR and zero WordPress calls', async ({ field, mime, message }) => {
      let req = request(app).post('/post/create').set('Authorization', auth);
      if (field === 'thumbnail') {
        req = req.attach('video', mp4(1024), { filename: 'clip.mp4', contentType: 'video/mp4' });
      }
      const res = await req
        .attach(field, PHP_PAYLOAD, { filename: 'x.php', contentType: mime })
        .attach(
          'meta',
          Buffer.from(JSON.stringify({ type: 'video', categoryId: 1, descriptionText: 'x' })),
          { filename: 'meta.json', contentType: 'application/json' }
        );
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toMatch(message);
      expectNoWordpressCalls();
    });

    it('POST /post/media forwards the verified type, not the declared one (real PNG declared as video/mp4)', async () => {
      const res = await request(app)
        .post('/post/media')
        .set('Authorization', auth)
        .attach('file', TINY_PNG, { filename: 'clip.mp4', contentType: 'video/mp4' });
      expect(res.status).toBe(200);
      expect(res.body.data.mimeType).toBe('image/png');
      expect(wp.uploadMedia.mock.calls[0][0].mimeType).toBe('image/png');
      expect(uploadedFilenames(wp.uploadMedia)[0]).toMatch(SAFE_NAME('article-image', 'png'));
    });

    it('POST /post/media never forwards the client filename (real PNG named shell.php)', async () => {
      const res = await request(app)
        .post('/post/media')
        .set('Authorization', auth)
        .attach('file', TINY_PNG, { filename: 'shell.php', contentType: 'image/png' });
      expect(res.status).toBe(200);
      const [name] = uploadedFilenames(wp.uploadMedia);
      expect(name).toMatch(SAFE_NAME('article-image', 'png'));
      expect(name).not.toContain('php');
    });

    it('POST /post/media rejects a PNG signature with a corrupt header (sharp cannot decode it)', async () => {
      const res = await request(app)
        .post('/post/media')
        .set('Authorization', auth)
        .attach('file', Buffer.concat([TINY_PNG.subarray(0, 8), PHP_PAYLOAD]), {
          filename: 'x.png',
          contentType: 'image/png',
        });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expectNoWordpressCalls();
    });

    it('POST /experiences rejects a PHP cover even with a valid body (content check, not just body)', async () => {
      const before = await countRows();
      let req = request(app).post('/experiences').set('Authorization', auth);
      for (const [key, value] of Object.entries(VALID_EXPERIENCE_FIELDS)) req = req.field(key, value);
      const res = await req.attach('cover', PHP_PAYLOAD, { filename: 'cover.png', contentType: 'image/png' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toBe('Cover content is not a valid JPEG, PNG or WebP image');
      expectNoWordpressCalls();
      expect(await countRows()).toEqual(before);
    });

    it('PATCH /experiences/:id rejects a PHP cover and leaves the row untouched', async () => {
      const before = await prisma.experience.findUniqueOrThrow({ where: { id: ctx.experienceId } });
      const res = await request(app)
        .patch(`/experiences/${ctx.experienceId}`)
        .set('Authorization', auth)
        .field('title', 'Hijacked title')
        .attach('cover', PHP_PAYLOAD, { filename: 'cover.png', contentType: 'image/png' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expectNoWordpressCalls();
      const after = await prisma.experience.findUniqueOrThrow({ where: { id: ctx.experienceId } });
      expect(after).toEqual(before);
    });

    it('PATCH /experiences/:id validates the body BEFORE uploading the cover', async () => {
      const res = await request(app)
        .patch(`/experiences/${ctx.experienceId}`)
        .set('Authorization', auth)
        .field('startsAt', 'not-a-date')
        .attach('cover', TINY_PNG, { filename: 'cover.png', contentType: 'image/png' });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('startsAt must be a valid ISO date');
      expectNoWordpressCalls();
    });
  });

  // ─── Auth gates run before Multer ──────────────────────────────────────────────────────
  describe('auth and permission gates run before Multer', () => {
    const oversize = (route: UploadRoute) => part(route, bytes(SMALL_MAX + 1), 'image/svg+xml');

    it.each(UPLOAD_ROUTES.map((route) => ({ label: route.label, route })))(
      '$label → 401 without a token, nothing buffered',
      async ({ route }) => {
        const res = await sendUpload(route, [oversize(route)], null);
        expect(res.status).toBe(401);
        expectMulterNeverBuffered();
        expectNoWordpressCalls();
      }
    );

    it.each(UPLOAD_ROUTES.filter((r) => !r.label.includes('/user/')).map((route) => ({ label: route.label, route })))(
      '$label → 403 for a user without creator permission, nothing buffered',
      async ({ route }) => {
        const plain = await seedUser({ firebaseUid: TEST_UIDS.user2 });
        const res = await sendUpload(
          route,
          [oversize(route)],
          bearerFor(plain.firebaseUid, plain.email)
        );
        // PATCH /experiences/:id has no permission gate (ownership is checked in the controller,
        // after Multer): it answers 400/403/404 depending on the payload — never a 2xx.
        if (route.method === 'patch') {
          expect(res.status).toBeGreaterThanOrEqual(400);
        } else {
          expect(res.status).toBe(403);
          expectMulterNeverBuffered();
        }
        expectNoWordpressCalls();
      }
    );
  });

  // ─── Limiter ordering: 429 before Multer buffers anything ──────────────────────────────
  describe('rate limiter runs before Multer', () => {
    it.each(LIMITED_ROUTES.map((route) => ({ label: route.label, route })))(
      '$label → 429 on the 4th request, payload never buffered, zero WordPress calls',
      async ({ route }) => {
        for (let i = 0; i < 3; i++) {
          const primed = await sendEmptyMultipart(route);
          expect(primed.status, `priming request #${i + 1}`).not.toBe(429);
        }
        expect(storageSpy).not.toHaveBeenCalled();

        // Would be a 400 (bad MIME) — or hit Multer's size ceiling — if Multer ran first.
        const res = await sendUpload(route, [part(route, bytes(SMALL_MAX + 1), 'application/x-php')]);

        expect(res.status).toBe(429);
        expect(res.body.error).toBe('TOO_MANY_REQUESTS');
        expectMulterNeverBuffered();
        expectNoWordpressCalls();
      }
    );

    it.each(LIMITED_ROUTES.map((route) => ({ label: route.label, route })))(
      '$label → a legitimate payload is also refused with 429 once the limit is hit',
      async ({ route }) => {
        for (let i = 0; i < 3; i++) await sendEmptyMultipart(route);
        const res = await sendUpload(route, [part(route, TINY_PNG, route.goodMime, 'ok.png')]);
        expect(res.status).toBe(429);
        expectMulterNeverBuffered();
        expectNoWordpressCalls();
      }
    );

    it('POST /post/create → 429 with a large (over-limit) video body, without buffering it', async () => {
      for (let i = 0; i < 3; i++) {
        await request(app).post('/post/create').set('Authorization', auth).field('noop', '1');
      }
      const res = await request(app)
        .post('/post/create')
        .set('Authorization', auth)
        .attach('video', bytes(VIDEO_MAX + 1), { filename: 'clip.mp4', contentType: 'video/mp4' });
      expect(res.status).toBe(429);
      expect(res.body.message).toMatch(/Too many short posts/);
      expectMulterNeverBuffered();
      expectNoWordpressCalls();
    });

    it('limits are per user: one user hitting 429 does not lock out another', async () => {
      const route = UPLOAD_ROUTES.find((r) => r.label === 'POST /user/me/avatar')!;
      for (let i = 0; i < 3; i++) await sendEmptyMultipart(route);
      const blocked = await sendUpload(route, [part(route, TINY_PNG, 'image/png')]);
      expect(blocked.status).toBe(429);

      const other = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const res = await sendUpload(
        route,
        [part(route, bytes(SMALL_MAX + 1), 'image/png')],
        bearerFor(other.firebaseUid, other.email)
      );
      // Not throttled: reaches Multer and is rejected on size instead.
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Avatar exceeds the maximum size/);
    });

    it('rejected (invalid) uploads still consume limiter slots', async () => {
      const route = UPLOAD_ROUTES.find((r) => r.label === 'POST /post/media')!;
      for (let i = 0; i < 3; i++) {
        const bad = await sendUpload(route, [part(route, TINY_PNG, 'image/svg+xml')]);
        expect(bad.status).toBe(400);
      }
      const res = await sendUpload(route, [part(route, TINY_PNG, 'image/png', 'ok.png')]);
      expect(res.status).toBe(429);
      expectNoWordpressCalls();
    });
  });
});
