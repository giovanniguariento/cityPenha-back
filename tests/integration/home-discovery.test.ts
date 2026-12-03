import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { discoveryService } from '../../src/services/discovery.service';
import {
  SYSTEM_FOLDER_KEY_DEFAULT_SAVED,
  postFolderService,
} from '../../src/services/postFolder.service';
import { wordpressService } from '../../src/services/wordpress.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedUser } from '../helpers/seed';
import * as wordpressDefaultAvatar from '../../src/helpers/wordpressDefaultAvatar.helper';
import {
  mockWordpressDiscoverySearch,
  mockWordpressHomeFeed,
  mockWordpressPostExists,
  restoreWordpressMocks,
  stubAd,
  stubCategory,
  stubPost,
} from '../helpers/wordpressMock';

describe('home / discovery feed composition (L4)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterEach(() => {
    restoreWordpressMocks();
    delete process.env.AD_INTERVAL_MIN;
    delete process.env.AD_INTERVAL_MAX;
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('GET /home inserts ads into the carousel at AD_INTERVAL_*', async () => {
    process.env.AD_INTERVAL_MIN = '2';
    process.env.AD_INTERVAL_MAX = '2';
    const posts = [stubPost(101), stubPost(102), stubPost(103), stubPost(104)];
    mockWordpressHomeFeed(posts, { ads: [stubAd(9001)] });

    const res = await request(app).get('/home');
    expect(res.status).toBe(200);

    const carousel = res.body.data.carousel as Array<{ id: number; type: string }>;
    expect(carousel.map((i) => ({ id: i.id, type: i.type }))).toEqual([
      { id: 101, type: 'post' },
      { id: 102, type: 'post' },
      { id: 9001, type: 'anuncio' },
      { id: 103, type: 'post' },
      { id: 104, type: 'post' },
      { id: 9001, type: 'anuncio' },
    ]);
  });

  it('GET /home sets public cache headers for anonymous and private for registered users', async () => {
    mockWordpressHomeFeed([stubPost(101)]);

    const anon = await request(app).get('/home');
    expect(anon.status).toBe(200);
    expect(anon.headers['cache-control']).toBe('public, max-age=60');

    const user = await seedUser();
    const auth = await request(app)
      .get('/home')
      .set('Authorization', bearerFor(user.firebaseUid, user.email));
    expect(auth.status).toBe(200);
    expect(auth.headers['cache-control']).toBe('private, no-store');
    expect(auth.headers['vary']).toMatch(/Authorization/i);
  });

  it('exposes xpPerRead from XP_PER_READ on /home, /discovery and GET /post/:slug', async () => {
    const previous = process.env.XP_PER_READ;
    process.env.XP_PER_READ = '17';
    mockWordpressHomeFeed([stubPost(101)]);
    mockDiscoveryRoot();
    // Ensure discovery has at least one feed item (worldNews depends on WORLD_NEWS_CATEGORY_IDS).
    const { toFeedItem } = await import('../../src/helpers/post.helper');
    const privateApi = discoveryService as unknown as {
      loadTrendingFeedItems: (avatar?: string) => Promise<unknown[]>;
    };
    vi.spyOn(privateApi, 'loadTrendingFeedItems').mockResolvedValue([
      toFeedItem(stubPost(501)),
    ]);
    mockPostDetail();

    try {
      const home = await request(app).get('/home');
      expect(home.status).toBe(200);
      expect(home.body.data.carousel[0]).toEqual(
        expect.objectContaining({ id: 101, xpPerRead: 17 })
      );

      const discovery = await request(app).get('/discovery');
      expect(discovery.status).toBe(200);
      const trending = discovery.body.data.trendingTopics as Array<{
        id: number;
        xpPerRead?: number;
      }>;
      expect(trending.length).toBeGreaterThan(0);
      for (const item of trending) {
        expect(item.xpPerRead).toBe(17);
      }

      const post = await request(app).get('/post/post-101');
      expect(post.status).toBe(200);
      expect(post.body.data).toEqual(expect.objectContaining({ id: 101, xpPerRead: 17 }));
    } finally {
      if (previous === undefined) delete process.env.XP_PER_READ;
      else process.env.XP_PER_READ = previous;
    }
  });

  it('GET /home populates savedFolderIds and viewed for authenticated users', async () => {
    const user = await seedUser({ withSystemFolders: true });
    const saved = await prisma.postFolder.findFirstOrThrow({
      where: { userId: user.id, internalKey: SYSTEM_FOLDER_KEY_DEFAULT_SAVED },
    });
    await postFolderService.addPostToFolder(user.id, saved.id, 101);
    await prisma.readPost.create({
      data: { userId: user.id, wordpressPostId: 101 },
    });
    mockWordpressHomeFeed([stubPost(101), stubPost(102)]);

    const res = await request(app)
      .get('/home')
      .set('Authorization', bearerFor(user.firebaseUid, user.email));
    expect(res.status).toBe(200);

    const carousel = res.body.data.carousel as Array<{
      id: number;
      viewed: boolean;
      savedFolderIds: string[];
    }>;
    const post101 = carousel.find((p) => p.id === 101);
    const post102 = carousel.find((p) => p.id === 102);
    expect(post101).toEqual(
      expect.objectContaining({
        id: 101,
        viewed: true,
        savedFolderIds: [saved.id],
      })
    );
    expect(post102).toEqual(
      expect.objectContaining({
        id: 102,
        viewed: false,
        savedFolderIds: [],
      })
    );
  });

  it('GET /discovery/search validates q and limit', async () => {
    const tooShort = await request(app).get('/discovery/search').query({ q: 'a' });
    expect(tooShort.status).toBe(400);
    expect(tooShort.body.error).toBe('VALIDATION_ERROR');
    expect(tooShort.body.message).toMatch(/at least 2/i);

    const tooLong = await request(app)
      .get('/discovery/search')
      .query({ q: 'x'.repeat(101) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error).toBe('VALIDATION_ERROR');
    expect(tooLong.body.message).toMatch(/at most 100/i);

    const badLimit = await request(app)
      .get('/discovery/search')
      .query({ q: 'ok', limit: '0' });
    expect(badLimit.status).toBe(400);
    expect(badLimit.body.error).toBe('VALIDATION_ERROR');
    expect(badLimit.body.message).toMatch(/positive integer/i);
  });

  it('GET /discovery/search caps limit at DISCOVERY_SEARCH_LIMIT_MAX and sets cache headers', async () => {
    mockWordpressDiscoverySearch({
      posts: Array.from({ length: 25 }, (_, i) => stubPost(200 + i)),
    });
    // Avoid raw wp_users query (WP tables may be absent in citypenha_test).
    vi.spyOn(
      discoveryService as unknown as { searchAuthors: () => Promise<unknown[]> },
      'searchAuthors'
    ).mockResolvedValue([]);

    const res = await request(app)
      .get('/discovery/search')
      .query({ q: 'geral', limit: '999' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=60');

    // Controller clamps to DISCOVERY_SEARCH_LIMIT_MAX (20) before calling WP.
    expect(vi.mocked(wordpressService.searchPosts).mock.calls[0]?.[1]).toBe(20);
    expect(res.body.data.posts).toHaveLength(20);
    expect(res.body.data.posts[0]).toEqual(
      expect.objectContaining({ id: 200, viewed: false })
    );
  });
});

/** Avoids wp_options / wp_users / wp_posts lookups (those WP tables are absent or empty in citypenha_test). */
function stubDefaultAvatar(): void {
  vi.spyOn(wordpressDefaultAvatar, 'resolveDefaultAuthorAvatarUrl').mockResolvedValue(
    wordpressDefaultAvatar.HARDCODED_AUTHOR_AVATAR_FALLBACK
  );
}

function mockDiscoveryRoot(): void {
  stubDefaultAvatar();
  const category = { ...stubCategory(), count: 3 };
  vi.spyOn(wordpressService, 'getCategoriesForDiscovery').mockResolvedValue([category]);
  vi.spyOn(wordpressService, 'getLatestPostInfoForCategory').mockResolvedValue({
    imageUrl: null,
    total: 3,
  });
  vi.spyOn(wordpressService, 'getPostsByCategoryIds').mockResolvedValue([stubPost(301)]);
  vi.spyOn(wordpressService, 'getCategories').mockResolvedValue([stubCategory()]);
  // Raw-SQL loaders join wp_posts/wp_users, which do not exist in the test schema.
  const privateApi = discoveryService as unknown as {
    loadPopularAuthors: () => Promise<unknown[]>;
    loadTrendingFeedItems: () => Promise<unknown[]>;
  };
  vi.spyOn(privateApi, 'loadPopularAuthors').mockResolvedValue([]);
  vi.spyOn(privateApi, 'loadTrendingFeedItems').mockResolvedValue([]);
}

function mockDiscoveryTopic(): void {
  stubDefaultAvatar();
  const category = { ...stubCategory(), count: 3 };
  vi.spyOn(wordpressService, 'getCategoryIdBySlug').mockResolvedValue(category.id);
  vi.spyOn(wordpressService, 'getCategoriesForDiscovery').mockResolvedValue([category]);
  vi.spyOn(wordpressService, 'getPostsByCategoryPaged').mockResolvedValue({
    posts: [stubPost(401)],
    totalPages: 1,
    total: 1,
  });
  vi.spyOn(wordpressService, 'getLatestPostFeaturedImageUrlForCategory').mockResolvedValue(null);
  vi.spyOn(wordpressService, 'getCategories').mockResolvedValue([stubCategory()]);
}

function mockPostDetail(): void {
  stubDefaultAvatar();
  mockWordpressPostExists(stubPost(101));
  vi.spyOn(wordpressService, 'resolvePostBySlug').mockResolvedValue({ id: 101, kind: 'post' });
  vi.spyOn(wordpressService, 'getCategoriesById').mockResolvedValue([stubCategory()]);
  vi.spyOn(wordpressService, 'getTagsById').mockResolvedValue([]);
}

describe('feed cache-header privacy sweep (M12 / Stage B5)', () => {
  const app = getTestApp();

  const ANON_CACHE_CONTROL = 'public, max-age=60';

  type Route = { name: string; url: string; mock: () => void };
  const routes: Route[] = [
    { name: 'GET /home', url: '/home', mock: () => mockWordpressHomeFeed([stubPost(101)]) },
    { name: 'GET /discovery', url: '/discovery', mock: mockDiscoveryRoot },
    {
      name: 'GET /discovery/search',
      url: '/discovery/search?q=geral',
      mock: () => {
        mockWordpressDiscoverySearch();
        vi.spyOn(
          discoveryService as unknown as { searchAuthors: () => Promise<unknown[]> },
          'searchAuthors'
        ).mockResolvedValue([]);
      },
    },
    { name: 'GET /discovery/topics/:slug', url: '/discovery/topics/geral', mock: mockDiscoveryTopic },
    { name: 'GET /post/:slug', url: '/post/post-101', mock: mockPostDetail },
  ];

  beforeEach(async () => {
    await resetAppTables();
  });

  afterEach(() => {
    restoreWordpressMocks();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  async function expectAnonymousPublic(route: Route) {
    route.mock();
    const res = await request(app).get(route.url);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(ANON_CACHE_CONTROL);
  }

  async function expectAuthenticatedPrivate(route: Route) {
    route.mock();
    const user = await seedUser();
    const res = await request(app)
      .get(route.url)
      .set('Authorization', bearerFor(user.firebaseUid, user.email));
    expect(res.status).toBe(200);
    const cacheControl = res.headers['cache-control'] ?? '';
    expect(cacheControl).toMatch(/private/);
    expect(cacheControl).toMatch(/no-store/);
    expect(cacheControl).not.toMatch(/public/);
    expect(res.headers['vary'] ?? '').toMatch(/Authorization/i);
  }

  for (const route of routes) {
    const anonTitle = `${route.name}: anonymous gets ${ANON_CACHE_CONTROL}`;
    const authTitle = `${route.name}: authenticated gets private, no-store and Vary: Authorization`;

    it(anonTitle, () => expectAnonymousPublic(route));
    it(authTitle, () => expectAuthenticatedPrivate(route));
  }

  it('GET /post/:slug personalizes the body for authenticated users (why caching it publicly would leak)', async () => {
    mockPostDetail();
    const user = await seedUser();
    await prisma.readPost.create({ data: { userId: user.id, wordpressPostId: 101 } });

    const anon = await request(app).get('/post/post-101');
    const auth = await request(app)
      .get('/post/post-101')
      .set('Authorization', bearerFor(user.firebaseUid, user.email));

    expect(anon.status).toBe(200);
    expect(auth.status).toBe(200);
    expect(anon.body.data).not.toHaveProperty('viewed');
    expect(anon.body.data).not.toHaveProperty('savedFolderIds');
    expect(auth.body.data).toEqual(expect.objectContaining({ viewed: true, liked: false }));
  });

  it('an invalid Bearer token is rejected (401) on every swept route instead of being served a cacheable response', async () => {
    for (const route of routes) {
      route.mock();
      const res = await request(app).get(route.url).set('Authorization', 'Bearer invalid');
      expect(res.status, route.name).toBe(401);
      expect(res.headers['cache-control'] ?? '', route.name).not.toMatch(/public/);
      restoreWordpressMocks();
    }
  });
});
