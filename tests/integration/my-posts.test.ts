import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { wordpressService } from '../../src/services';
import type { WordpressEditPost } from '../../src/services/wordpress.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedUser, TEST_UIDS } from '../helpers/seed';
import { restoreWordpressMocks, stubCategory } from '../helpers/wordpressMock';

/**
 * M8 — Article update excerpt semantics (Stage B6 / R6) on `PATCH /post/mine/:id`.
 *
 * Rules under test (`MyPostsController.updateArticlePost`):
 *   - `summary` sent as a string → it wins; empty/blank resets the excerpt to the auto excerpt
 *     (first 280 plain chars of the body being saved).
 *   - `summary` NOT sent → a genuine custom excerpt is preserved, but an excerpt that was only the
 *     auto-generated one for the *old* body must follow the *new* body (R6).
 *
 * WordPress is mocked; the exact arguments of `wordpressService.updatePost` are asserted.
 */

const WP_ID = 7001;
const POST_ID = 501;
const ADMIN_ENV = {
  ENV_API_WORDPRESS_ADMIN_USER: 'wp-admin-test',
  ENV_API_WORDPRESS_ADMIN_PASSWORD: 'app-password-test',
} as const;
const ADMIN_AUTH = { username: 'wp-admin-test', password: 'app-password-test' };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySpy = MockInstance<(...args: any[]) => any>;

/** What WordPress stores for a Gutenberg paragraph post created by this API. */
function gutenbergParagraph(text: string): string {
  return `<!-- wp:paragraph -->\n<p>${text}</p>\n<!-- /wp:paragraph -->`;
}

/** Same truncation the API applies to auto excerpts (280 chars, trailing space trimmed). */
function autoExcerptOf(plain: string): string {
  return plain.length <= 280 ? plain : plain.slice(0, 280).trimEnd();
}

function articlePost(opts: { body: string; excerptRaw: string; title?: string; categories?: number[] }): WordpressEditPost {
  return {
    id: POST_ID,
    author: WP_ID,
    slug: `post-${POST_ID}`,
    status: 'publish',
    date: '2026-11-01T10:00:00',
    modified: '2026-11-02T10:00:00',
    categories: opts.categories ?? [3],
    featured_media: 0,
    title: { raw: opts.title ?? 'Título original', rendered: opts.title ?? 'Título original' },
    content: { raw: gutenbergParagraph(opts.body), rendered: `<p>${opts.body}</p>` },
    excerpt: { raw: opts.excerptRaw, rendered: opts.excerptRaw },
  };
}

