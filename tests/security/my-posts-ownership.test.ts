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
 * H3 — WordPress write path: permission gate (`requireCanCreatePosts`) and My-posts ownership.
 *
 * `/post/mine/*` calls WordPress with the *admin* application password, so
 * `MyPostsController.loadOwnedPost` (`post.author === user.wordpressId`) is the only barrier
 * between a creator and every other author's posts.
 */

const ADMIN_ENV = {
  ENV_API_WORDPRESS_ADMIN_USER: 'wp-admin-test',
  ENV_API_WORDPRESS_ADMIN_PASSWORD: 'app-password-test',
} as const;
const ADMIN_AUTH = { username: 'wp-admin-test', password: 'app-password-test' };

const WP_ID_A = 7001;
const WP_ID_B = 7002;
const POST_OF_A = 501;
const POST_OF_B = 502;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySpy = MockInstance<(...args: any[]) => any>;

type Method = 'get' | 'post' | 'patch' | 'delete';
const WRITE_PATH_ROUTES: Array<{ label: string; method: Method; path: string }> = [
  { label: 'POST /post/create', method: 'post', path: '/post/create' },
  { label: 'POST /post/media', method: 'post', path: '/post/media' },
  { label: 'GET /post/mine', method: 'get', path: '/post/mine' },
  { label: 'GET /post/mine/:id', method: 'get', path: `/post/mine/${POST_OF_B}` },
  { label: 'PATCH /post/mine/:id', method: 'patch', path: `/post/mine/${POST_OF_B}` },
  { label: 'DELETE /post/mine/:id', method: 'delete', path: `/post/mine/${POST_OF_B}` },
];

function editPost(overrides: Partial<WordpressEditPost> & { id: number; author: number }): WordpressEditPost {
  return {
    slug: `post-${overrides.id}`,
    status: 'publish',
    date: '2026-11-01T10:00:00',
    modified: '2026-11-02T10:00:00',
    categories: [3],
    featured_media: 0,
    title: { raw: 'Título original', rendered: 'Título original' },
    content: { raw: '<p>Corpo original</p>', rendered: '<p>Corpo original</p>' },
    excerpt: { raw: '<p>Resumo original</p>', rendered: '<p>Resumo original</p>' },
    ...overrides,
  };
}

async function seedCreator(opts: {
  firebaseUid: string;
  wordpressId: number | null;
  canCreatePosts?: boolean;
  canCreateExperiences?: boolean;
}) {
  const user = await seedUser({ firebaseUid: opts.firebaseUid });
  return prisma.user.update({
    where: { id: user.id },
    data: {
      canCreatePosts: opts.canCreatePosts ?? false,
      canCreateExperiences: opts.canCreateExperiences ?? false,
      wordpressId: opts.wordpressId,
    },
  });
}

function send(app: ReturnType<typeof getTestApp>, route: { method: Method; path: string }) {
  return request(app)[route.method](route.path);
}

