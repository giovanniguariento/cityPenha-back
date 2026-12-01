import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

// The OG limiter reads its env once, at module load (default 30/min/IP). This file issues more requests than
// that on purpose (every validation / SSRF case), so raise it BEFORE the app is imported. The 429 behavior of
// the limiter itself is covered in tests/security/rate-limits.test.ts.
const previousOgMax = vi.hoisted(() => {
  const previous = process.env.OG_IMAGE_RATE_LIMIT_MAX;
  process.env.OG_IMAGE_RATE_LIMIT_MAX = '10000';
  return previous;
});

import { createCanvas } from '@napi-rs/canvas';
import { logger } from '../../src/lib/logger';
import { prisma } from '../../src/lib/prisma';
import { generateOgImage } from '../../src/services/og-image.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Sitemap (GET /sitemap/posts, GET /sitemap/slugs)
//
// The service reads WordPress tables (`wp_posts`, `wp_term_*`, `wp_postmeta`) through Prisma. They are
// not part of the Prisma migrations, so `citypenha_test` does not have them. To exercise the real SQL filters
// (status / type / empty slug / ordering) this suite creates MINIMAL versions of those tables for its own
// duration and drops them afterwards. If a real WordPress schema is already present in the database the
// suite refuses to touch it and skips the table-backed cases.
// ─────────────────────────────────────────────────────────────────────────────────────────────

const WP_TABLES = ['wp_posts', 'wp_postmeta', 'wp_term_relationships', 'wp_term_taxonomy', 'wp_terms'] as const;

const WP_DDL: string[] = [
  `CREATE TABLE wp_posts (
    ID BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    post_title TEXT NOT NULL,
    post_excerpt TEXT NOT NULL,
    post_content LONGTEXT NOT NULL,
    post_status VARCHAR(20) NOT NULL DEFAULT 'publish',
    post_name VARCHAR(200) NOT NULL DEFAULT '',
    post_type VARCHAR(20) NOT NULL DEFAULT 'post',
    post_modified_gmt DATETIME NOT NULL DEFAULT '1970-01-01 00:00:00',
    post_date_gmt DATETIME NOT NULL DEFAULT '1970-01-01 00:00:00'
  )`,
  `CREATE TABLE wp_postmeta (
    meta_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    post_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
    meta_key VARCHAR(255) NULL,
    meta_value LONGTEXT NULL
  )`,
  `CREATE TABLE wp_term_relationships (
    object_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
    term_taxonomy_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
    term_order INT NOT NULL DEFAULT 0,
    PRIMARY KEY (object_id, term_taxonomy_id)
  )`,
  `CREATE TABLE wp_term_taxonomy (
    term_taxonomy_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    term_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
    taxonomy VARCHAR(32) NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE wp_terms (
    term_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    slug VARCHAR(200) NOT NULL DEFAULT ''
  )`,
];

const UPLOADS = 'https://cdn.test/wp-content/uploads/2026/11';
const SELF_HOSTED_VIDEO = `<figure class="wp-block-video"><video controls poster="${UPLOADS}/poster.jpg" src="${UPLOADS}/clip.mp4"></video></figure>`;
const YOUTUBE_EMBED =
  '<figure class="wp-block-embed"><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" width="560" height="315"></iframe></figure>';

interface PostSeed {
  id: number;
  slug: string;
  status?: string;
  type?: string;
  title?: string;
  excerpt?: string;
  content?: string;
  modified?: string;
}

async function insertPost(p: PostSeed): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO wp_posts (ID, post_title, post_excerpt, post_content, post_status, post_name, post_type, post_modified_gmt, post_date_gmt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    p.id,
    p.title ?? `Título ${p.id}`,
    p.excerpt ?? '',
    p.content ?? '<p>Conteúdo do post.</p>',
    p.status ?? 'publish',
    p.slug,
    p.type ?? 'post',
    p.modified ?? '2026-11-10 12:00:00',
    p.modified ?? '2026-11-10 12:00:00'
  );
}