describe('PATCH /post/mine/:id — article excerpt semantics (M8 / R6)', () => {
  const app = getTestApp();
  const savedEnv: Record<string, string | undefined> = {};
  let auth: string;
  let spies: {
    getPostForEdit: AnySpy;
    updatePost: AnySpy;
    getCategoriesById: AnySpy;
    getPost: AnySpy;
    trashPost: AnySpy;
    createPost: AnySpy;
  };

  function setStoredPost(post: WordpressEditPost) {
    spies.getPostForEdit.mockResolvedValue(post);
  }

  function patch(body: Record<string, unknown>) {
    return request(app).patch(`/post/mine/${POST_ID}`).set('Authorization', auth).send(body);
  }

  /** Payload of the single `updatePost` call, with the id and auth checked on the way. */
  function sentToWordpress(): { title: string; content: string; excerpt: string; categories?: number[] } {
    expect(spies.updatePost).toHaveBeenCalledTimes(1);
    const [postId, payload, wpAuth] = spies.updatePost.mock.calls[0] as [
      number,
      { title: string; content: string; excerpt: string; categories?: number[] },
      unknown,
    ];
    expect(postId).toBe(POST_ID);
    expect(wpAuth).toEqual(ADMIN_AUTH);
    return payload;
  }

  beforeEach(async () => {
    await resetAppTables();
    for (const key of Object.keys(ADMIN_ENV)) savedEnv[key] = process.env[key];
    Object.assign(process.env, ADMIN_ENV);

    spies = {
      getPostForEdit: vi.spyOn(wordpressService, 'getPostForEdit').mockResolvedValue(null),
      updatePost: vi.spyOn(wordpressService, 'updatePost').mockResolvedValue({ id: POST_ID, slug: `post-${POST_ID}` }),
      getCategoriesById: vi
        .spyOn(wordpressService, 'getCategoriesById')
        .mockResolvedValue([stubCategory(3, 'Geral', 'geral')]),
      getPost: vi.spyOn(wordpressService, 'getPost').mockRejectedValue(new Error('unexpected getPost')),
      trashPost: vi.spyOn(wordpressService, 'trashPost').mockResolvedValue(undefined),
      createPost: vi.spyOn(wordpressService, 'createPost').mockResolvedValue({ id: 999, slug: 'created' }),
    };

    const user = await seedUser({ firebaseUid: TEST_UIDS.user });
    const creator = await prisma.user.update({
      where: { id: user.id },
      data: { canCreatePosts: true, wordpressId: WP_ID },
    });
    auth = bearerFor(creator.firebaseUid, creator.email);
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

  // ─── R6: auto excerpt must follow the edited body ──────────────────────────

  // R6: `currentExcerptPlain !== autoExcerpt(new body)` is read as "custom summary", so the previous
  // auto excerpt (derived from the OLD body) is frozen as if the author had written it.
  it('editing the body without `summary` recomputes the auto excerpt from the NEW body', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo do artigo', excerptRaw: '<p>Corpo antigo do artigo</p>' }));

    const res = await patch({ contentHtml: '<p>Corpo novo completamente diferente</p>' });

    expect(res.status).toBe(200);
    expect(sentToWordpress().excerpt).toBe('<p>Corpo novo completamente diferente</p>');
  });

  it('a truncated (280-char) auto excerpt is recomputed from the NEW body too', async () => {
    const oldBody = 'alfa '.repeat(80).trim();
    const newBody = 'beta '.repeat(80).trim();
    expect(oldBody.length).toBeGreaterThan(280);
    setStoredPost(articlePost({ body: oldBody, excerptRaw: `<p>${autoExcerptOf(oldBody)}</p>` }));

    const res = await patch({ contentHtml: `<p>${newBody}</p>` });

    expect(res.status).toBe(200);
    expect(sentToWordpress().excerpt).toBe(`<p>${autoExcerptOf(newBody)}</p>`);
  });

  it('while the body is edited, the content sent to WordPress is the new sanitized, Gutenberg-wrapped body (R6 companion)', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo do artigo', excerptRaw: '<p>Corpo antigo do artigo</p>' }));

    const res = await patch({ contentHtml: '<p>Corpo novo completamente diferente</p>' });

    expect(res.status).toBe(200);
    const payload = sentToWordpress();
    expect(payload.title).toBe('Título original');
    expect(payload.content).toBe(gutenbergParagraph('Corpo novo completamente diferente'));
    expect(payload).not.toHaveProperty('categories');
  });

  it('an unchanged body keeps the (still correct) auto excerpt when only the title is edited', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo do artigo', excerptRaw: '<p>Corpo antigo do artigo</p>' }));

    const res = await patch({ title: 'Novo título' });

    expect(res.status).toBe(200);
    expect(sentToWordpress()).toEqual({
      title: 'Novo título',
      content: gutenbergParagraph('Corpo antigo do artigo'),
      excerpt: '<p>Corpo antigo do artigo</p>',
    });
  });

  it('an empty stored excerpt is filled with the auto excerpt of the new body', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo do artigo', excerptRaw: '' }));

    const res = await patch({ contentHtml: '<p>Corpo novo sem resumo prévio</p>' });

    expect(res.status).toBe(200);
    expect(sentToWordpress().excerpt).toBe('<p>Corpo novo sem resumo prévio</p>');
  });

  // ─── Genuine custom summary survives body edits ────────────────────────────

  it('preserves a genuine custom summary when the body is edited and `summary` is not sent', async () => {
    setStoredPost(
      articlePost({ body: 'Corpo antigo do artigo', excerptRaw: '<p>Resumo editorial escrito à mão</p>' })
    );

    const res = await patch({ contentHtml: '<p>Corpo novo completamente diferente</p>' });

    expect(res.status).toBe(200);
    const payload = sentToWordpress();
    expect(payload.excerpt).toBe('<p>Resumo editorial escrito à mão</p>');
    expect(payload.content).toBe(gutenbergParagraph('Corpo novo completamente diferente'));
  });

  it('preserves a genuine custom summary when only the title is edited', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo do artigo', excerptRaw: '<p>Resumo editorial escrito à mão</p>' }));

    const res = await patch({ title: 'Outro título' });

    expect(res.status).toBe(200);
    expect(sentToWordpress()).toEqual({
      title: 'Outro título',
      content: gutenbergParagraph('Corpo antigo do artigo'),
      excerpt: '<p>Resumo editorial escrito à mão</p>',
    });
  });

  it('preserves a custom summary that contains HTML entities, re-escaped exactly once', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo', excerptRaw: '<p>Tom &amp; Jerry &quot;juntos&quot;</p>' }));

    const res = await patch({ contentHtml: '<p>Corpo novo</p>' });

    expect(res.status).toBe(200);
    expect(sentToWordpress().excerpt).toBe('<p>Tom &amp; Jerry &quot;juntos&quot;</p>');
  });

  // ─── summary: "" explicitly resets to auto ─────────────────────────────────

  it('`summary: ""` resets a custom excerpt to the auto excerpt of the new body', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo do artigo', excerptRaw: '<p>Resumo editorial escrito à mão</p>' }));

    const res = await patch({ contentHtml: '<p>Corpo novo completamente diferente</p>', summary: '' });

    expect(res.status).toBe(200);
    expect(sentToWordpress()).toEqual({
      title: 'Título original',
      content: gutenbergParagraph('Corpo novo completamente diferente'),
      excerpt: '<p>Corpo novo completamente diferente</p>',
    });
  });

  it('`summary: ""` without a new body resets the excerpt to the auto excerpt of the stored body', async () => {
    setStoredPost(articlePost({ body: 'Corpo que permanece', excerptRaw: '<p>Resumo editorial escrito à mão</p>' }));

    const res = await patch({ summary: '' });

    expect(res.status).toBe(200);
    expect(sentToWordpress()).toEqual({
      title: 'Título original',
      content: gutenbergParagraph('Corpo que permanece'),
      excerpt: '<p>Corpo que permanece</p>',
    });
  });

  it('a whitespace-only `summary` also resets to the auto excerpt', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo', excerptRaw: '<p>Resumo editorial escrito à mão</p>' }));

    const res = await patch({ contentHtml: '<p>Corpo novo</p>', summary: ' \n\t  ' });

    expect(res.status).toBe(200);
    expect(sentToWordpress().excerpt).toBe('<p>Corpo novo</p>');
  });

  it('`summary: ""` on a body longer than 280 chars yields the truncated auto excerpt', async () => {
    const longBody = 'gama '.repeat(100).trim();
    setStoredPost(articlePost({ body: 'Corpo antigo', excerptRaw: '<p>Resumo editorial</p>' }));

    const res = await patch({ contentHtml: `<p>${longBody}</p>`, summary: '' });

    expect(res.status).toBe(200);
    const excerpt = sentToWordpress().excerpt;
    expect(excerpt).toBe(`<p>${autoExcerptOf(longBody)}</p>`);
    expect(excerpt.length).toBe('<p></p>'.length + autoExcerptOf(longBody).length);
    expect(autoExcerptOf(longBody).length).toBeLessThanOrEqual(280);
  });

  // ─── Explicit summary ──────────────────────────────────────────────────────

  it('an explicit `summary` replaces the excerpt: whitespace collapsed, HTML escaped, capped at 280 chars', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo', excerptRaw: '<p>Corpo antigo</p>' }));

    const res = await patch({ summary: '  Resumo   novo\n com "aspas" & <tag>  ' });

    expect(res.status).toBe(200);
    expect(sentToWordpress().excerpt).toBe('<p>Resumo novo com &quot;aspas&quot; &amp; &lt;tag&gt;</p>');

    spies.updatePost.mockClear();
    const long = await patch({ summary: 'x'.repeat(300) });
    expect(long.status).toBe(200);
    expect(sentToWordpress().excerpt).toBe(`<p>${'x'.repeat(280)}</p>`);
  });

  it('a non-string `summary` (null) is treated as "not sent": a custom excerpt is kept', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo', excerptRaw: '<p>Resumo editorial escrito à mão</p>' }));

    const res = await patch({ contentHtml: '<p>Corpo novo</p>', summary: null });

    expect(res.status).toBe(200);
    expect(sentToWordpress().excerpt).toBe('<p>Resumo editorial escrito à mão</p>');
  });

  // ─── Exact WordPress call & response ───────────────────────────────────────

  it('passes the exact (id, payload, auth) to updatePost, including a changed category, and returns the slugs', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo', excerptRaw: '<p>Resumo editorial</p>', categories: [3] }));
    spies.getCategoriesById.mockResolvedValue([stubCategory(5, 'Economia', 'economia')]);
    spies.updatePost.mockResolvedValue({ id: POST_ID, slug: 'post-501-atualizado' });

    const res = await patch({
      title: '  Título novo  ',
      contentHtml: '<p>Corpo novo</p>',
      summary: 'Resumo novo',
      categoryId: '5',
    });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      id: POST_ID,
      slug: 'post-501-atualizado',
      categorySlug: 'economia',
      onlyVideo: false,
    });
    expect(spies.updatePost).toHaveBeenCalledTimes(1);
    expect(spies.updatePost).toHaveBeenCalledWith(
      POST_ID,
      {
        title: 'Título novo',
        content: gutenbergParagraph('Corpo novo'),
        excerpt: '<p>Resumo novo</p>',
        categories: [5],
      },
      ADMIN_AUTH
    );
    expect(spies.getCategoriesById.mock.calls).toEqual([[[5]], [[5]]]);
    expect(spies.trashPost).not.toHaveBeenCalled();
    expect(spies.createPost).not.toHaveBeenCalled();
    expect(spies.getPostForEdit).toHaveBeenCalledWith(POST_ID, ADMIN_AUTH);
  });

  it('keeps the current category (no `categories` in the payload) and resolves its slug when none is sent', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo', excerptRaw: '<p>Resumo editorial</p>', categories: [3] }));

    const res = await patch({ summary: 'Resumo novo' });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ categorySlug: 'geral', onlyVideo: false });
    expect(sentToWordpress()).not.toHaveProperty('categories');
    expect(spies.getCategoriesById.mock.calls).toEqual([[[3]]]);
  });

  it('sanitizes the body before saving and derives the auto excerpt from the sanitized text', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo', excerptRaw: '<p>Corpo antigo</p>' }));

    const res = await patch({ contentHtml: '<p>Texto seguro</p><script>alert(1)</script>', summary: '' });

    expect(res.status).toBe(200);
    const payload = sentToWordpress();
    expect(payload.content).not.toMatch(/script|alert/i);
    expect(payload.content).toContain('Texto seguro');
    expect(payload.excerpt).toBe('<p>Texto seguro</p>');
  });

  it('rejects an empty body (400) without calling WordPress to update', async () => {
    setStoredPost(articlePost({ body: 'Corpo antigo', excerptRaw: '<p>Resumo editorial</p>' }));

    const res = await patch({ contentHtml: '<p></p>', summary: '' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
    expect(res.body.message).toBe('O conteúdo do artigo é obrigatório');
    expect(spies.updatePost).not.toHaveBeenCalled();
  });
});
