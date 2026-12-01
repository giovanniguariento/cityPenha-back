import { prisma } from '../../src/lib/prisma';

/** Clears app-owned tables used by Etapa A tests (order respects FKs). */
export async function resetAppTables(): Promise<void> {
  await prisma.$transaction([
    prisma.qrCodeScan.deleteMany(),
    prisma.qrCode.deleteMany(),
    prisma.experienceCommentLike.deleteMany(),
    prisma.experienceComment.deleteMany(),
    prisma.experienceLike.deleteMany(),
    prisma.experienceShare.deleteMany(),
    prisma.experience.deleteMany(),
    prisma.commentLike.deleteMany(),
    prisma.comment.deleteMany(),
    prisma.rewardLedger.deleteMany(),
    prisma.userBadge.deleteMany(),
    prisma.userMission.deleteMany(),
    prisma.likedPost.deleteMany(),
    prisma.readPost.deleteMany(),
    prisma.postView.deleteMany(),
    prisma.favorite.deleteMany(),
    prisma.postFolder.deleteMany(),
    prisma.user.deleteMany(),
    // Catalog rows are re-seeded per suite when needed (keeps mission/badge/level isolation).
    prisma.mission.deleteMany(),
    prisma.badge.deleteMany(),
    prisma.level.deleteMany(),
  ]);
}

export async function disconnectPrisma(): Promise<void> {
  await prisma.$disconnect();
}
