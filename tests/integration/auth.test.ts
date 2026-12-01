import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedUser, TEST_UIDS } from '../helpers/seed';
import {
  mockWordpressHomeFeed,
  restoreWordpressMocks,
  stubPost,
} from '../helpers/wordpressMock';

describe('auth middleware (HTTP)', () => {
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

  it('returns 401 when Authorization header is missing', async () => {
    const res = await request(app).get('/user/me');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('UNAUTHORIZED');
  });

  it('returns 401 for invalid token', async () => {
    const res = await request(app).get('/user/me').set('Authorization', 'Bearer invalid');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('UNAUTHORIZED');
  });

  it('returns 401 when token is valid but user is not registered', async () => {
    const res = await request(app)
      .get('/user/me')
      .set('Authorization', bearerFor(TEST_UIDS.unregistered));
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/not registered/i);
  });

  it('allows registered users on requireAuth routes', async () => {
    const user = await seedUser();
    const res = await request(app)
      .get('/user/me')
      .set('Authorization', bearerFor(user.firebaseUid, user.email));
    expect(res.status).toBe(200);
    expect(res.body.data.user.id).toBe(user.id);
  });

  it('optionalAuth: invalid Bearer on GET /home returns 401 (not anonymous)', async () => {
    mockWordpressHomeFeed([stubPost(101)]);
    const res = await request(app).get('/home').set('Authorization', 'Bearer invalid');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('UNAUTHORIZED');
    expect(res.body.message).toMatch(/invalid or expired/i);
  });

  it('optionalAuth: omitting Authorization on GET /home allows anonymous 200', async () => {
    mockWordpressHomeFeed([stubPost(101)]);
    const res = await request(app).get('/home');
    expect(res.status).toBe(200);
    expect(res.body.data.carousel).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 101 })])
    );
    expect(res.body.data.carousel[0].savedFolderIds).toEqual([]);
    expect(res.body.data.carousel[0].viewed).toBe(false);
  });
});
