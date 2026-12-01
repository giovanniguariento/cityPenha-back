import { vi } from 'vitest';
import * as wordpressDefaultAvatar from '../../src/helpers/wordpressDefaultAvatar.helper';
import type { ICategory } from '../../src/models/category.interface';
import { ETypePost, type IPost } from '../../src/models/post.interface';
import { wordpressService } from '../../src/services/wordpress.service';

export function stubPost(id = 101): IPost {
  return {
    id,
    date: new Date().toISOString(),
    slug: `post-${id}`,
    title: { rendered: `Post ${id}` },
    type: ETypePost.POST,
    subtype: ETypePost.POST,
    tags: [],
    acf: { reading_time: 3 },
    _embedded: { self: [{ slug: `post-${id}` }] },
    categories: [1],
    excerpt: { rendered: '' },
    content: { rendered: '<p>ok</p>' },
  };
}

export function stubCategory(id = 1, name = 'Geral', slug = 'geral'): ICategory {
  return { id, name, slug };
}

export function stubAd(id = 9001): IPost {
  return {
    id,
    date: new Date().toISOString(),
    slug: `ad-${id}`,
    title: { rendered: `Ad ${id}` },
    type: ETypePost.AD,
    subtype: ETypePost.AD,
    tags: [],
    acf: { reading_time: 0 },
    _embedded: { self: [{ slug: `ad-${id}` }] },
    categories: [],
    excerpt: { rendered: '' },
    content: { rendered: '<p>ad</p>' },
  };
}

/** Mocks WordPress REST lookups used by read/view flows. */
export function mockWordpressPostExists(post: IPost = stubPost()): void {
  vi.spyOn(wordpressService, 'getPost').mockResolvedValue(post);
  vi.spyOn(wordpressService, 'getAd').mockRejectedValue(new Error('not found'));
}

/** Mocks WordPress feed composition used by GET /home (optionalAuth routes). */
export function mockWordpressHomeFeed(
  posts: IPost[] = [stubPost()],
  opts?: { ads?: IPost[]; categories?: ICategory[] }
): void {
  const categories = opts?.categories ?? [stubCategory()];
  const ads = opts?.ads ?? [];
  // Avoid wp_options lookups (table may be absent in citypenha_test).
  vi.spyOn(wordpressDefaultAvatar, 'resolveDefaultAuthorAvatarUrl').mockResolvedValue(
    wordpressDefaultAvatar.HARDCODED_AUTHOR_AVATAR_FALLBACK
  );
  vi.spyOn(wordpressService, 'getRecentContentPosts').mockResolvedValue(posts);
  vi.spyOn(wordpressService, 'getCategories').mockResolvedValue(categories);
  vi.spyOn(wordpressService, 'getAllAds').mockResolvedValue(ads);
  vi.spyOn(wordpressService, 'getRecentPostsForTopCategories').mockResolvedValue({
    categories,
    postsByCategory: { [categories[0].id]: posts },
  });
}

/** Mocks WordPress lookups used by GET /discovery/search after validation passes. */
export function mockWordpressDiscoverySearch(opts?: {
  posts?: IPost[];
  categories?: Array<ICategory & { count?: number }>;
}): void {
  const posts = opts?.posts ?? [stubPost(201)];
  const categories = opts?.categories ?? [{ ...stubCategory(), count: 3 }];
  vi.spyOn(wordpressDefaultAvatar, 'resolveDefaultAuthorAvatarUrl').mockResolvedValue(
    wordpressDefaultAvatar.HARDCODED_AUTHOR_AVATAR_FALLBACK
  );
  vi.spyOn(wordpressService, 'searchPosts').mockResolvedValue(posts);
  vi.spyOn(wordpressService, 'getCategoriesForDiscovery').mockResolvedValue(
    categories.map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      count: c.count ?? 0,
    }))
  );
  vi.spyOn(wordpressService, 'getCategories').mockResolvedValue(
    categories.map(({ id, name, slug }) => ({ id, name, slug }))
  );
}

/** Mocks WordPress user provisioning used by POST /user/signup create path. */
export function mockWordpressSignupCreate(opts?: {
  wordpressUserId?: number;
  username?: string;
  password?: string;
}): {
  wordpressUserId: number;
  username: string;
  password: string;
  createUser: ReturnType<typeof vi.spyOn>;
  provisionAuthor: ReturnType<typeof vi.spyOn>;
  deleteUser: ReturnType<typeof vi.spyOn>;
  findUserByEmail: ReturnType<typeof vi.spyOn>;
} {
  const wordpressUserId = opts?.wordpressUserId ?? 9001;
  const username = opts?.username ?? 'signup_user_test';
  const password = opts?.password ?? 'wp-plain-password-test';

  const findUserByEmail = vi
    .spyOn(wordpressService, 'findUserByEmail')
    .mockResolvedValue(null);
  const createUser = vi.spyOn(wordpressService, 'createUser').mockResolvedValue({
    id: wordpressUserId,
    username,
    password,
  });
  const provisionAuthor = vi
    .spyOn(wordpressService, 'provisionAuthor')
    .mockResolvedValue(undefined);
  const deleteUser = vi.spyOn(wordpressService, 'deleteUser').mockResolvedValue(undefined);

  return {
    wordpressUserId,
    username,
    password,
    createUser,
    provisionAuthor,
    deleteUser,
    findUserByEmail,
  };
}

export function restoreWordpressMocks(): void {
  vi.restoreAllMocks();
}
