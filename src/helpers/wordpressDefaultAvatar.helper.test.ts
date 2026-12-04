import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const { findUnique, findMany, findFirst } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
}));

vi.mock('../lib/prisma', () => ({
  prisma: {
    wp_options: { findUnique, findMany },
    wp_posts: { findFirst },
  },
}));

import {
  clearWordpressDefaultAvatarCache,
  resolveSignupProfilePhoto,
} from './wordpressDefaultAvatar.helper';

function expectedGravatar(email: string): string {
  const hash = createHash('md5').update(email.trim().toLowerCase()).digest('hex');
  return `https://www.gravatar.com/avatar/${hash}?s=96&d=mp`;
}

describe('resolveSignupProfilePhoto', () => {
  const previousEnvAvatar = process.env.DEFAULT_PROFILE_AVATAR_URL;

  beforeEach(() => {
    clearWordpressDefaultAvatarCache();
    findUnique.mockReset();
    findMany.mockReset();
    findFirst.mockReset();
    delete process.env.DEFAULT_PROFILE_AVATAR_URL;
  });

  afterEach(() => {
    clearWordpressDefaultAvatarCache();
    if (previousEnvAvatar === undefined) delete process.env.DEFAULT_PROFILE_AVATAR_URL;
    else process.env.DEFAULT_PROFILE_AVATAR_URL = previousEnvAvatar;
  });

  it('falls back to Gravatar when WP option tables are missing (Prisma throws)', async () => {
    findUnique.mockRejectedValue(new Error("Table 'citypenha_test.wp_options' doesn't exist"));
    findMany.mockRejectedValue(new Error("Table 'citypenha_test.wp_options' doesn't exist"));

    const email = 'photo@test.local';
    const resolved = await resolveSignupProfilePhoto(email);

    expect(resolved.photoUrl).toBe(expectedGravatar(email));
    expect(resolved.defaultAvatarAttachmentId).toBeUndefined();
  });

  it('falls back to Gravatar when WP options exist but have no default avatar', async () => {
    findUnique.mockResolvedValue(null);
    findMany.mockResolvedValue([]);

    const email = 'empty-wp@test.local';
    const resolved = await resolveSignupProfilePhoto(email);

    expect(resolved.photoUrl).toBe(expectedGravatar(email));
  });

  it('prefers DEFAULT_PROFILE_AVATAR_URL over Gravatar when WP has no default', async () => {
    findUnique.mockResolvedValue(null);
    findMany.mockResolvedValue([]);
    process.env.DEFAULT_PROFILE_AVATAR_URL = 'https://cdn.example.com/default.png';

    const resolved = await resolveSignupProfilePhoto('env@test.local');

    expect(resolved.photoUrl).toBe('https://cdn.example.com/default.png');
  });
});
