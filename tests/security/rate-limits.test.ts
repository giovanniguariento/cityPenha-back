import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedUser, TEST_UIDS } from '../helpers/seed';
import {
  mockWordpressPostExists,
  mockWordpressSignupCreate,
  restoreWordpressMocks,
  stubPost,
} from '../helpers/wordpressMock';

const POST_ID = 101;
const VISITOR_A = '550e8400-e29b-41d4-a716-446655440001';
const VISITOR_B = '550e8400-e29b-41d4-a716-446655440002';
const VISITOR_C = '550e8400-e29b-41d4-a716-446655440003';

describe('rate limits smoke (L5)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
    mockWordpressPostExists(stubPost(POST_ID));
  });

  afterEach(() => {
    restoreWordpressMocks();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('POST /post/:id/view returns 429 after VIEW_RATE_LIMIT_PER_IP is exceeded', async () => {
    expect(process.env.VIEW_RATE_LIMIT_PER_IP).toBe('2');

    const first = await request(app)
      .post(`/post/${POST_ID}/view`)
      .send({ visitorId: VISITOR_A });
    expect(first.status).toBe(200);

    const second = await request(app)
      .post(`/post/${POST_ID}/view`)
      .send({ visitorId: VISITOR_B });
    expect(second.status).toBe(200);

    const third = await request(app)
      .post(`/post/${POST_ID}/view`)
      .send({ visitorId: VISITOR_C });
    expect(third.status).toBe(429);
    expect(third.body.error).toBe('TOO_MANY_REQUESTS');
    expect(third.body.message).toMatch(/view requests/i);
  });

  it('authenticated write returns 429 after WRITE_RATE_LIMIT_MAX is exceeded', async () => {
    expect(process.env.WRITE_RATE_LIMIT_MAX).toBe('2');
    const user = await seedUser({ withSystemFolders: true });
    const auth = bearerFor(user.firebaseUid, user.email);

    const first = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(first.status).toBe(200);

    const second = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(second.status).toBe(200);

    const third = await request(app)
      .post(`/post/${POST_ID}/like`)
      .set('Authorization', auth)
      .send({});
    expect(third.status).toBe(429);
    expect(third.body.error).toBe('TOO_MANY_REQUESTS');
    expect(third.body.message).toMatch(/Too many requests/i);
  });

  // ─── L5 / Stage C ──────────────────────────────────────────────────────────────────────────────
  //
  // Coverage map of the limiters (see src/middleware/*RateLimit*.ts):
  //   postViewRateLimit / writeRateLimit ........ above
  //   signupRateLimit, ogImageRateLimit ......... here (per-IP; tight env in tests/setup/env.rateLimits.ts)
  //   per-user keying of writeRateLimit ......... here
  //   avatarUploadRateLimit, shortPostRateLimit,
  //   articleMediaUploadRateLimit ............... tests/security/uploads.test.ts ("rate limiter runs before
  //     Multer": 429 on the 4th request with error TOO_MANY_REQUESTS, payload never buffered, per-user
  //     isolation). Not duplicated here: their env (`*_RATE_LIMIT`) is tuned for that suite and the limiter
  //     must be asserted together with Multer ordering.
  //
  // Per-IP limiters key on `req.ip`; the app runs with `trust proxy = 1`, so `X-Forwarded-For` lets each
  // test use its own client IP and keeps the in-memory buckets independent of each other.
  const SAFE_PHOTO = 'https://example.com/avatar.png';

  describe('signupRateLimit (POST /user/signup, per IP)', () => {
    function signupAs(uid: string, ip: string) {
      return request(app)
        .post('/user/signup')
        .set('X-Forwarded-For', ip)
        .set('Authorization', bearerFor(uid, `${uid}@test.local`))
        .send({ email: `${uid}@test.local`, firebaseUid: uid, name: 'Novo Usuário', photoUrl: SAFE_PHOTO });
    }

    it('answers 429 (TOO_MANY_REQUESTS) on the 3rd attempt from the same IP, before touching WordPress or the DB', async () => {
      expect(process.env.SIGNUP_RATE_LIMIT_MAX).toBe('2');
      const wp = mockWordpressSignupCreate();
      const ip = '203.0.113.10';

      const created = await signupAs(TEST_UIDS.user, ip);
      expect(created.status).toBe(201);
      const again = await signupAs(TEST_UIDS.user, ip); // idempotent path still consumes a slot
      expect(again.status).toBe(200);
      expect(wp.createUser).toHaveBeenCalledTimes(1);

      const blocked = await signupAs(TEST_UIDS.user2, ip);

      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({
        error: 'TOO_MANY_REQUESTS',
        message: 'Too many signup attempts, please try again later',
        details: null,
      });
      expect(blocked.headers['retry-after']).toBeDefined();
      expect(Number(blocked.headers['ratelimit-limit'])).toBe(2);
      expect(blocked.headers['ratelimit-remaining']).toBe('0');
      // The throttled attempt never reached the controller: no WP user, no DB row.
      expect(wp.createUser).toHaveBeenCalledTimes(1);
      expect(await prisma.user.count({ where: { firebaseUid: TEST_UIDS.user2 } })).toBe(0);
    });

    it('is keyed by IP: another client IP is not throttled while the first one is blocked', async () => {
      const wp = mockWordpressSignupCreate();
      const noisyIp = '203.0.113.20';
      const quietIp = '203.0.113.21';

      // Attempts with an invalid token still count: the limiter runs before authentication.
      for (let i = 0; i < 2; i += 1) {
        const bad = await request(app)
          .post('/user/signup')
          .set('X-Forwarded-For', noisyIp)
          .set('Authorization', 'Bearer invalid')
          .send({});
        expect(bad.status, `attempt ${i + 1}`).toBe(401);
      }
      const blocked = await signupAs(TEST_UIDS.user, noisyIp);
      expect(blocked.status).toBe(429);
      expect(wp.createUser).not.toHaveBeenCalled();

      const other = await signupAs(TEST_UIDS.user, quietIp);
      expect(other.status).toBe(201);
      expect(wp.createUser).toHaveBeenCalledTimes(1);
    });
  });

  describe('ogImageRateLimit (GET /og-image, per IP)', () => {
    function og(ip: string, query: Record<string, string> = { title: 'Notícia' }) {
      return request(app).get('/og-image').set('X-Forwarded-For', ip).query(query);
    }

    it('answers 429 text/plain on the 3rd request from the same IP — valid and invalid requests both count', async () => {
      expect(process.env.OG_IMAGE_RATE_LIMIT_MAX).toBe('2');
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
      const ip = '203.0.113.30';

      const rendered = await og(ip);
      expect(rendered.status).toBe(200);
      expect(rendered.headers['content-type']).toMatch(/image\/jpeg/);
      const invalid = await og(ip, {}); // fails Zod validation, still consumes a slot
      expect(invalid.status).toBe(400);

      const blocked = await og(ip);

      expect(blocked.status).toBe(429);
      expect(blocked.type).toBe('text/plain');
      expect(blocked.text).toBe('Too many requests');
      expect(blocked.headers['retry-after']).toBeDefined();
      expect(Number(blocked.headers['ratelimit-limit'])).toBe(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('is keyed by IP: a different client still gets its image while the first is blocked', async () => {
      const noisyIp = '203.0.113.40';
      const quietIp = '203.0.113.41';
      await og(noisyIp);
      await og(noisyIp);
      expect((await og(noisyIp)).status).toBe(429);

      const other = await og(quietIp);

      expect(other.status).toBe(200);
      expect(other.headers['content-type']).toMatch(/image\/jpeg/);
    });
  });

  describe('writeRateLimit keyed per authenticated user', () => {
    function likeAs(auth: string, ip = '203.0.113.50') {
      return request(app)
        .post(`/post/${POST_ID}/like`)
        .set('X-Forwarded-For', ip)
        .set('Authorization', auth)
        .send({});
    }

    it("exhausting user A's quota returns 429 for A while user B (same IP) still succeeds with a fresh bucket", async () => {
      expect(process.env.WRITE_RATE_LIMIT_MAX).toBe('2');
      const userA = await seedUser({ firebaseUid: TEST_UIDS.user, withSystemFolders: true });
      const userB = await seedUser({ firebaseUid: TEST_UIDS.user2, withSystemFolders: true });
      const authA = bearerFor(userA.firebaseUid, userA.email);
      const authB = bearerFor(userB.firebaseUid, userB.email);

      expect((await likeAs(authA)).status).toBe(200);
      expect((await likeAs(authA)).status).toBe(200);
      const blockedA = await likeAs(authA);
      expect(blockedA.status).toBe(429);
      expect(blockedA.body).toEqual({
        error: 'TOO_MANY_REQUESTS',
        message: 'Too many requests, please try again later',
        details: null,
      });
      expect(blockedA.headers['retry-after']).toBeDefined();

      // Same client IP, different account → independent bucket.
      const firstB = await likeAs(authB);
      expect(firstB.status).toBe(200);
      expect(firstB.body.data.user.id).toBe(userB.id);
      expect(firstB.headers['ratelimit-remaining']).toBe('1');
      expect((await likeAs(authB)).status).toBe(200);
      expect((await likeAs(authB)).status).toBe(429); // B has its own limit too

      // The throttled requests never executed: each user's two accepted toggles (on, off) left no row;
      // had the 3rd (blocked) toggle run, a like row would exist.
      expect(await prisma.favorite.count({ where: { folder: { userId: userA.id }, wordpressPostId: POST_ID } })).toBe(0);
      expect(await prisma.favorite.count({ where: { folder: { userId: userB.id }, wordpressPostId: POST_ID } })).toBe(0);
    });

    it('the bucket follows the USER, not the IP: A moving to another IP is still throttled', async () => {
      const userA = await seedUser({ firebaseUid: TEST_UIDS.user, withSystemFolders: true });
      const authA = bearerFor(userA.firebaseUid, userA.email);

      expect((await likeAs(authA, '203.0.113.60')).status).toBe(200);
      expect((await likeAs(authA, '203.0.113.61')).status).toBe(200);
      expect((await likeAs(authA, '203.0.113.62')).status).toBe(429);
    });

    it("characterization: the bucket is shared by all of the user's write routes (not per endpoint)", async () => {
      const userA = await seedUser({ firebaseUid: TEST_UIDS.user, withSystemFolders: true });
      const authA = bearerFor(userA.firebaseUid, userA.email);

      expect((await likeAs(authA, '203.0.113.70')).status).toBe(200);
      const folder = await request(app)
        .post('/user/me/folders')
        .set('X-Forwarded-For', '203.0.113.70')
        .set('Authorization', authA)
        .send({ name: 'Viagens' });
      expect(folder.status).toBe(201);

      const throttled = await request(app)
        .post(`/user/read/${POST_ID}`)
        .set('X-Forwarded-For', '203.0.113.70')
        .set('Authorization', authA)
        .send({});
      expect(throttled.status).toBe(429);
    });

    it('read-only endpoints are never throttled by the write limiter', async () => {
      const userA = await seedUser({ firebaseUid: TEST_UIDS.user, withSystemFolders: true });
      const authA = bearerFor(userA.firebaseUid, userA.email);

      for (let i = 0; i < 5; i += 1) {
        const res = await request(app).get('/user/me/folders').set('Authorization', authA);
        expect(res.status, `GET #${i + 1}`).toBe(200);
      }
    });
  });
});
