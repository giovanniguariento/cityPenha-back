import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedUser, TEST_UIDS } from '../helpers/seed';
import { mockWordpressPostExists, restoreWordpressMocks, stubPost } from '../helpers/wordpressMock';

const POST_ID = 101;

describe('comment ownership / IDOR (H3)', () => {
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

  it('returns 403 when deleting another user’s comment and leaves the row intact', async () => {
    const owner = await seedUser({ firebaseUid: TEST_UIDS.user });
    const intruder = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const comment = await prisma.comment.create({
      data: {
        userId: owner.id,
        wordpressPostId: POST_ID,
        content: 'Owned by user-1',
      },
    });

    const res = await request(app)
      .delete(`/comment/${comment.id}`)
      .set('Authorization', bearerFor(intruder.firebaseUid, intruder.email));

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN');
    expect(res.body.message).toMatch(/own comments/i);

    const stillThere = await prisma.comment.findUnique({ where: { id: comment.id } });
    expect(stillThere).not.toBeNull();
    expect(stillThere?.userId).toBe(owner.id);
  });

  it('returns 401 for create/like/delete without auth', async () => {
    const owner = await seedUser({ firebaseUid: TEST_UIDS.user });
    const comment = await prisma.comment.create({
      data: {
        userId: owner.id,
        wordpressPostId: POST_ID,
        content: 'Needs auth',
      },
    });

    const create = await request(app)
      .post(`/post/${POST_ID}/comments`)
      .send({ content: 'anon' });
    expect(create.status).toBe(401);

    const like = await request(app).post(`/comment/${comment.id}/like`).send({});
    expect(like.status).toBe(401);

    const del = await request(app).delete(`/comment/${comment.id}`);
    expect(del.status).toBe(401);

    const stillThere = await prisma.comment.findUnique({ where: { id: comment.id } });
    expect(stillThere).not.toBeNull();
  });

  it('returns 404 when liking or deleting a non-existent comment', async () => {
    const user = await seedUser();
    const auth = bearerFor(user.firebaseUid, user.email);
    const missingId = '00000000-0000-4000-8000-000000000099';

    const like = await request(app)
      .post(`/comment/${missingId}/like`)
      .set('Authorization', auth)
      .send({});
    expect(like.status).toBe(404);
    expect(like.body.error).toBe('NOT_FOUND');

    const del = await request(app).delete(`/comment/${missingId}`).set('Authorization', auth);
    expect(del.status).toBe(404);
    expect(del.body.error).toBe('NOT_FOUND');
  });
});
