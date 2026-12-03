import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { gamification } from '../../src/services';
import { postViewService } from '../../src/services/postView.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedUser, TEST_UIDS } from '../helpers/seed';
import { mockWordpressPostExists, restoreWordpressMocks, stubPost } from '../helpers/wordpressMock';

const VISITOR_UUID = '550e8400-e29b-41d4-a716-446655440000';
const VISITOR_UUID_2 = '550e8400-e29b-41d4-a716-446655440010';
const VISITOR_UUID_3 = '550e8400-e29b-41d4-a716-446655440020';
const OTHER_POST_ID = 202;
const POST_ID = 101;

describe('reads, XP and anonymous views', () => {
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

  it('grants READ_XP once via gamification.notify (idempotent)', async () => {
    const user = await seedUser();
    const first = await gamification.notify('read', {
      userId: user.id,
      wordpressPostId: POST_ID,
    });
    expect(first.rewards.some((r) => r.source === `READ_XP:${POST_ID}`)).toBe(true);
    expect(first.user.xp).toBe(10);

    const second = await gamification.notify('read', {
      userId: user.id,
      wordpressPostId: POST_ID,
    });
    expect(second.rewards.filter((r) => r.source === `READ_XP:${POST_ID}`)).toHaveLength(0);

    const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(refreshed.xp).toBe(10);

    const ledgerCount = await prisma.rewardLedger.count({
      where: { userId: user.id, source: `READ_XP:${POST_ID}` },
    });
    expect(ledgerCount).toBe(1);
  });

  it('POST /user/read/:postId awards XP then marks alreadyRead', async () => {
    const user = await seedUser();
    const auth = bearerFor(user.firebaseUid, user.email);

    const first = await request(app).post(`/user/read/${POST_ID}`).set('Authorization', auth).send({});
    expect(first.status).toBe(200);
    expect(first.body.data.alreadyRead).toBe(false);
    expect(first.body.data.user.xp).toBe(10);

    const second = await request(app).post(`/user/read/${POST_ID}`).set('Authorization', auth).send({});
    expect(second.status).toBe(200);
    expect(second.body.data.alreadyRead).toBe(true);
    expect(second.body.data.user.xp).toBe(10);
    expect(second.body.data.rewards).toEqual([]);
  });

  it('reopening an already-read article on a later day does not add today to frequency', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const user = await seedUser();
      const auth = bearerFor(user.firebaseUid, user.email);

      // Yesterday BR (2026-11-19 midday BRT = 15:00Z)
      await prisma.readPost.create({
        data: { userId: user.id, wordpressPostId: POST_ID, createdAt: new Date('2026-11-19T15:00:00.000Z') },
      });
      await prisma.rewardLedger.create({
        data: {
          userId: user.id,
          source: `READ_XP:${POST_ID}`,
          reason: 'granted',
          xpDelta: 10,
          coinsDelta: 0,
        },
      });
      await prisma.user.update({ where: { id: user.id }, data: { xp: 10 } });

      // Today BR (2026-11-20 midday)
      vi.setSystemTime(new Date('2026-11-20T15:00:00.000Z'));

      const reopen = await request(app).post(`/user/read/${POST_ID}`).set('Authorization', auth).send({});
      expect(reopen.status).toBe(200);
      expect(reopen.body.data.alreadyRead).toBe(true);
      expect(reopen.body.data.rewards).toEqual([]);
      expect(reopen.body.data.daysWithReads).toEqual(['2026-11-19']);
      expect(reopen.body.data.user.xp).toBe(10);

      const frequency = await request(app)
        .get('/user/me/frequency')
        .set('Authorization', auth);
      expect(frequency.status).toBe(200);
      expect(frequency.body.data.daysWithReads).toEqual(['2026-11-19']);
      expect(frequency.body.data.today).toBe('2026-11-20');
      expect(frequency.body.data.readToday).toBe(false);

      const readCount = await prisma.readPost.count({
        where: { userId: user.id, wordpressPostId: POST_ID },
      });
      expect(readCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('POST /post/:id/view requires UUID v4 visitorId', async () => {
    const res = await request(app).post(`/post/${POST_ID}/view`).send({ visitorId: 'bad' });
    expect(res.status).toBe(400);
  });

  it('POST /post/:id/view records anonymous view', async () => {
    const res = await request(app)
      .post(`/post/${POST_ID}/view`)
      .send({ visitorId: VISITOR_UUID });
    expect(res.status).toBe(200);
    expect(res.body.data.alreadyViewed).toBe(false);

    const again = await request(app)
      .post(`/post/${POST_ID}/view`)
      .send({ visitorId: VISITOR_UUID });
    expect(again.status).toBe(200);
    expect(again.body.data.alreadyViewed).toBe(true);
  });

  it('rejects registered users from anonymous view endpoint', async () => {
    const user = await seedUser({ firebaseUid: TEST_UIDS.user });
    const res = await request(app)
      .post(`/post/${POST_ID}/view`)
      .set('Authorization', bearerFor(user.firebaseUid, user.email))
      .send({ visitorId: VISITOR_UUID });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Logged-in users must use POST \/user\/read/i);
  });

  describe('viewsCount aggregation (L3 / Stage B5)', () => {
    async function readAs(user: { firebaseUid: string; email: string }, postId = POST_ID) {
      return request(app)
        .post(`/user/read/${postId}`)
        .set('Authorization', bearerFor(user.firebaseUid, user.email))
        .send({});
    }

    async function viewAsVisitor(visitorId: string, postId = POST_ID) {
      return request(app).post(`/post/${postId}/view`).send({ visitorId });
    }

    it('viewsCount = authenticated read_posts + distinct anonymous post_views, reported by both endpoints', async () => {
      const reader1 = await seedUser({ firebaseUid: TEST_UIDS.user });
      const reader2 = await seedUser({ firebaseUid: TEST_UIDS.user2 });

      const read1 = await readAs(reader1);
      expect(read1.status).toBe(200);
      expect(read1.body.data.viewsCount).toBe(1);

      const view1 = await viewAsVisitor(VISITOR_UUID);
      expect(view1.status).toBe(200);
      expect(view1.body.data).toMatchObject({ wordpressPostId: POST_ID, alreadyViewed: false, viewsCount: 2 });

      const read2 = await readAs(reader2);
      expect(read2.body.data.viewsCount).toBe(3);

      const view2 = await viewAsVisitor(VISITOR_UUID_2);
      expect(view2.body.data).toMatchObject({ alreadyViewed: false, viewsCount: 4 });

      // The response value is exactly the sum of the two source tables.
      expect(await prisma.readPost.count({ where: { wordpressPostId: POST_ID } })).toBe(2);
      expect(await prisma.postView.count({ where: { wordpressPostId: POST_ID } })).toBe(2);
      expect(await postViewService.getViewsCount(POST_ID)).toBe(4);
    });

    it('duplicate reads by the same user and duplicate views by the same visitor never double-count', async () => {
      const reader = await seedUser({ firebaseUid: TEST_UIDS.user });

      await readAs(reader);
      await viewAsVisitor(VISITOR_UUID);
      expect(await postViewService.getViewsCount(POST_ID)).toBe(2);

      const readAgain = await readAs(reader);
      expect(readAgain.status).toBe(200);
      expect(readAgain.body.data).toMatchObject({ alreadyRead: true, viewsCount: 2 });

      const viewAgain = await viewAsVisitor(VISITOR_UUID);
      expect(viewAgain.status).toBe(200);
      expect(viewAgain.body.data).toMatchObject({ alreadyViewed: true, viewsCount: 2 });

      // Same visitor, id re-sent with surrounding whitespace → still the same visitor.
      const padded = await viewAsVisitor(`  ${VISITOR_UUID}  `);
      expect(padded.status).toBe(200);
      expect(padded.body.data).toMatchObject({ alreadyViewed: true, viewsCount: 2 });

      expect(await prisma.readPost.count({ where: { wordpressPostId: POST_ID } })).toBe(1);
      expect(await prisma.postView.count({ where: { wordpressPostId: POST_ID } })).toBe(1);
    });

    it('counts per post: the same visitor/user on another post adds to that post only', async () => {
      const reader = await seedUser({ firebaseUid: TEST_UIDS.user });

      await readAs(reader, POST_ID);
      await viewAsVisitor(VISITOR_UUID, POST_ID);

      const otherRead = await readAs(reader, OTHER_POST_ID);
      expect(otherRead.body.data).toMatchObject({ wordpressPostId: OTHER_POST_ID, alreadyRead: false, viewsCount: 1 });
      const otherView = await viewAsVisitor(VISITOR_UUID, OTHER_POST_ID);
      expect(otherView.body.data).toMatchObject({ wordpressPostId: OTHER_POST_ID, alreadyViewed: false, viewsCount: 2 });

      expect(await postViewService.getViewsCount(POST_ID)).toBe(2);
      expect(await postViewService.getViewsCount(OTHER_POST_ID)).toBe(2);
    });

    it('batch getViewsCounts (feed path) sums reads + anonymous views per post and zero-fills unseen ids', async () => {
      const reader1 = await seedUser({ firebaseUid: TEST_UIDS.user });
      const reader2 = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      await prisma.readPost.createMany({
        data: [
          { userId: reader1.id, wordpressPostId: POST_ID },
          { userId: reader2.id, wordpressPostId: POST_ID },
          { userId: reader1.id, wordpressPostId: OTHER_POST_ID },
        ],
      });
      await viewAsVisitor(VISITOR_UUID, POST_ID);
      await viewAsVisitor(VISITOR_UUID_2, POST_ID);
      await viewAsVisitor(VISITOR_UUID_3, 303);

      const counts = await postViewService.getViewsCounts([POST_ID, OTHER_POST_ID, 303, 404, POST_ID]);

      expect(Object.fromEntries(counts)).toEqual({
        [POST_ID]: 4, // 2 reads + 2 anonymous
        [OTHER_POST_ID]: 1, // reads only
        303: 1, // anonymous only
        404: 0, // no activity
      });
      expect(Object.fromEntries(await postViewService.getViewsCounts([]))).toEqual({});
    });
  });

  describe('GET /user/me/frequency — Brazil civil-day bucketing (L3 / Stage B5)', () => {
    beforeEach(() => {
      // Only Date is faked: timers/nextTick/IO stay real so Express, Supertest and Prisma keep working.
      vi.useFakeTimers({ toFake: ['Date'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function frequencyAs(user: { firebaseUid: string; email: string }) {
      return request(app)
        .get('/user/me/frequency')
        .set('Authorization', bearerFor(user.firebaseUid, user.email));
    }

    async function seedReadAt(userId: string, wordpressPostId: number, iso: string) {
      return prisma.readPost.create({ data: { userId, wordpressPostId, createdAt: new Date(iso) } });
    }

    it('a read at 02:59:59Z belongs to the previous BR day, one at 03:00:00Z to the next (UTC−3 boundary)', async () => {
      const user = await seedUser();
      await seedReadAt(user.id, 1, '2026-11-20T02:59:59.000Z'); // 2026-11-19 23:59:59 BRT
      await seedReadAt(user.id, 2, '2026-11-20T03:00:00.000Z'); // 2026-11-20 00:00:00 BRT
      vi.setSystemTime(new Date('2026-11-20T12:00:00.000Z'));

      const res = await frequencyAs(user);

      expect(res.status).toBe(200);
      expect(res.body.data.daysWithReads).toEqual(['2026-11-19', '2026-11-20']);
      expect(res.body.data.today).toBe('2026-11-20');
    });

    it('a UTC-midnight read still counts for the previous BR day (naive UTC bucketing would say the 20th)', async () => {
      const user = await seedUser();
      await seedReadAt(user.id, 1, '2026-11-20T00:30:00.000Z'); // 2026-11-19 21:30 BRT
      vi.setSystemTime(new Date('2026-11-20T12:00:00.000Z'));

      const res = await frequencyAs(user);

      expect(res.body.data.daysWithReads).toEqual(['2026-11-19']);
    });

    it('collapses several reads inside the same BR day (03:00:00Z → next 02:59:59Z) into one sorted entry', async () => {
      const user = await seedUser();
      await seedReadAt(user.id, 1, '2026-11-21T02:59:59.000Z'); // BR 20th (late)
      await seedReadAt(user.id, 2, '2026-11-20T03:00:00.000Z'); // BR 20th (first instant)
      await seedReadAt(user.id, 3, '2026-11-20T15:00:00.000Z'); // BR 20th (midday)
      await seedReadAt(user.id, 4, '2026-11-18T10:00:00.000Z'); // BR 18th
      vi.setSystemTime(new Date('2026-11-21T12:00:00.000Z'));

      const res = await frequencyAs(user);

      expect(res.body.data.daysWithReads).toEqual(['2026-11-18', '2026-11-20']);
    });

    it('today flips at 03:00:00Z (BR midnight), not at UTC midnight', async () => {
      const user = await seedUser();

      vi.setSystemTime(new Date('2026-11-20T02:59:59.000Z'));
      expect((await frequencyAs(user)).body.data.today).toBe('2026-11-19');

      vi.setSystemTime(new Date('2026-11-20T03:00:00.000Z'));
      expect((await frequencyAs(user)).body.data.today).toBe('2026-11-20');

      // UTC already rolled over to the 21st, Brazil has 3 more hours of the 20th.
      vi.setSystemTime(new Date('2026-11-21T00:00:00.000Z'));
      expect((await frequencyAs(user)).body.data.today).toBe('2026-11-20');
    });

    it('only returns the caller\'s own reads and an empty list for a user with none', async () => {
      const user = await seedUser({ firebaseUid: TEST_UIDS.user });
      const other = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      await seedReadAt(other.id, 1, '2026-11-19T15:00:00.000Z');
      vi.setSystemTime(new Date('2026-11-20T12:00:00.000Z'));

      const mine = await frequencyAs(user);
      expect(mine.status).toBe(200);
      expect(mine.body.data).toEqual({
        daysWithReads: [],
        today: '2026-11-20',
        readsToday: 0,
        currentStreak: 0,
        readToday: false,
        graceActive: false,
      });

      const theirs = await frequencyAs(other);
      expect(theirs.body.data.daysWithReads).toEqual(['2026-11-19']);
    });

    it('requires authentication', async () => {
      const res = await request(app).get('/user/me/frequency');
      expect(res.status).toBe(401);
    });

    describe('canonical streak fields across Saturday night → Sunday morning (P0-08)', () => {
      // 2026-11-28 is a Saturday in Brazil; BR Sunday 2026-11-29 starts at 2026-11-29T03:00:00Z.
      async function seedThuToSatStreak(userId: string) {
        await seedReadAt(userId, 1, '2026-11-26T15:00:00.000Z'); // Thu
        await seedReadAt(userId, 2, '2026-11-27T15:00:00.000Z'); // Fri
        await seedReadAt(userId, 3, '2026-11-28T22:00:00.000Z'); // Sat 19:00 BRT
      }

      it('Saturday 23:59 BRT (02:59Z): read today, streak 3, no grace', async () => {
        const user = await seedUser();
        await seedThuToSatStreak(user.id);
        vi.setSystemTime(new Date('2026-11-29T02:59:59.000Z'));

        const res = await frequencyAs(user);

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({
          daysWithReads: ['2026-11-26', '2026-11-27', '2026-11-28'],
          today: '2026-11-28',
          readsToday: 1,
          currentStreak: 3,
          readToday: true,
          graceActive: false,
        });
      });

      it('Sunday 00:00 BRT (03:00Z): streak survives the week rollover on grace (never resets to 0)', async () => {
        const user = await seedUser();
        await seedThuToSatStreak(user.id);
        vi.setSystemTime(new Date('2026-11-29T03:00:00.000Z'));

        const res = await frequencyAs(user);

        expect(res.status).toBe(200);
        expect(res.body.data.today).toBe('2026-11-29');
        expect(res.body.data.currentStreak).toBe(3);
        expect(res.body.data.currentStreak).toBeGreaterThan(0);
        expect(res.body.data.readToday).toBe(false);
        expect(res.body.data.graceActive).toBe(true);
      });

      it('after reading on Sunday morning: readToday true, grace off, streak 4', async () => {
        const user = await seedUser();
        await seedThuToSatStreak(user.id);
        await seedReadAt(user.id, 4, '2026-11-29T12:00:00.000Z'); // Sun 09:00 BRT
        vi.setSystemTime(new Date('2026-11-29T13:00:00.000Z'));

        const res = await frequencyAs(user);

        expect(res.body.data).toEqual({
          daysWithReads: ['2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29'],
          today: '2026-11-29',
          readsToday: 1,
          currentStreak: 4,
          readToday: true,
          graceActive: false,
        });
      });

      it('Monday 00:00 BRT without a Sunday read: grace exhausted, streak 0', async () => {
        const user = await seedUser();
        await seedThuToSatStreak(user.id);
        vi.setSystemTime(new Date('2026-11-30T03:00:00.000Z'));

        const res = await frequencyAs(user);

        expect(res.body.data).toEqual(
          expect.objectContaining({
            today: '2026-11-30',
            currentStreak: 0,
            readToday: false,
            graceActive: false,
          })
        );
      });

      it('GET /user/me/frequency is read-only (no ledger/mission/user writes)', async () => {
        const user = await seedUser();
        await seedThuToSatStreak(user.id);
        vi.setSystemTime(new Date('2026-11-29T03:00:00.000Z'));
        const before = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });

        await frequencyAs(user);

        expect(await prisma.rewardLedger.count({ where: { userId: user.id } })).toBe(0);
        expect(await prisma.userMission.count({ where: { userId: user.id } })).toBe(0);
        expect(await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).toEqual(before);
      });

      it('readsToday counts distinct BR-day reads and ignores other users (P1-07)', async () => {
        const user = await seedUser({ firebaseUid: TEST_UIDS.user });
        const other = await seedUser({ firebaseUid: TEST_UIDS.user2 });
        await seedReadAt(user.id, 1, '2026-11-29T02:59:59.000Z'); // still Sat BR
        await seedReadAt(user.id, 2, '2026-11-29T03:00:00.000Z'); // Sun BR
        await seedReadAt(user.id, 3, '2026-11-29T15:00:00.000Z'); // Sun BR
        await seedReadAt(other.id, 4, '2026-11-29T15:00:00.000Z');
        vi.setSystemTime(new Date('2026-11-29T16:00:00.000Z'));

        const res = await frequencyAs(user);

        expect(res.status).toBe(200);
        expect(res.body.data.today).toBe('2026-11-29');
        expect(res.body.data.readsToday).toBe(2);
        expect(res.body.data.readToday).toBe(true);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.headers['vary']).toMatch(/Authorization/i);
      });
    });
  });
});
