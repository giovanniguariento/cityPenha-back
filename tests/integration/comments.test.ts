import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { wordpressService } from '../../src/services/wordpress.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedUser, TEST_UIDS } from '../helpers/seed';
import { mockWordpressPostExists, restoreWordpressMocks, stubPost } from '../helpers/wordpressMock';

const POST_ID = 101;

describe('comments API (H3)', () => {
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

  it('creates a top-level comment and returns CommentView + gamification snapshot', async () => {
    const user = await seedUser({ firebaseUid: TEST_UIDS.user, name: 'Commenter' });
    const auth = bearerFor(user.firebaseUid, user.email);

    const res = await request(app)
      .post(`/post/${POST_ID}/comments`)
      .set('Authorization', auth)
      .send({ content: '  Hello Penha  ' });

    expect(res.status).toBe(201);
    expect(res.body.data.comment.content).toBe('Hello Penha');
    expect(res.body.data.comment.author.id).toBe(user.id);
    expect(res.body.data.comment.author.name).toBe('Commenter');
    expect(res.body.data.comment.likeCount).toBe(0);
    expect(res.body.data.comment.replyCount).toBe(0);
    expect(res.body.data.comment.isOwn).toBe(true);
    expect(res.body.data.comment.liked).toBe(false);
    expect(res.body.data.user.id).toBe(user.id);
    expect(Array.isArray(res.body.data.missions)).toBe(true);
    expect(Array.isArray(res.body.data.rewards)).toBe(true);

    const stored = await prisma.comment.findUniqueOrThrow({
      where: { id: res.body.data.comment.id },
    });
    expect(stored.content).toBe('Hello Penha');
    expect(stored.userId).toBe(user.id);
    expect(stored.wordpressPostId).toBe(POST_ID);
    expect(stored.parentId).toBeNull();
  });

  it('grants COMMENT_XP once per created comment (+1 XP, one ledger row)', async () => {
    const user = await seedUser();
    const auth = bearerFor(user.firebaseUid, user.email);

    const first = await request(app)
      .post(`/post/${POST_ID}/comments`)
      .set('Authorization', auth)
      .send({ content: 'First comment XP' });

    expect(first.status).toBe(201);
    const commentId = first.body.data.comment.id as string;
    const xpSource = `COMMENT_XP:${commentId}`;
    expect(first.body.data.rewards.some((r: { source: string; xpDelta: number }) => r.source === xpSource && r.xpDelta === 1)).toBe(
      true
    );
    expect(first.body.data.user.xp).toBe(1);

    const second = await request(app)
      .post(`/post/${POST_ID}/comments`)
      .set('Authorization', auth)
      .send({ content: 'Second comment XP' });
    expect(second.status).toBe(201);
    const secondId = second.body.data.comment.id as string;
    expect(secondId).not.toBe(commentId);
    expect(
      second.body.data.rewards.some(
        (r: { source: string; xpDelta: number }) =>
          r.source === `COMMENT_XP:${secondId}` && r.xpDelta === 1
      )
    ).toBe(true);
    expect(second.body.data.user.xp).toBe(2);

    const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(refreshed.xp).toBe(2);

    const firstLedger = await prisma.rewardLedger.count({
      where: { userId: user.id, source: xpSource },
    });
    expect(firstLedger).toBe(1);

    const allCommentXp = await prisma.rewardLedger.count({
      where: { userId: user.id, source: { startsWith: 'COMMENT_XP:' } },
    });
    expect(allCommentXp).toBe(2);
  });

  it('toggles like on a comment without granting XP', async () => {
    const author = await seedUser({ firebaseUid: TEST_UIDS.user });
    const liker = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const comment = await prisma.comment.create({
      data: {
        userId: author.id,
        wordpressPostId: POST_ID,
        content: 'Like me',
      },
    });

    const auth = bearerFor(liker.firebaseUid, liker.email);

    const liked = await request(app)
      .post(`/comment/${comment.id}/like`)
      .set('Authorization', auth)
      .send({});
    expect(liked.status).toBe(200);
    expect(liked.body.data.liked).toBe(true);
    expect(liked.body.data.likeCount).toBe(1);

    const likeRow = await prisma.commentLike.findUnique({
      where: { commentId_userId: { commentId: comment.id, userId: liker.id } },
    });
    expect(likeRow).not.toBeNull();

    const afterLike = await prisma.user.findUniqueOrThrow({ where: { id: liker.id } });
    expect(afterLike.xp).toBe(0);

    const unliked = await request(app)
      .post(`/comment/${comment.id}/like`)
      .set('Authorization', auth)
      .send({});
    expect(unliked.status).toBe(200);
    expect(unliked.body.data.liked).toBe(false);
    expect(unliked.body.data.likeCount).toBe(0);

    const afterUnlike = await prisma.commentLike.findUnique({
      where: { commentId_userId: { commentId: comment.id, userId: liker.id } },
    });
    expect(afterUnlike).toBeNull();
  });

  it('allows the author to delete their own comment', async () => {
    const user = await seedUser();
    const comment = await prisma.comment.create({
      data: {
        userId: user.id,
        wordpressPostId: POST_ID,
        content: 'Delete me',
      },
    });

    const res = await request(app)
      .delete(`/comment/${comment.id}`)
      .set('Authorization', bearerFor(user.firebaseUid, user.email));

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(comment.id);

    const gone = await prisma.comment.findUnique({ where: { id: comment.id } });
    expect(gone).toBeNull();
  });

  it('rejects empty content and missing WordPress post', async () => {
    const user = await seedUser();
    const auth = bearerFor(user.firebaseUid, user.email);

    const empty = await request(app)
      .post(`/post/${POST_ID}/comments`)
      .set('Authorization', auth)
      .send({ content: '   ' });
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe('VALIDATION_ERROR');

    restoreWordpressMocks();
    vi.spyOn(wordpressService, 'getPost').mockRejectedValue(new Error('not found'));
    vi.spyOn(wordpressService, 'getAd').mockRejectedValue(new Error('not found'));

    const missingPost = await request(app)
      .post(`/post/99999/comments`)
      .set('Authorization', auth)
      .send({ content: 'orphan' });
    expect(missingPost.status).toBe(404);
    expect(missingPost.body.error).toBe('NOT_FOUND');
  });

  describe('reply integrity (H5 / Stage B2)', () => {
    const OTHER_POST_ID = 202;
    const MISSING_PARENT_ID = '00000000-0000-4000-8000-000000000098';

    /** Seeds a comment row directly (deterministic `createdAt` for ordering assertions). */
    async function seedComment(opts: {
      userId: string;
      content: string;
      wordpressPostId?: number;
      parentId?: string | null;
      createdAt?: Date;
    }) {
      return prisma.comment.create({
        data: {
          userId: opts.userId,
          wordpressPostId: opts.wordpressPostId ?? POST_ID,
          content: opts.content,
          parentId: opts.parentId ?? null,
          ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
        },
      });
    }

    it('re-roots a reply-to-a-reply onto the top-level root comment (max depth 1)', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const replier = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const root = await seedComment({ userId: author.id, content: 'Root' });
      const auth = bearerFor(replier.firebaseUid, replier.email);

      const first = await request(app)
        .post(`/post/${POST_ID}/comments`)
        .set('Authorization', auth)
        .send({ content: 'First reply', parentId: root.id });
      expect(first.status).toBe(201);
      const firstReplyId = first.body.data.comment.id as string;
      expect((await prisma.comment.findUniqueOrThrow({ where: { id: firstReplyId } })).parentId).toBe(
        root.id
      );

      const nested = await request(app)
        .post(`/post/${POST_ID}/comments`)
        .set('Authorization', auth)
        .send({ content: 'Reply to the reply', parentId: firstReplyId });
      expect(nested.status).toBe(201);

      const nestedRow = await prisma.comment.findUniqueOrThrow({
        where: { id: nested.body.data.comment.id },
      });
      // Re-rooted: points at the root, NOT at the first reply.
      expect(nestedRow.parentId).toBe(root.id);
      expect(nestedRow.parentId).not.toBe(firstReplyId);
      expect(nestedRow.wordpressPostId).toBe(POST_ID);

      // No third level exists: nothing hangs under the first reply.
      expect(await prisma.comment.count({ where: { parentId: firstReplyId } })).toBe(0);
      expect(await prisma.comment.count({ where: { parentId: root.id } })).toBe(2);
      expect(await prisma.comment.count({ where: { parentId: null } })).toBe(1);
    });

    it('rejects a reply whose parentId belongs to a different wordpressPostId (404, nothing persisted)', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const replier = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const foreignRoot = await seedComment({
        userId: author.id,
        wordpressPostId: OTHER_POST_ID,
        content: 'Root on another post',
      });
      const before = await prisma.comment.count();
      expect(before).toBe(1);

      const res = await request(app)
        .post(`/post/${POST_ID}/comments`)
        .set('Authorization', bearerFor(replier.firebaseUid, replier.email))
        .send({ content: 'Cross-post injection', parentId: foreignRoot.id });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');

      expect(await prisma.comment.count()).toBe(before);
      expect(await prisma.comment.count({ where: { userId: replier.id } })).toBe(0);
      expect(await prisma.comment.count({ where: { parentId: foreignRoot.id } })).toBe(0);
      expect(await prisma.comment.count({ where: { wordpressPostId: POST_ID } })).toBe(0);
      // A rejected comment must not pay XP either.
      expect(await prisma.rewardLedger.count({ where: { userId: replier.id } })).toBe(0);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: replier.id } })).xp).toBe(0);
    });

    it('returns 404 for a nonexistent parentId and persists nothing', async () => {
      const user = await seedUser();

      const res = await request(app)
        .post(`/post/${POST_ID}/comments`)
        .set('Authorization', bearerFor(user.firebaseUid, user.email))
        .send({ content: 'Reply to nowhere', parentId: MISSING_PARENT_ID });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('NOT_FOUND');
      expect(await prisma.comment.count()).toBe(0);
      expect(await prisma.rewardLedger.count({ where: { userId: user.id } })).toBe(0);
    });

    it('deleting a root comment cascades to its replies and leaves unrelated threads intact', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const other = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const root = await seedComment({ userId: author.id, content: 'Root to delete' });
      const replyA = await seedComment({ userId: other.id, content: 'Reply A', parentId: root.id });
      const replyB = await seedComment({ userId: author.id, content: 'Reply B', parentId: root.id });
      const unrelatedRoot = await seedComment({ userId: other.id, content: 'Unrelated root' });
      const unrelatedReply = await seedComment({
        userId: author.id,
        content: 'Unrelated reply',
        parentId: unrelatedRoot.id,
      });
      expect(await prisma.comment.count()).toBe(5);

      const res = await request(app)
        .delete(`/comment/${root.id}`)
        .set('Authorization', bearerFor(author.firebaseUid, author.email));
      expect(res.status).toBe(200);
      expect(res.body.data.id).toBe(root.id);

      const gone = await prisma.comment.findMany({
        where: { id: { in: [root.id, replyA.id, replyB.id] } },
      });
      expect(gone).toHaveLength(0);

      const remaining = await prisma.comment.findMany();
      expect(remaining.map((c) => c.id).sort()).toEqual([unrelatedRoot.id, unrelatedReply.id].sort());
    });

    it('GET /comment/:id/replies returns replies in ascending order with working cursor pagination', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const root = await seedComment({
        userId: author.id,
        content: 'Root',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      // Inserted out of chronological order on purpose, so DB insertion order != expected order.
      const insertionOrder = [3, 1, 5, 2, 4];
      const byIndex = new Map<number, string>();
      for (const n of insertionOrder) {
        const reply = await seedComment({
          userId: author.id,
          content: `Reply ${n}`,
          parentId: root.id,
          createdAt: new Date(`2026-01-01T00:00:0${n}.000Z`),
        });
        byIndex.set(n, reply.id);
      }
      // A reply on another thread must never leak into this thread's pages.
      const otherRoot = await seedComment({ userId: author.id, content: 'Other root' });
      await seedComment({ userId: author.id, content: 'Other reply', parentId: otherRoot.id });

      const expectedIds = [1, 2, 3, 4, 5].map((n) => byIndex.get(n) as string);

      const page1 = await request(app).get(`/comment/${root.id}/replies`).query({ limit: 2 });
      expect(page1.status).toBe(200);
      expect(page1.body.data.map((c: { id: string }) => c.id)).toEqual(expectedIds.slice(0, 2));
      expect(page1.body.data.map((c: { content: string }) => c.content)).toEqual([
        'Reply 1',
        'Reply 2',
      ]);
      expect(page1.body.meta.nextCursor).toBe(expectedIds[1]);
      // Replies never expose a nested replyCount (max depth 1).
      expect(page1.body.data[0]).not.toHaveProperty('replyCount');

      const page2 = await request(app)
        .get(`/comment/${root.id}/replies`)
        .query({ limit: 2, cursor: page1.body.meta.nextCursor });
      expect(page2.status).toBe(200);
      expect(page2.body.data.map((c: { id: string }) => c.id)).toEqual(expectedIds.slice(2, 4));
      expect(page2.body.meta.nextCursor).toBe(expectedIds[3]);

      const page3 = await request(app)
        .get(`/comment/${root.id}/replies`)
        .query({ limit: 2, cursor: page2.body.meta.nextCursor });
      expect(page3.status).toBe(200);
      expect(page3.body.data.map((c: { id: string }) => c.id)).toEqual(expectedIds.slice(4));
      expect(page3.body.meta.nextCursor).toBeNull();

      // Asking through a reply id resolves to the same root thread.
      const viaReply = await request(app).get(`/comment/${expectedIds[2]}/replies`);
      expect(viaReply.status).toBe(200);
      expect(viaReply.body.data.map((c: { id: string }) => c.id)).toEqual(expectedIds);
      expect(viaReply.body.meta.nextCursor).toBeNull();

      const missing = await request(app).get(`/comment/${MISSING_PARENT_ID}/replies`);
      expect(missing.status).toBe(404);
    });
  });

  describe('comment XP revocation on delete / anti-farming (H7 / Stage B2)', () => {
    /** Individual ledger rows plus their net XP sum for one source. */
    async function ledgerFor(userId: string, source: string) {
      const rows = await prisma.rewardLedger.findMany({
        where: { userId, source },
        orderBy: { createdAt: 'asc' },
      });
      return { rows, netXp: rows.reduce((sum, r) => sum + r.xpDelta, 0) };
    }

    async function userXp(userId: string): Promise<number> {
      return (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).xp;
    }

    async function createComment(auth: string, content: string): Promise<string> {
      const res = await request(app)
        .post(`/post/${POST_ID}/comments`)
        .set('Authorization', auth)
        .send({ content });
      expect(res.status).toBe(201);
      return res.body.data.comment.id as string;
    }

    it('revokes COMMENT_XP when the author deletes the comment (xp back to baseline, net ledger 0)', async () => {
      const user = await seedUser();
      const auth = bearerFor(user.firebaseUid, user.email);
      const baseline = await userXp(user.id);
      expect(baseline).toBe(0);

      const commentId = await createComment(auth, 'Farm me');
      const source = `COMMENT_XP:${commentId}`;
      expect(await userXp(user.id)).toBe(baseline + 1);
      expect((await ledgerFor(user.id, source)).netXp).toBe(1);

      const del = await request(app).delete(`/comment/${commentId}`).set('Authorization', auth);
      expect(del.status).toBe(200);
      expect(await prisma.comment.findUnique({ where: { id: commentId } })).toBeNull();
      // P0-09: the response exposes the exact revoked delta so the UI can explain it.
      expect(del.body.data.id).toBe(commentId);
      expect(del.body.data.rewards).toEqual([
        { source, reason: 'revoked', coinsDelta: 0, xpDelta: -1 },
      ]);
      expect(del.body.data.user).toEqual({ id: user.id, xp: baseline, coins: 0 });
      expect(Array.isArray(del.body.data.missions)).toBe(true);
      expect(del.body.data).toHaveProperty('level');
      expect(del.body.data.completedMissionsCount).toBe(0);

      expect(await userXp(user.id)).toBe(baseline);

      const { rows, netXp } = await ledgerFor(user.id, source);
      expect(netXp).toBe(0);
      expect(rows).toHaveLength(2);
      expect(rows.filter((r) => r.reason === 'granted' && r.xpDelta === 1)).toHaveLength(1);
      expect(rows.filter((r) => r.reason === 'revoked' && r.xpDelta === -1)).toHaveLength(1);
    });

    it('repeated create→delete cycles cannot accumulate net positive XP', async () => {
      const user = await seedUser();
      const auth = bearerFor(user.firebaseUid, user.email);
      const cycles = 4;
      const sources: string[] = [];

      for (let i = 0; i < cycles; i += 1) {
        const commentId = await createComment(auth, `Cycle ${i}`);
        sources.push(`COMMENT_XP:${commentId}`);
        const del = await request(app).delete(`/comment/${commentId}`).set('Authorization', auth);
        expect(del.status).toBe(200);
      }

      expect(await prisma.comment.count({ where: { userId: user.id } })).toBe(0);
      expect(await userXp(user.id)).toBe(0);

      // Every cycle paid a grant, and each source is fully offset by its own revoke row.
      const allRows = await prisma.rewardLedger.findMany({
        where: { userId: user.id, source: { startsWith: 'COMMENT_XP:' } },
      });
      expect(allRows.filter((r) => r.xpDelta > 0)).toHaveLength(cycles);
      expect(allRows.reduce((sum, r) => sum + r.xpDelta, 0)).toBe(0);
      for (const source of sources) {
        expect((await ledgerFor(user.id, source)).netXp).toBe(0);
      }
    });

    it('deleting a root comment also revokes XP of the same author\'s cascaded replies (third-party XP untouched)', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const other = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const authorAuth = bearerFor(author.firebaseUid, author.email);
      const otherAuth = bearerFor(other.firebaseUid, other.email);

      const rootId = await createComment(authorAuth, 'Root');
      const reply = async (auth: string, content: string): Promise<string> => {
        const res = await request(app)
          .post(`/post/${POST_ID}/comments`)
          .set('Authorization', auth)
          .send({ content, parentId: rootId });
        expect(res.status).toBe(201);
        return res.body.data.comment.id as string;
      };
      const ownReplyId = await reply(authorAuth, 'Own reply');
      const foreignReplyId = await reply(otherAuth, 'Third-party reply');
      expect(await userXp(author.id)).toBe(2);
      expect(await userXp(other.id)).toBe(1);

      const del = await request(app).delete(`/comment/${rootId}`).set('Authorization', authorAuth);
      expect(del.status).toBe(200);
      expect(await prisma.comment.count()).toBe(0);
      expect(del.body.data.id).toBe(rootId);
      expect(del.body.data.rewards).toHaveLength(2);
      expect(del.body.data.rewards).toEqual(
        expect.arrayContaining([
          { source: `COMMENT_XP:${rootId}`, reason: 'revoked', coinsDelta: 0, xpDelta: -1 },
          { source: `COMMENT_XP:${ownReplyId}`, reason: 'revoked', coinsDelta: 0, xpDelta: -1 },
        ])
      );
      expect(JSON.stringify(del.body.data.rewards)).not.toContain(foreignReplyId);
      expect(del.body.data.user).toEqual({ id: author.id, xp: 0, coins: 0 });

      expect(await userXp(author.id)).toBe(0);
      expect((await ledgerFor(author.id, `COMMENT_XP:${rootId}`)).netXp).toBe(0);
      expect((await ledgerFor(author.id, `COMMENT_XP:${ownReplyId}`)).netXp).toBe(0);
      expect(await userXp(other.id)).toBe(1);
      expect((await ledgerFor(other.id, `COMMENT_XP:${foreignReplyId}`)).netXp).toBe(1);
    });
  });

  describe('listing, pagination & viewer flags (L2 / Stage B2)', () => {
    const OTHER_POST_ID = 202;

    async function seedTopLevel(opts: {
      userId: string;
      content: string;
      createdAt: Date;
      wordpressPostId?: number;
    }) {
      return prisma.comment.create({
        data: {
          userId: opts.userId,
          wordpressPostId: opts.wordpressPostId ?? POST_ID,
          content: opts.content,
          createdAt: opts.createdAt,
        },
      });
    }

    const ids = (body: { data: Array<{ id: string }> }): string[] => body.data.map((c) => c.id);

    it('lists top-level comments newest-first (createdAt desc) and excludes replies and other posts', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      // Inserted out of chronological order so insertion order != expected order.
      const created: Record<number, string> = {};
      for (const n of [3, 1, 4, 2]) {
        created[n] = (
          await seedTopLevel({
            userId: author.id,
            content: `Top ${n}`,
            createdAt: new Date(`2026-02-01T00:00:0${n}.000Z`),
          })
        ).id;
      }
      // Noise that must never show up in the top-level listing.
      await prisma.comment.create({
        data: {
          userId: author.id,
          wordpressPostId: POST_ID,
          content: 'A reply',
          parentId: created[4],
          createdAt: new Date('2026-02-01T00:00:09.000Z'),
        },
      });
      await seedTopLevel({
        userId: author.id,
        content: 'Other post',
        wordpressPostId: OTHER_POST_ID,
        createdAt: new Date('2026-02-01T00:00:08.000Z'),
      });

      const res = await request(app).get(`/post/${POST_ID}/comments`);

      expect(res.status).toBe(200);
      expect(ids(res.body)).toEqual([created[4], created[3], created[2], created[1]]);
      expect(res.body.data.map((c: { content: string }) => c.content)).toEqual([
        'Top 4',
        'Top 3',
        'Top 2',
        'Top 1',
      ]);
      expect(res.body.meta.nextCursor).toBeNull();
      // The comment with a reply reports it, without listing the reply inline.
      expect(res.body.data[0].replyCount).toBe(1);
    });

    it('cursor pagination walks every page with no gaps and no duplicates', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const total = 7;
      const byIndex = new Map<number, string>();
      // Insert in a scrambled order; createdAt alone defines the expected order.
      for (const n of [4, 1, 7, 3, 6, 2, 5]) {
        const row = await seedTopLevel({
          userId: author.id,
          content: `Top ${n}`,
          createdAt: new Date(Date.UTC(2026, 2, 1, 0, 0, n)),
        });
        byIndex.set(n, row.id);
      }
      const expected = Array.from({ length: total }, (_, i) => byIndex.get(total - i) as string);

      const seen: string[] = [];
      const pageSizes: number[] = [];
      const cursors: Array<string | null> = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 10; guard += 1) {
        const res = await request(app)
          .get(`/post/${POST_ID}/comments`)
          .query({ limit: 3, ...(cursor ? { cursor } : {}) });
        expect(res.status).toBe(200);
        pageSizes.push(res.body.data.length);
        seen.push(...ids(res.body));
        cursors.push(res.body.meta.nextCursor);
        // A non-final page's cursor is the id of its last item.
        if (res.body.meta.nextCursor) {
          expect(res.body.meta.nextCursor).toBe(res.body.data[res.body.data.length - 1].id);
        }
        cursor = res.body.meta.nextCursor ?? undefined;
        if (!cursor) break;
      }

      expect(pageSizes).toEqual([3, 3, 1]);
      expect(cursors[cursors.length - 1]).toBeNull();
      expect(seen).toEqual(expected); // exact order, hence no gaps
      expect(new Set(seen).size).toBe(total); // no duplicates
    });

    it('a page that exactly fills the limit reports no nextCursor (no phantom empty page)', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      for (let n = 1; n <= 4; n += 1) {
        await seedTopLevel({
          userId: author.id,
          content: `Top ${n}`,
          createdAt: new Date(Date.UTC(2026, 2, 1, 0, 0, n)),
        });
      }

      const exact = await request(app).get(`/post/${POST_ID}/comments`).query({ limit: 4 });
      expect(exact.status).toBe(200);
      expect(exact.body.data).toHaveLength(4);
      expect(exact.body.meta.nextCursor).toBeNull();

      const defaultLimit = await request(app).get(`/post/${POST_ID}/comments`);
      expect(defaultLimit.body.data).toHaveLength(4);
      expect(defaultLimit.body.meta.nextCursor).toBeNull();
    });

    it('clamps limit > 50 to 50 and still paginates the remainder cleanly', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const base = Date.UTC(2026, 3, 1, 0, 0, 0);
      await prisma.comment.createMany({
        data: Array.from({ length: 55 }, (_, i) => ({
          userId: author.id,
          wordpressPostId: POST_ID,
          content: `Bulk ${i}`,
          createdAt: new Date(base + i * 1000),
        })),
      });

      const huge = await request(app).get(`/post/${POST_ID}/comments`).query({ limit: 500 });
      expect(huge.status).toBe(200);
      expect(huge.body.data).toHaveLength(50);
      expect(huge.body.meta.nextCursor).toBe(huge.body.data[49].id);
      expect(huge.body.data[0].content).toBe('Bulk 54'); // newest first

      const justOver = await request(app).get(`/post/${POST_ID}/comments`).query({ limit: 51 });
      expect(justOver.status).toBe(200);
      expect(justOver.body.data).toHaveLength(50);

      const exactly50 = await request(app).get(`/post/${POST_ID}/comments`).query({ limit: 50 });
      expect(exactly50.body.data).toHaveLength(50);
      expect(ids(exactly50.body)).toEqual(ids(huge.body));

      const rest = await request(app)
        .get(`/post/${POST_ID}/comments`)
        .query({ limit: 500, cursor: huge.body.meta.nextCursor });
      expect(rest.status).toBe(200);
      expect(rest.body.data).toHaveLength(5);
      expect(rest.body.meta.nextCursor).toBeNull();
      expect(new Set([...ids(huge.body), ...ids(rest.body)]).size).toBe(55);
    });

    it('defaults to 10 items per page when no limit is sent', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const base = Date.UTC(2026, 3, 1, 0, 0, 0);
      await prisma.comment.createMany({
        data: Array.from({ length: 12 }, (_, i) => ({
          userId: author.id,
          wordpressPostId: POST_ID,
          content: `Default ${i}`,
          createdAt: new Date(base + i * 1000),
        })),
      });

      const res = await request(app).get(`/post/${POST_ID}/comments`);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(10);
      expect(res.body.meta.nextCursor).not.toBeNull();
    });

    // Ordering uses `id` as a unique tiebreaker alongside `createdAt`, so `cursor: { id }, skip: 1` paging walks
    // tie groups (bulk imports, same-millisecond inserts) without repeating or skipping rows.
    it('cursor pagination stays gap-free and duplicate-free when comments share the same createdAt', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const sameInstant = new Date('2026-03-01T00:00:00.000Z');
      await prisma.comment.createMany({
        data: Array.from({ length: 9 }, (_, i) => ({
          userId: author.id,
          wordpressPostId: POST_ID,
          content: `Tied ${i}`,
          createdAt: sameInstant,
        })),
      });

      const seen: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 20; guard += 1) {
        const res = await request(app)
          .get(`/post/${POST_ID}/comments`)
          .query({ limit: 2, ...(cursor ? { cursor } : {}) });
        expect(res.status).toBe(200);
        seen.push(...ids(res.body));
        cursor = res.body.meta.nextCursor ?? undefined;
        if (!cursor) break;
      }

      expect(seen).toHaveLength(9);
      expect(new Set(seen).size).toBe(9);
    });

    // `limit` is clamped to [1, 50] with a NaN fallback to the default, so 0 / negative / non-numeric values
    // never reach Prisma `take` (no 500 leaking Prisma error text or source paths).
    it('limit <= 0 or non-numeric is clamped cleanly (200, no 500)', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const root = await seedTopLevel({ userId: author.id, content: 'Root', createdAt: new Date('2026-03-01T00:00:00.000Z') });
      for (let i = 1; i <= 3; i += 1) {
        await prisma.comment.create({
          data: {
            userId: author.id,
            wordpressPostId: POST_ID,
            content: `Reply ${i}`,
            parentId: root.id,
            createdAt: new Date(Date.UTC(2026, 2, 1, 0, 0, i)),
          },
        });
      }

      for (const limit of ['0', '-1', 'abc']) {
        for (const url of [`/post/${POST_ID}/comments`, `/comment/${root.id}/replies`]) {
          const res = await request(app).get(url).query({ limit });
          expect(res.status, `${url}?limit=${limit}`).toBe(200);
          expect(res.body.data.length, `${url}?limit=${limit}`).toBeGreaterThanOrEqual(1);
        }
      }
    });

    it('populates liked/isOwn accurately for an authenticated viewer on top-level comments and replies', async () => {
      const viewer = await seedUser({ firebaseUid: TEST_UIDS.user, name: 'Viewer' });
      const other = await seedUser({ firebaseUid: TEST_UIDS.user2, name: 'Other' });
      const t = (n: number) => new Date(Date.UTC(2026, 4, 1, 0, 0, n));

      const mineLikedByMe = await seedTopLevel({ userId: viewer.id, content: 'Mine, liked by me', createdAt: t(4) });
      const mineNotLiked = await seedTopLevel({ userId: viewer.id, content: 'Mine, not liked', createdAt: t(3) });
      const theirsLikedByMe = await seedTopLevel({ userId: other.id, content: 'Theirs, liked by me', createdAt: t(2) });
      const theirsLikedByOther = await seedTopLevel({ userId: other.id, content: 'Theirs, liked by them', createdAt: t(1) });
      const replyMineLiked = await prisma.comment.create({
        data: { userId: viewer.id, wordpressPostId: POST_ID, content: 'My reply', parentId: theirsLikedByMe.id, createdAt: t(5) },
      });
      const replyTheirsNotLiked = await prisma.comment.create({
        data: { userId: other.id, wordpressPostId: POST_ID, content: 'Their reply', parentId: theirsLikedByMe.id, createdAt: t(6) },
      });
      await prisma.commentLike.createMany({
        data: [
          { commentId: mineLikedByMe.id, userId: viewer.id },
          { commentId: theirsLikedByMe.id, userId: viewer.id },
          { commentId: replyMineLiked.id, userId: viewer.id },
          // Likes by someone else must never flip the viewer's flag.
          { commentId: theirsLikedByOther.id, userId: other.id },
          { commentId: mineNotLiked.id, userId: other.id },
        ],
      });
      const viewerAuth = bearerFor(viewer.firebaseUid, viewer.email);

      const top = await request(app).get(`/post/${POST_ID}/comments`).set('Authorization', viewerAuth);
      expect(top.status).toBe(200);
      const flags = Object.fromEntries(
        top.body.data.map((c: { id: string; liked: boolean; isOwn: boolean; likeCount: number }) => [
          c.id,
          { liked: c.liked, isOwn: c.isOwn, likeCount: c.likeCount },
        ])
      );
      expect(flags).toEqual({
        [mineLikedByMe.id]: { liked: true, isOwn: true, likeCount: 1 },
        [mineNotLiked.id]: { liked: false, isOwn: true, likeCount: 1 }, // liked by Other, not by the viewer
        [theirsLikedByMe.id]: { liked: true, isOwn: false, likeCount: 1 },
        [theirsLikedByOther.id]: { liked: false, isOwn: false, likeCount: 1 },
      });

      const replies = await request(app)
        .get(`/comment/${theirsLikedByMe.id}/replies`)
        .set('Authorization', viewerAuth);
      expect(replies.status).toBe(200);
      expect(replies.body.data.map((c: { id: string }) => c.id)).toEqual([replyMineLiked.id, replyTheirsNotLiked.id]);
      expect(replies.body.data[0]).toMatchObject({ liked: true, isOwn: true, likeCount: 1 });
      expect(replies.body.data[1]).toMatchObject({ liked: false, isOwn: false, likeCount: 0 });
    });

    it('omits liked/isOwn for an anonymous caller (never a misleading true), while public data is still returned', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const other = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const root = await seedTopLevel({ userId: author.id, content: 'Root', createdAt: new Date('2026-05-01T00:00:01.000Z') });
      await prisma.comment.create({
        data: { userId: other.id, wordpressPostId: POST_ID, content: 'Reply', parentId: root.id },
      });
      await prisma.commentLike.create({ data: { commentId: root.id, userId: author.id } });

      const top = await request(app).get(`/post/${POST_ID}/comments`);
      expect(top.status).toBe(200);
      expect(top.body.data).toHaveLength(1);
      const [comment] = top.body.data;
      expect(comment.likeCount).toBe(1);
      expect(comment.replyCount).toBe(1);
      expect(comment).not.toHaveProperty('liked');
      expect(comment).not.toHaveProperty('isOwn');

      const replies = await request(app).get(`/comment/${root.id}/replies`);
      expect(replies.status).toBe(200);
      expect(replies.body.data).toHaveLength(1);
      expect(replies.body.data[0]).not.toHaveProperty('liked');
      expect(replies.body.data[0]).not.toHaveProperty('isOwn');
    });

    it('a viewer with no relation to the comments sees liked=false / isOwn=false (not omitted)', async () => {
      const author = await seedUser({ firebaseUid: TEST_UIDS.user });
      const stranger = await seedUser({ firebaseUid: TEST_UIDS.user2 });
      const root = await seedTopLevel({ userId: author.id, content: 'Root', createdAt: new Date('2026-05-01T00:00:01.000Z') });
      await prisma.commentLike.create({ data: { commentId: root.id, userId: author.id } });

      const res = await request(app)
        .get(`/post/${POST_ID}/comments`)
        .set('Authorization', bearerFor(stranger.firebaseUid, stranger.email));

      expect(res.status).toBe(200);
      expect(res.body.data[0]).toMatchObject({ id: root.id, liked: false, isOwn: false, likeCount: 1 });
    });

    it('rejects an invalid Bearer token on the public listing instead of silently treating it as anonymous', async () => {
      const res = await request(app).get(`/post/${POST_ID}/comments`).set('Authorization', 'Bearer invalid');
      expect(res.status).toBe(401);
    });

    describe('author display name', () => {
      async function listAuthorNameFor(user: { id: string }): Promise<{ top: string; reply: string }> {
        const root = await seedTopLevel({ userId: user.id, content: 'Named', createdAt: new Date('2026-06-01T00:00:01.000Z') });
        await prisma.comment.create({
          data: { userId: user.id, wordpressPostId: POST_ID, content: 'Named reply', parentId: root.id },
        });
        const top = await request(app).get(`/post/${POST_ID}/comments`);
        const replies = await request(app).get(`/comment/${root.id}/replies`);
        expect(top.status).toBe(200);
        expect(replies.status).toBe(200);
        expect(top.body.data[0].author.id).toBe(user.id);
        return { top: top.body.data[0].author.name, reply: replies.body.data[0].author.name };
      }

      it('uses nickname over name when nickname is set', async () => {
        const user = await seedUser({ firebaseUid: TEST_UIDS.user, name: 'Maria da Silva' });
        await prisma.user.update({ where: { id: user.id }, data: { nickname: 'Mari Penha' } });

        expect(await listAuthorNameFor(user)).toEqual({ top: 'Mari Penha', reply: 'Mari Penha' });
      });

      it('falls back to name when nickname is null', async () => {
        const user = await seedUser({ firebaseUid: TEST_UIDS.user, name: 'Maria da Silva' });
        // seedUser leaves nickname null.
        expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).nickname).toBeNull();

        expect(await listAuthorNameFor(user)).toEqual({ top: 'Maria da Silva', reply: 'Maria da Silva' });
      });

      // Legacy rows / direct DB writes may hold an empty-string nickname (the PATCH endpoint normalizes '' to null);
      // the display name must still fall back to `name`.
      it('falls back to name when nickname is an empty string', async () => {
        const user = await seedUser({ firebaseUid: TEST_UIDS.user, name: 'Maria da Silva' });
        await prisma.user.update({ where: { id: user.id }, data: { nickname: '' } });

        expect(await listAuthorNameFor(user)).toEqual({ top: 'Maria da Silva', reply: 'Maria da Silva' });
      });

      it('the author is rendered with the nickname on a freshly created comment too', async () => {
        const user = await seedUser({ firebaseUid: TEST_UIDS.user, name: 'Maria da Silva' });
        await prisma.user.update({ where: { id: user.id }, data: { nickname: 'Mari Penha' } });

        const res = await request(app)
          .post(`/post/${POST_ID}/comments`)
          .set('Authorization', bearerFor(user.firebaseUid, user.email))
          .send({ content: 'Hello' });

        expect(res.status).toBe(201);
        expect(res.body.data.comment.author.name).toBe('Mari Penha');
      });
    });
  });
});
