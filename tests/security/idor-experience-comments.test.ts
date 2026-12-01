import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { bearerFor, seedPublishedExperience, seedUser, TEST_UIDS } from '../helpers/seed';

/**
 * H6 — Experience-comment ownership / IDOR and integrity (`/experience-comments/:id`,
 * `POST /experiences/:id/comments`). Mirrors `idor-comments.test.ts` for posts, plus the
 * `experience.commentCount` bookkeeping that only exists for experiences.
 */

const MISSING_ID = '00000000-0000-4000-8000-000000000099';

async function commentCountOf(experienceId: string): Promise<number> {
  return (await prisma.experience.findUniqueOrThrow({ where: { id: experienceId } })).commentCount;
}

/**
 * Seeds a comment row and keeps `experience.commentCount` consistent with it
 * (the API maintains the counter; direct inserts must do the same to start from a valid state).
 */
async function seedExperienceComment(opts: {
  experienceId: string;
  userId: string;
  content: string;
  parentId?: string | null;
}) {
  const [comment] = await prisma.$transaction([
    prisma.experienceComment.create({
      data: {
        experienceId: opts.experienceId,
        userId: opts.userId,
        content: opts.content,
        parentId: opts.parentId ?? null,
      },
    }),
    prisma.experience.update({
      where: { id: opts.experienceId },
      data: { commentCount: { increment: 1 } },
    }),
  ]);
  return comment;
}