async function insertMeta(postId: number, key: string, value: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    'INSERT INTO wp_postmeta (post_id, meta_key, meta_value) VALUES (?, ?, ?)',
    postId,
    key,
    value
  );
}

async function insertCategoryRelations(
  postId: number,
  entries: Array<{ taxonomyId: number; termId: number; taxonomy: string; slug: string; order: number }>
): Promise<void> {
  for (const e of entries) {
    await prisma.$executeRawUnsafe(
      'INSERT IGNORE INTO wp_terms (term_id, slug) VALUES (?, ?)',
      e.termId,
      e.slug
    );
    await prisma.$executeRawUnsafe(
      'INSERT IGNORE INTO wp_term_taxonomy (term_taxonomy_id, term_id, taxonomy) VALUES (?, ?, ?)',
      e.taxonomyId,
      e.termId,
      e.taxonomy
    );
    await prisma.$executeRawUnsafe(
      'INSERT INTO wp_term_relationships (object_id, term_taxonomy_id, term_order) VALUES (?, ?, ?)',
      postId,
      e.taxonomyId,
      e.order
    );
  }
}

describe('GET /sitemap/posts and /sitemap/slugs (L4 / Stage B5)', () => {
  const app = getTestApp();
  let ownsWpTables = false;

  beforeAll(async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ n: bigint | number }>>(
      `SELECT COUNT(*) AS n FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name IN (${WP_TABLES.map(() => '?').join(',')})`,
      ...WP_TABLES
    );
    let existing = Number(rows[0]?.n ?? 0);
    if (existing > 0) {
      // A previous run killed before `afterAll` leaves OUR minimal tables behind. They are recognizable because a
      // real WordPress `wp_posts` always has `post_author`; ours does not. Only then is it safe to recycle them.
      const real = await prisma.$queryRawUnsafe<Array<{ n: bigint | number }>>(
        `SELECT COUNT(*) AS n FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = 'wp_posts' AND column_name = 'post_author'`
      );
      if (Number(real[0]?.n ?? 0) === 0) {
        for (const table of WP_TABLES) await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${table}`);
        existing = 0;
      }
    }
    if (existing === 0) {
      for (const ddl of WP_DDL) await prisma.$executeRawUnsafe(ddl);
      ownsWpTables = true;
    }
  });

  afterAll(async () => {
    if (ownsWpTables) {
      for (const table of WP_TABLES) await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${table}`);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('backed by (minimal) WordPress tables', () => {
    beforeEach(async (ctx) => {
      await resetAppTables();
      if (!ownsWpTables) {
        ctx.skip('a real WordPress schema is present in the test database; refusing to modify it');
      }
      for (const table of WP_TABLES) await prisma.$executeRawUnsafe(`DELETE FROM ${table}`);
    });

    it('lists ONLY publish posts of type post with a non-empty slug', async () => {
      await insertPost({ id: 1, slug: 'publicado-ok' });
      await insertPost({ id: 2, slug: 'rascunho', status: 'draft' });
      await insertPost({ id: 3, slug: 'pendente', status: 'pending' });
      await insertPost({ id: 4, slug: 'lixeira', status: 'trash' });
      await insertPost({ id: 5, slug: 'privado', status: 'private' });
      await insertPost({ id: 6, slug: 'agendado', status: 'future' });
      await insertPost({ id: 7, slug: '', status: 'publish' }); // published but no slug
      await insertPost({ id: 8, slug: '', status: 'auto-draft' });
      await insertPost({ id: 9, slug: 'pagina-institucional', type: 'page' });
      await insertPost({ id: 10, slug: 'anexo', type: 'attachment', status: 'inherit' });

      const posts = await request(app).get('/sitemap/posts');
      const slugs = await request(app).get('/sitemap/slugs');

      expect(posts.status).toBe(200);
      expect(posts.body.data.posts.map((p: { slug: string }) => p.slug)).toEqual(['publicado-ok']);
      expect(slugs.status).toBe(200);
      expect(slugs.body.data.posts).toEqual([{ slug: 'publicado-ok', categorySlug: 'geral' }]);
    });

    it('returns an empty list (not an error) when no post is publishable', async () => {
      await insertPost({ id: 1, slug: 'rascunho', status: 'draft' });

      const res = await request(app).get('/sitemap/posts');

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ posts: [] });
    });

    it('orders by last modification (newest first) and formats lastmod as YYYY-MM-DD (GMT)', async () => {
      await insertPost({ id: 1, slug: 'antigo', modified: '2026-01-05 23:59:59' });
      await insertPost({ id: 2, slug: 'recente', modified: '2026-11-20 00:00:01' });
      await insertPost({ id: 3, slug: 'meio', modified: '2026-06-15 12:00:00' });

      const res = await request(app).get('/sitemap/posts');

      expect(res.status).toBe(200);
      expect(res.body.data.posts.map((p: { slug: string; lastmod: string }) => [p.slug, p.lastmod])).toEqual([
        ['recente', '2026-11-20'],
        ['meio', '2026-06-15'],
        ['antigo', '2026-01-05'],
      ]);
    });

    it('resolves the first CATEGORY term (ignoring tags) and falls back to "geral"', async () => {
      await insertPost({ id: 1, slug: 'com-categoria', modified: '2026-11-02 10:00:00' });
      await insertPost({ id: 2, slug: 'sem-categoria', modified: '2026-11-01 10:00:00' });
      await insertCategoryRelations(1, [
        { taxonomyId: 10, termId: 100, taxonomy: 'post_tag', slug: 'tag-x', order: 0 },
        { taxonomyId: 11, termId: 101, taxonomy: 'category', slug: 'saude', order: 1 },
        { taxonomyId: 12, termId: 102, taxonomy: 'category', slug: 'esporte', order: 2 },
      ]);

      const res = await request(app).get('/sitemap/posts');

      expect(res.status).toBe(200);
      expect(res.body.data.posts.map((p: { slug: string; categorySlug: string }) => [p.slug, p.categorySlug])).toEqual([
        ['com-categoria', 'saude'],
        ['sem-categoria', 'geral'],
      ]);
    });

    it('wordCount counts visible body words only (scripts, styles and media are ignored)', async () => {
      await insertPost({
        id: 1,
        slug: 'contagem',
        content: `<p>Um dois três quatro</p><script>var oculto = 1 2 3</script><style>.x { y: z }</style><video src="${UPLOADS}/a.mp4"></video>`,
      });

      const res = await request(app).get('/sitemap/posts');

      expect(res.body.data.posts[0].wordCount).toBe(4);
    });

    describe('video fields (only single-video watch pages)', () => {
      async function sitemapEntry(slug: string) {
        const res = await request(app).get('/sitemap/posts');
        expect(res.status).toBe(200);
        const entry = res.body.data.posts.find((p: { slug: string }) => p.slug === slug);
        expect(entry, `entry ${slug}`).toBeDefined();
        return entry as Record<string, unknown>;
      }

      it('a single self-hosted <video> exposes title, description (excerpt), thumbnail (poster) and contentUrl', async () => {
        await insertPost({
          id: 1,
          slug: 'video-proprio',
          title: 'Vídeo da Penha',
          excerpt: '<p>Resumo do vídeo</p>',
          content: SELF_HOSTED_VIDEO,
        });

        const entry = await sitemapEntry('video-proprio');

        expect(entry.video).toEqual({
          title: 'Vídeo da Penha',
          description: 'Resumo do vídeo',
          thumbnailUrl: `${UPLOADS}/poster.jpg`,
          contentUrl: `${UPLOADS}/clip.mp4`,
        });
        expect(entry.video).not.toHaveProperty('embedUrl');
      });

      it('a single YouTube <iframe> exposes embedUrl + derived thumbnail, with the title as description fallback', async () => {
        await insertPost({ id: 1, slug: 'video-youtube', title: 'Aula no YouTube', excerpt: '', content: YOUTUBE_EMBED });

        const entry = await sitemapEntry('video-youtube');

        expect(entry.video).toMatchObject({
          title: 'Aula no YouTube',
          description: 'Aula no YouTube',
          embedUrl: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
          thumbnailUrl: expect.stringContaining('https://i.ytimg.com/vi/dQw4w9WgXcQ/'),
        });
        expect(entry.video).not.toHaveProperty('contentUrl');
      });

      it('a self-hosted video without poster uses the featured image resolved from postmeta', async () => {
        await insertPost({
          id: 1,
          slug: 'video-sem-poster',
          title: 'Sem poster',
          content: `<video controls src="${UPLOADS}/clip.mp4"></video>`,
        });
        await insertMeta(1, '_thumbnail_id', '777');
        await insertMeta(777, '_wp_attached_file', '2026/11/capa.jpg');

        const entry = await sitemapEntry('video-sem-poster');

        expect(entry.video).toMatchObject({
          thumbnailUrl: 'https://cdn.test/wp-content/uploads/2026/11/capa.jpg',
          contentUrl: `${UPLOADS}/clip.mp4`,
        });
      });

      it('omits `video` when no thumbnail can be resolved (Google requires one)', async () => {
        await insertPost({ id: 1, slug: 'video-sem-thumb', content: `<video controls src="${UPLOADS}/clip.mp4"></video>` });

        const entry = await sitemapEntry('video-sem-thumb');

        expect(entry).not.toHaveProperty('video');
      });

      it('omits `video` for non-watch pages: text article, video + text, two players, video + image', async () => {
        await insertPost({ id: 1, slug: 'so-texto', content: '<p>Apenas texto.</p>' });
        await insertPost({ id: 2, slug: 'video-e-texto', content: `${SELF_HOSTED_VIDEO}<p>Texto explicativo.</p>` });
        await insertPost({ id: 3, slug: 'dois-players', content: `${SELF_HOSTED_VIDEO}${YOUTUBE_EMBED}` });
        await insertPost({ id: 4, slug: 'video-e-imagem', content: `${SELF_HOSTED_VIDEO}<img src="${UPLOADS}/x.jpg" />` });

        const res = await request(app).get('/sitemap/posts');

        expect(res.status).toBe(200);
        expect(res.body.data.posts).toHaveLength(4);
        for (const entry of res.body.data.posts as Array<Record<string, unknown>>) {
          expect(entry, String(entry.slug)).not.toHaveProperty('video');
        }
      });

      it('omits `video` when the post title is empty (title is mandatory in the video sitemap)', async () => {
        await insertPost({ id: 1, slug: 'video-sem-titulo', title: '   ', content: SELF_HOSTED_VIDEO });

        const entry = await sitemapEntry('video-sem-titulo');

        expect(entry).not.toHaveProperty('video');
      });
    });
  });

  describe('failure handling', () => {
    beforeEach(async () => {
      await resetAppTables();
    });

    // Characterization: this documents CURRENT behavior, it is not necessarily the desired one. Any database
    // failure is caught, logged and turned into an empty list with HTTP 200, so a transient outage makes the
    // sitemap look valid-but-empty (crawlers may de-index) instead of failing with a 5xx.
    it('a database error is swallowed: 200 with an empty list (characterization)', async () => {
      const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      vi.spyOn(prisma.wp_posts, 'findMany').mockRejectedValue(new Error('connection lost'));

      const posts = await request(app).get('/sitemap/posts');
      const slugs = await request(app).get('/sitemap/slugs');

      expect(posts.status).toBe(200);
      expect(posts.body.data).toEqual({ posts: [] });
      expect(slugs.status).toBe(200);
      expect(slugs.body.data).toEqual({ posts: [] });
      // The failure is not silent for operators: it is logged with the original error.
      expect(errorLog).toHaveBeenCalledTimes(2);
      expect(errorLog.mock.calls.map((c) => c[1])).toEqual([
        'Failed to list sitemap posts',
        'Failed to list published post slugs',
      ]);
      expect((errorLog.mock.calls[0]![0] as { err: Error }).err.message).toBe('connection lost');
    });

    it('characterization: a failure in a LATER query discards the whole result (200 with an empty list)', async () => {
      vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      vi.spyOn(prisma.wp_posts, 'findMany').mockResolvedValue([
        {
          ID: 1n,
          post_name: 'ok',
          post_title: 'Ok',
          post_excerpt: '',
          post_content: '<p>texto</p>',
          post_modified_gmt: new Date('2026-11-10T12:00:00Z'),
          post_date_gmt: new Date('2026-11-10T12:00:00Z'),
        },
      ] as never);
      vi.spyOn(prisma.wp_term_relationships, 'findMany').mockRejectedValue(new Error('relationships table gone'));

      const res = await request(app).get('/sitemap/posts');

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ posts: [] });
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// OG image (GET /og-image)
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('GET /og-image (L4 / Stage B5)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (previousOgMax === undefined) delete process.env.OG_IMAGE_RATE_LIMIT_MAX;
    else process.env.OG_IMAGE_RATE_LIMIT_MAX = previousOgMax;
    await disconnectPrisma();
  });

  /** fetch that fails the test if the code under test ever reaches the network. */
  function forbidFetch() {
    return vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
  }

  function isJpeg(body: unknown): boolean {
    return Buffer.isBuffer(body) && body.length > 1000 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
  }

  function pngBuffer(): Buffer {
    const canvas = createCanvas(8, 8);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#00aa00';
    ctx.fillRect(0, 0, 8, 8);
    return canvas.toBuffer('image/png');
  }

  describe('query validation (Zod)', () => {
    const invalidQueries: Array<[string, Record<string, string | string[]>]> = [
      ['missing title', {}],
      ['empty title', { title: '' }],
      ['whitespace-only title (trimmed to empty)', { title: '    ' }],
      ['title longer than 200 chars', { title: 'a'.repeat(201) }],
      ['description longer than 500 chars', { title: 'ok', description: 'd'.repeat(501) }],
      ['date longer than 64 chars', { title: 'ok', date: '2'.repeat(65) }],
      ['imageUrl that is not a URL', { title: 'ok', imageUrl: 'not-a-url' }],
      ['imageUrl that is empty', { title: 'ok', imageUrl: '' }],
      ['repeated title parameter (array)', { title: ['a', 'b'] }],
    ];

    it.each(invalidQueries)('returns 400 and never touches the network: %s', async (_label, query) => {
      const fetchSpy = forbidFetch();

      const res = await request(app).get('/og-image').query(query);

      expect(res.status).toBe(400);
      expect(res.type).toBe('text/plain');
      expect(res.text).toBe('Invalid query parameters');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('accepts the exact upper bounds (title 200, description 500, date 64) and renders a JPEG', async () => {
      forbidFetch();

      const res = await request(app)
        .get('/og-image')
        .query({ title: 'T'.repeat(200), description: 'd'.repeat(500), date: '2'.repeat(64) })
        .buffer(true)
        .parse(binaryParser);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/image\/jpeg/);
      expect(res.headers['cache-control']).toBe('public, max-age=1800');
      expect(isJpeg(res.body)).toBe(true);
    });

    it('description and date are optional (title alone is enough)', async () => {
      forbidFetch();

      const res = await request(app).get('/og-image').query({ title: 'Só o título' }).buffer(true).parse(binaryParser);

      expect(res.status).toBe(200);
      expect(isJpeg(res.body)).toBe(true);
    });
  });

  function binaryParser(r: NodeJS.ReadableStream, cb: (err: Error | null, body: Buffer) => void) {
    const chunks: Buffer[] = [];
    r.on('data', (c: Buffer) => chunks.push(c));
    r.on('end', () => cb(null, Buffer.concat(chunks)));
  }

  describe('SSRF protection for imageUrl', () => {
    const blockedUrls = [
      'http://127.0.0.1/x.png',
      'http://localhost/x.png',
      'http://[::1]/x.png',
      'http://[::ffff:7f00:1]/x.png', // ::ffff:127.0.0.1 as normalized by WHATWG URL
      'http://[::ffff:a9fe:a9fe]/meta', // ::ffff:169.254.169.254
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://10.0.0.5/internal.png',
      'http://192.168.1.10/router.png',
      'ftp://example.com/x.png',
      'file:///etc/passwd',
    ];

    // Current contract at the ROUTE: an unsafe imageUrl is rejected up-front with 400 (text), before any image
    // work. It is "safe" (never 500, never fetched) but it is NOT a silent fallback to the gradient background.
    it.each(blockedUrls)('route rejects %s with 400 and never calls fetch', async (imageUrl) => {
      const fetchSpy = forbidFetch();

      const res = await request(app).get('/og-image').query({ title: 'Notícia', imageUrl });

      expect(res.status).toBe(400);
      expect(res.status).not.toBe(500);
      expect(res.type).toBe('text/plain');
      expect(res.text).not.toMatch(/Invalid query parameters/); // it is the URL guard talking, not Zod
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    // The renderer has its own, second line of defense: if an unsafe URL ever reaches it, it falls back to the
    // dark-gradient background and still produces an image — without fetching.
    it.each(blockedUrls)('generateOgImage falls back to the gradient background for %s (JPEG, no fetch)', async (imageUrl) => {
      const fetchSpy = forbidFetch();

      const image = await generateOgImage({ title: 'Notícia', description: '', date: '', imageUrl });

      expect(isJpeg(image)).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('falls back to an image (200, never 500) when a SAFE imageUrl cannot be downloaded', async () => {
      const failing = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));

      const unreachable = await request(app)
        .get('/og-image')
        .query({ title: 'Falha de rede', imageUrl: 'https://images.example.com/unreachable.png' })
        .buffer(true)
        .parse(binaryParser);
      expect(unreachable.status).toBe(200);
      expect(isJpeg(unreachable.body)).toBe(true);
      expect(failing).toHaveBeenCalledTimes(1);

      failing.mockResolvedValue(new Response('nope', { status: 404 }));
      const notFound = await request(app)
        .get('/og-image')
        .query({ title: 'Imagem 404', imageUrl: 'https://images.example.com/missing.png' })
        .buffer(true)
        .parse(binaryParser);
      expect(notFound.status).toBe(200);
      expect(isJpeg(notFound.body)).toBe(true);

      failing.mockResolvedValue(new Response('<html>not an image</html>', { status: 200 }));
      const notAnImage = await request(app)
        .get('/og-image')
        .query({ title: 'Não é imagem', imageUrl: 'https://images.example.com/page.html' })
        .buffer(true)
        .parse(binaryParser);
      expect(notAnImage.status).toBe(200);
      expect(isJpeg(notAnImage.body)).toBe(true);
    });

    it('control: a safe imageUrl IS fetched exactly once and cached for identical follow-up requests', async () => {
      const url = 'https://images.example.com/photo-control.png';
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response(pngBuffer(), { status: 200, headers: { 'content-type': 'image/png' } }));

      const first = await request(app)
        .get('/og-image')
        .query({ title: 'Com foto', imageUrl: url })
        .buffer(true)
        .parse(binaryParser);
      const second = await request(app)
        .get('/og-image')
        .query({ title: 'Com foto', imageUrl: url })
        .buffer(true)
        .parse(binaryParser);

      expect(first.status).toBe(200);
      expect(isJpeg(first.body)).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]![0])).toBe(url);
      expect(second.status).toBe(200);
      expect(second.headers['content-type']).toMatch(/image\/jpeg/);
      expect(Buffer.compare(first.body as Buffer, second.body as Buffer)).toBe(0);
    });
  });
});