describe('my-posts ownership & post-creator permissions (H3)', () => {
  const app = getTestApp();
  const savedEnv: Record<string, string | undefined> = {};

  let spies: {
    getPostForEdit: AnySpy;
    updatePost: AnySpy;
    trashPost: AnySpy;
    uploadMedia: AnySpy;
    createPost: AnySpy;
    getPostsByAuthorPaged: AnySpy;
    getCategoriesById: AnySpy;
    getPost: AnySpy;
  };

  function expectNoWordpressCalls() {
    for (const [name, spy] of Object.entries(spies)) {
      expect(spy, `wordpressService.${name} must not be called`).not.toHaveBeenCalled();
    }
  }

  beforeEach(async () => {
    await resetAppTables();
    for (const key of Object.keys(ADMIN_ENV)) savedEnv[key] = process.env[key];
    Object.assign(process.env, ADMIN_ENV);

    spies = {
      getPostForEdit: vi.spyOn(wordpressService, 'getPostForEdit').mockResolvedValue(null),
      updatePost: vi
        .spyOn(wordpressService, 'updatePost')
        .mockResolvedValue({ id: POST_OF_A, slug: 'post-501' }),
      trashPost: vi.spyOn(wordpressService, 'trashPost').mockResolvedValue(undefined),
      uploadMedia: vi
        .spyOn(wordpressService, 'uploadMedia')
        .mockResolvedValue({ id: 1, sourceUrl: 'https://wp.test.local/wp-content/uploads/x.jpg' }),
      createPost: vi
        .spyOn(wordpressService, 'createPost')
        .mockResolvedValue({ id: 999, slug: 'created' }),
      getPostsByAuthorPaged: vi
        .spyOn(wordpressService, 'getPostsByAuthorPaged')
        .mockResolvedValue({ posts: [], totalPages: 0, total: 0 }),
      getCategoriesById: vi
        .spyOn(wordpressService, 'getCategoriesById')
        .mockResolvedValue([stubCategory(3, 'Geral', 'geral')]),
      getPost: vi.spyOn(wordpressService, 'getPost').mockRejectedValue(new Error('unexpected getPost')),
    };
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

  describe('permission gate on every WordPress write-path route', () => {
    it.each(WRITE_PATH_ROUTES)('$label → 401 without Authorization', async (route) => {
      const res = await send(app, route);
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('UNAUTHORIZED');
      expect(res.body.message).toBe('Missing Authorization Bearer token');
      expectNoWordpressCalls();
    });

    it.each(WRITE_PATH_ROUTES)('$label → 401 for a valid token of an unregistered user', async (route) => {
      const res = await send(app, route).set('Authorization', bearerFor(TEST_UIDS.unregistered));
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('User not registered; complete signup first');
      expectNoWordpressCalls();
    });

    it.each(WRITE_PATH_ROUTES)('$label → 403 when canCreatePosts is false', async (route) => {
      const user = await seedCreator({
        firebaseUid: TEST_UIDS.user,
        wordpressId: WP_ID_A,
        canCreatePosts: false,
      });

      const res = await send(app, route).set('Authorization', bearerFor(user.firebaseUid, user.email));

      expect(res.status).toBe(403);
      expect(res.body.error).toBe('FORBIDDEN');
      expect(res.body.message).toBe('User is not allowed to create posts');
      expectNoWordpressCalls();
    });

    it.each(WRITE_PATH_ROUTES)(
      '$label → 403 for an experience-only creator (permissions are not interchangeable)',
      async (route) => {
        const user = await seedCreator({
          firebaseUid: TEST_UIDS.user,
          wordpressId: WP_ID_A,
          canCreatePosts: false,
          canCreateExperiences: true,
        });

        const res = await send(app, route).set('Authorization', bearerFor(user.firebaseUid, user.email));

        expect(res.status).toBe(403);
        expect(res.body.message).toBe('User is not allowed to create posts');
        expectNoWordpressCalls();
      }
    );

    it.each(WRITE_PATH_ROUTES)(
      '$label → 403 when canCreatePosts is true but there is no linked wordpressId',
      async (route) => {
        const user = await seedCreator({
          firebaseUid: TEST_UIDS.user,
          wordpressId: null,
          canCreatePosts: true,
        });

        const res = await send(app, route).set('Authorization', bearerFor(user.firebaseUid, user.email));

        expect(res.status).toBe(403);
        expect(res.body.error).toBe('FORBIDDEN');
        expect(res.body.message).toBe('User has no WordPress author account');
        expectNoWordpressCalls();
      }
    );

    it('admin Firebase UID alone does not grant post-creation rights', async () => {
      const admin = await seedCreator({
        firebaseUid: TEST_UIDS.admin,
        wordpressId: WP_ID_A,
        canCreatePosts: false,
      });

      const res = await request(app)
        .get('/post/mine')
        .set('Authorization', bearerFor(admin.firebaseUid, admin.email));

      expect(res.status).toBe(403);
      expectNoWordpressCalls();
    });
  });

  describe('ownership: creator A vs a post authored by B', () => {
    let creatorA: Awaited<ReturnType<typeof seedCreator>>;
    let authA: string;

    beforeEach(async () => {
      creatorA = await seedCreator({
        firebaseUid: TEST_UIDS.user,
        wordpressId: WP_ID_A,
        canCreatePosts: true,
      });
      authA = bearerFor(creatorA.firebaseUid, creatorA.email);
      // WordPress returns B's post to any caller using the admin credentials.
      spies.getPostForEdit.mockResolvedValue(editPost({ id: POST_OF_B, author: WP_ID_B }));
    });

    it('GET /post/mine/:id → 404 and no content of the foreign post is returned', async () => {
      const res = await request(app).get(`/post/mine/${POST_OF_B}`).set('Authorization', authA);

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
      expect(res.body.message).toBe('Post not found');
      expect(JSON.stringify(res.body)).not.toContain('Título original');
      expect(JSON.stringify(res.body)).not.toContain('Corpo original');
      expect(spies.getPostForEdit).toHaveBeenCalledWith(POST_OF_B, ADMIN_AUTH);
      expect(spies.getPost).not.toHaveBeenCalled();
    });

    it('PATCH /post/mine/:id → 404 and wordpressService.updatePost is NOT called', async () => {
      const res = await request(app)
        .patch(`/post/mine/${POST_OF_B}`)
        .set('Authorization', authA)
        .send({ title: 'Hijacked title', contentHtml: '<p>Hijacked body</p>' });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
      expect(res.body.message).toBe('Post not found');
      expect(spies.getPostForEdit).toHaveBeenCalledWith(POST_OF_B, ADMIN_AUTH);
      expect(spies.updatePost).not.toHaveBeenCalled();
      expect(spies.getCategoriesById).not.toHaveBeenCalled();
    });

    it('PATCH with a categoryId also cannot touch a foreign post', async () => {
      const res = await request(app)
        .patch(`/post/mine/${POST_OF_B}`)
        .set('Authorization', authA)
        .send({ categoryId: 3 });

      expect(res.status).toBe(404);
      expect(spies.updatePost).not.toHaveBeenCalled();
    });

    it('DELETE /post/mine/:id → 404 and wordpressService.trashPost is NOT called', async () => {
      const res = await request(app).delete(`/post/mine/${POST_OF_B}`).set('Authorization', authA);

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
      expect(res.body.message).toBe('Post not found');
      expect(spies.getPostForEdit).toHaveBeenCalledWith(POST_OF_B, ADMIN_AUTH);
      expect(spies.trashPost).not.toHaveBeenCalled();
    });

    it('a post that does not exist in WordPress gives the same 404 (no existence oracle)', async () => {
      spies.getPostForEdit.mockResolvedValue(null);

      const missing = await request(app).get('/post/mine/99999').set('Authorization', authA);
      spies.getPostForEdit.mockResolvedValue(editPost({ id: POST_OF_B, author: WP_ID_B }));
      const foreign = await request(app).get(`/post/mine/${POST_OF_B}`).set('Authorization', authA);

      expect(missing.status).toBe(404);
      expect(foreign.status).toBe(404);
      expect(missing.body).toEqual(foreign.body);
      expect(spies.trashPost).not.toHaveBeenCalled();
      expect(spies.updatePost).not.toHaveBeenCalled();
    });

    it('a creator without wordpress credentials available cannot reach WordPress at all (403)', async () => {
      delete process.env.ENV_API_WORDPRESS_ADMIN_USER;
      delete process.env.ENV_API_WORDPRESS_ADMIN_PASSWORD;

      for (const route of WRITE_PATH_ROUTES.filter((r) => r.path.startsWith('/post/mine'))) {
        const res = await send(app, route).set('Authorization', authA);
        expect(res.status, route.label).toBe(403);
        expect(res.body.message, route.label).toMatch(/^WordPress credentials unavailable/);
      }
      expectNoWordpressCalls();
    });

    it('placeholder CHANGE_ME admin password is ignored (treated as no credentials)', async () => {
      process.env.ENV_API_WORDPRESS_ADMIN_PASSWORD = 'CHANGE_ME_before_deploy';

      const res = await request(app).delete(`/post/mine/${POST_OF_A}`).set('Authorization', authA);

      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/^WordPress credentials unavailable/);
      expectNoWordpressCalls();
    });

    it.each(['abc', '0', '-5'])('rejects invalid post id "%s" with 400 before calling WordPress', async (id) => {
      for (const method of ['get', 'patch', 'delete'] as const) {
        const res = await request(app)[method](`/post/mine/${id}`).set('Authorization', authA);
        expect(res.status, `${method} ${id}`).toBe(400);
        expect(res.body.message).toBe('Invalid post id');
      }
      expectNoWordpressCalls();
    });
  });

  describe('listing is scoped to the caller', () => {
    it('GET /post/mine queries WordPress for the caller wordpressId only (query-string author is ignored)', async () => {
      const creatorA = await seedCreator({
        firebaseUid: TEST_UIDS.user,
        wordpressId: WP_ID_A,
        canCreatePosts: true,
      });
      await seedCreator({
        firebaseUid: TEST_UIDS.user2,
        wordpressId: WP_ID_B,
        canCreatePosts: true,
      });

      const res = await request(app)
        .get(`/post/mine?author=${WP_ID_B}&authorId=${WP_ID_B}&wordpressId=${WP_ID_B}`)
        .set('Authorization', bearerFor(creatorA.firebaseUid, creatorA.email));

      expect(res.status).toBe(200);
      expect(res.body.data.items).toEqual([]);
      expect(spies.getPostsByAuthorPaged).toHaveBeenCalledTimes(1);
      expect(spies.getPostsByAuthorPaged).toHaveBeenCalledWith(WP_ID_A, 1, 20, ADMIN_AUTH);
    });
  });

  describe('owner succeeds', () => {
    let creatorA: Awaited<ReturnType<typeof seedCreator>>;
    let authA: string;

    beforeEach(async () => {
      creatorA = await seedCreator({
        firebaseUid: TEST_UIDS.user,
        wordpressId: WP_ID_A,
        canCreatePosts: true,
      });
      authA = bearerFor(creatorA.firebaseUid, creatorA.email);
      spies.getPostForEdit.mockResolvedValue(editPost({ id: POST_OF_A, author: WP_ID_A }));
    });

    it('GET /post/mine/:id → 200 with the editable article payload', async () => {
      const res = await request(app).get(`/post/mine/${POST_OF_A}`).set('Authorization', authA);

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        id: POST_OF_A,
        slug: `post-${POST_OF_A}`,
        type: 'article',
        title: 'Título original',
        categoryId: 3,
        contentHtml: '<p>Corpo original</p>',
        status: 'publish',
      });
      expect(spies.getPostForEdit).toHaveBeenCalledWith(POST_OF_A, ADMIN_AUTH);
    });

    it('PATCH /post/mine/:id → 200 and updatePost receives sanitized, Gutenberg-wrapped content', async () => {
      const res = await request(app)
        .patch(`/post/mine/${POST_OF_A}`)
        .set('Authorization', authA)
        .send({
          title: 'Novo título',
          contentHtml: '<p>Novo corpo</p><img src="javascript:alert(1)">',
          summary: 'Resumo personalizado',
        });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        id: POST_OF_A,
        slug: 'post-501',
        categorySlug: 'geral',
        onlyVideo: false,
      });

      expect(spies.updatePost).toHaveBeenCalledTimes(1);
      const [postId, payload, auth] = spies.updatePost.mock.calls[0] as [
        number,
        { title: string; content: string; excerpt: string },
        unknown,
      ];
      expect(postId).toBe(POST_OF_A);
      expect(auth).toEqual(ADMIN_AUTH);
      expect(payload.title).toBe('Novo título');
      expect(payload.excerpt).toBe('<p>Resumo personalizado</p>');
      expect(payload.content).toContain('<!-- wp:paragraph -->');
      expect(payload.content).toContain('Novo corpo');
      expect(payload.content).not.toContain('javascript:');
    });

    it('DELETE /post/mine/:id → 200 and trashPost (not a force delete) is called with the admin auth', async () => {
      const res = await request(app).delete(`/post/mine/${POST_OF_A}`).set('Authorization', authA);

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ id: POST_OF_A, deleted: true });
      expect(spies.trashPost).toHaveBeenCalledTimes(1);
      expect(spies.trashPost).toHaveBeenCalledWith(POST_OF_A, ADMIN_AUTH);
    });

    it('GET /post/mine → 200 and lists only what WordPress returned for the caller', async () => {
      spies.getPostsByAuthorPaged.mockResolvedValue({
        posts: [
          {
            id: POST_OF_A,
            slug: 'post-501',
            status: 'publish',
            date: '2026-11-01T10:00:00',
            modified: '2026-11-02T10:00:00',
            title: { raw: 'Meu post', rendered: 'Meu post' },
            content: { raw: '<p>x</p>', rendered: '<p>x</p>' },
            excerpt: { raw: '<p>resumo</p>', rendered: '<p>resumo</p>' },
          } as never,
        ],
        totalPages: 1,
        total: 1,
      });

      const res = await request(app).get('/post/mine').set('Authorization', authA);

      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe(1);
      expect(res.body.data.items).toHaveLength(1);
      expect(res.body.data.items[0]).toMatchObject({
        id: POST_OF_A,
        title: 'Meu post',
        type: 'article',
        status: 'publish',
      });
      expect(spies.getPostsByAuthorPaged).toHaveBeenCalledWith(WP_ID_A, 1, 20, ADMIN_AUTH);
    });
  });
});