describe('experience comment ownership / IDOR (H6)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('returns 401 for unauthenticated DELETE and leaves the row and commentCount intact', async () => {
    const owner = await seedUser({ firebaseUid: TEST_UIDS.user });
    const experience = await seedPublishedExperience(owner.id);
    const comment = await seedExperienceComment({
      experienceId: experience.id,
      userId: owner.id,
      content: 'Needs auth',
    });
    expect(await commentCountOf(experience.id)).toBe(1);

    const res = await request(app).delete(`/experience-comments/${comment.id}`);

    expect(res.status).toBe(401);
    const stillThere = await prisma.experienceComment.findUnique({ where: { id: comment.id } });
    expect(stillThere).not.toBeNull();
    expect(stillThere?.userId).toBe(owner.id);
    expect(stillThere?.content).toBe('Needs auth');
    expect(await commentCountOf(experience.id)).toBe(1);
  });

  it('returns 403 for a non-owner DELETE; row, replies and commentCount stay unchanged', async () => {
    const owner = await seedUser({ firebaseUid: TEST_UIDS.user });
    const intruder = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(owner.id);
    const root = await seedExperienceComment({
      experienceId: experience.id,
      userId: owner.id,
      content: 'Owned by user-1',
    });
    const reply = await seedExperienceComment({
      experienceId: experience.id,
      userId: owner.id,
      content: 'Owner reply',
      parentId: root.id,
    });
    const countBefore = await commentCountOf(experience.id);
    expect(countBefore).toBe(2);

    const res = await request(app)
      .delete(`/experience-comments/${root.id}`)
      .set('Authorization', bearerFor(intruder.firebaseUid, intruder.email));

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN');
    expect(res.body.message).toMatch(/own comments/i);

    const stillRoot = await prisma.experienceComment.findUnique({ where: { id: root.id } });
    expect(stillRoot).not.toBeNull();
    expect(stillRoot?.userId).toBe(owner.id);
    expect(await prisma.experienceComment.findUnique({ where: { id: reply.id } })).not.toBeNull();
    expect(await prisma.experienceComment.count()).toBe(2);
    expect(await commentCountOf(experience.id)).toBe(countBefore);
  });

  it('returns 404 when deleting a nonexistent comment and does not touch any commentCount', async () => {
    const user = await seedUser();
    const experience = await seedPublishedExperience(user.id);
    await seedExperienceComment({
      experienceId: experience.id,
      userId: user.id,
      content: 'Unrelated',
    });

    const res = await request(app)
      .delete(`/experience-comments/${MISSING_ID}`)
      .set('Authorization', bearerFor(user.firebaseUid, user.email));

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('NOT_FOUND');
    expect(await prisma.experienceComment.count()).toBe(1);
    expect(await commentCountOf(experience.id)).toBe(1);
  });

  it('owner deleting a root comment removes it with its replies and decrements commentCount by 1 + replies', async () => {
    const owner = await seedUser({ firebaseUid: TEST_UIDS.user });
    const other = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experience = await seedPublishedExperience(owner.id);
    const otherExperience = await seedPublishedExperience(owner.id, { slug: 'outro-evento' });

    const root = await seedExperienceComment({
      experienceId: experience.id,
      userId: owner.id,
      content: 'Root to delete',
    });
    const replyA = await seedExperienceComment({
      experienceId: experience.id,
      userId: other.id,
      content: 'Reply A',
      parentId: root.id,
    });
    const replyB = await seedExperienceComment({
      experienceId: experience.id,
      userId: owner.id,
      content: 'Reply B',
      parentId: root.id,
    });
    const survivor = await seedExperienceComment({
      experienceId: experience.id,
      userId: other.id,
      content: 'Unrelated root, same experience',
    });
    const foreign = await seedExperienceComment({
      experienceId: otherExperience.id,
      userId: other.id,
      content: 'Comment on another experience',
    });

    const replies = [replyA, replyB];
    expect(await commentCountOf(experience.id)).toBe(4);
    expect(await commentCountOf(otherExperience.id)).toBe(1);

    const res = await request(app)
      .delete(`/experience-comments/${root.id}`)
      .set('Authorization', bearerFor(owner.firebaseUid, owner.email));

    expect(res.status).toBe(200);
    // Seeded directly (no COMMENT_XP ledger) → nothing to revoke, but the snapshot is returned.
    expect(res.body.data).toEqual(
      expect.objectContaining({ deleted: true, id: root.id, rewards: [] })
    );
    expect(res.body.data.user).toEqual(expect.objectContaining({ id: owner.id }));

    const gone = await prisma.experienceComment.findMany({
      where: { id: { in: [root.id, ...replies.map((r) => r.id)] } },
    });
    expect(gone).toHaveLength(0);

    // 4 - (1 + 2) = 1; the counter must match the rows that really remain.
    expect(await commentCountOf(experience.id)).toBe(4 - (1 + replies.length));
    expect(await prisma.experienceComment.count({ where: { experienceId: experience.id } })).toBe(1);
    expect(await prisma.experienceComment.findUnique({ where: { id: survivor.id } })).not.toBeNull();

    // Other experience is untouched.
    expect(await commentCountOf(otherExperience.id)).toBe(1);
    expect(await prisma.experienceComment.findUnique({ where: { id: foreign.id } })).not.toBeNull();
  });

  it('rejects a reply whose parentId belongs to a different experience (404) and leaves commentCount unchanged', async () => {
    const creator = await seedUser({ firebaseUid: TEST_UIDS.user });
    const attacker = await seedUser({ firebaseUid: TEST_UIDS.user2 });
    const experienceA = await seedPublishedExperience(creator.id, { slug: 'evento-a' });
    const experienceB = await seedPublishedExperience(creator.id, { slug: 'evento-b' });
    const rootOnB = await seedExperienceComment({
      experienceId: experienceB.id,
      userId: creator.id,
      content: 'Root on experience B',
    });
    const rowsBefore = await prisma.experienceComment.count();
    const countABefore = await commentCountOf(experienceA.id);
    const countBBefore = await commentCountOf(experienceB.id);
    expect(rowsBefore).toBe(1);
    expect(countABefore).toBe(0);
    expect(countBBefore).toBe(1);

    const res = await request(app)
      .post(`/experiences/${experienceA.id}/comments`)
      .set('Authorization', bearerFor(attacker.firebaseUid, attacker.email))
      .send({ content: 'Cross-experience injection', parentId: rootOnB.id });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('NOT_FOUND');

    expect(await prisma.experienceComment.count()).toBe(rowsBefore);
    expect(await prisma.experienceComment.count({ where: { parentId: rootOnB.id } })).toBe(0);
    expect(await prisma.experienceComment.count({ where: { userId: attacker.id } })).toBe(0);
    expect(await commentCountOf(experienceA.id)).toBe(countABefore);
    expect(await commentCountOf(experienceB.id)).toBe(countBBefore);
    // The rejected attempt must not pay XP.
    expect(await prisma.rewardLedger.count({ where: { userId: attacker.id } })).toBe(0);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: attacker.id } })).xp).toBe(0);
  });
});
