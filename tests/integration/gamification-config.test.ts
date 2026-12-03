import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { prisma } from '../../src/lib/prisma';
import { DEFAULT_MISSIONS } from '../../src/services/gamification/defaults/defaultMissions';

describe('GET /gamification/rules', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('returns env-backed XP rules with public cache headers and zero DB writes', async () => {
    const previous = {
      XP_PER_READ: process.env.XP_PER_READ,
      XP_PER_COMMENT: process.env.XP_PER_COMMENT,
      XP_PER_EXPERIENCE_COMMENT: process.env.XP_PER_EXPERIENCE_COMMENT,
    };
    process.env.XP_PER_READ = '17';
    process.env.XP_PER_COMMENT = '3';
    process.env.XP_PER_EXPERIENCE_COMMENT = '4';

    const usersBefore = await prisma.user.count();
    const ledgerBefore = await prisma.rewardLedger.count();

    try {
      const res = await request(app).get('/gamification/rules');
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        xpPerRead: 17,
        xpPerComment: 3,
        xpPerExperienceComment: 4,
      });
      expect(res.headers['cache-control']).toBe('public, max-age=60');
      // Global middleware may set Vary (e.g. Accept-Encoding); must not personalize on Authorization.
      expect(String(res.headers['vary'] ?? '')).not.toMatch(/Authorization/i);

      expect(await prisma.user.count()).toBe(usersBefore);
      expect(await prisma.rewardLedger.count()).toBe(ledgerBefore);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('falls back to defaults when env vars are unset', async () => {
    const previous = {
      XP_PER_READ: process.env.XP_PER_READ,
      XP_PER_COMMENT: process.env.XP_PER_COMMENT,
      XP_PER_EXPERIENCE_COMMENT: process.env.XP_PER_EXPERIENCE_COMMENT,
    };
    delete process.env.XP_PER_READ;
    delete process.env.XP_PER_COMMENT;
    delete process.env.XP_PER_EXPERIENCE_COMMENT;

    try {
      const res = await request(app).get('/gamification/rules');
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        xpPerRead: 10,
        xpPerComment: 1,
        xpPerExperienceComment: 1,
      });
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('default mission catalog language', () => {
  it('uses natural pt-BR titles (no English seed copy)', () => {
    const titles = DEFAULT_MISSIONS.map((m) => m.title);
    expect(titles).toContain('Ler 10 publicações');
    expect(titles).not.toContain('Read 10 posts');
    for (const mission of DEFAULT_MISSIONS) {
      expect(mission.title).not.toMatch(/Read \d+ posts/i);
      expect(mission.description).not.toMatch(/Read \d+ different posts/i);
    }
  });
});
