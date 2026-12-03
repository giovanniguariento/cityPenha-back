/**
 * Reset app tables, seed E2E users, and sync Firebase Auth Emulator accounts.
 * Requires: MariaDB migrated, FIREBASE_AUTH_EMULATOR_HOST set.
 *
 * Usage: npx tsx scripts/e2e-prepare.ts
 */
import { config } from 'dotenv';
import { resolve } from 'node:path';
import admin from 'firebase-admin';
import { prisma } from '../src/lib/prisma';
import { postFolderService } from '../src/services/postFolder.service';

config({ path: resolve(process.cwd(), '.env'), quiet: true });

export const E2E_USERS = {
  user: {
    uid: 'e2e-user-1',
    email: 'user@e2e.local',
    password: 'password123',
    name: 'E2E User',
  },
  admin: {
    uid: 'e2e-admin-1',
    email: 'admin@e2e.local',
    password: 'password123',
    name: 'E2E Admin',
  },
} as const;

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID?.trim() || 'citypenha';

async function resetAppTables(): Promise<void> {
  await prisma.$transaction([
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
  ]);
}

async function ensureWpOptionsTable(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS wp_options (
      option_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      option_name VARCHAR(191) NOT NULL DEFAULT '',
      option_value LONGTEXT NOT NULL,
      autoload VARCHAR(20) NOT NULL DEFAULT 'yes',
      PRIMARY KEY (option_id),
      UNIQUE KEY option_name (option_name),
      KEY autoload (autoload)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

async function clearAuthEmulator(): Promise<void> {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  if (!host) {
    throw new Error('FIREBASE_AUTH_EMULATOR_HOST is required for e2e-prepare');
  }
  const url = `http://${host}/emulator/v1/projects/${PROJECT_ID}/accounts`;
  const res = await fetch(url, { method: 'DELETE' });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to clear Auth Emulator accounts: ${res.status} ${text}`);
  }
}

function initAdmin(): void {
  if (admin.apps.length) return;
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error('FIREBASE_AUTH_EMULATOR_HOST is required for e2e-prepare');
  }
  admin.initializeApp({ projectId: PROJECT_ID });
}

async function seedAuthUsers(): Promise<void> {
  initAdmin();
  await clearAuthEmulator();
  for (const person of Object.values(E2E_USERS)) {
    await admin.auth().createUser({
      uid: person.uid,
      email: person.email,
      password: person.password,
      displayName: person.name,
      emailVerified: true,
    });
  }
}

async function seedDbUsers(): Promise<void> {
  for (const person of Object.values(E2E_USERS)) {
    const user = await prisma.user.create({
      data: {
        firebaseUid: person.uid,
        email: person.email,
        name: person.name,
        xp: 0,
        coins: 0,
        canCreatePosts: false,
        canCreateExperiences: false,
        canCreateQrCodes: false,
      },
    });
    await postFolderService.ensureSystemFoldersForUser(user.id);
  }
}

/**
 * Missão target=1 em total_reads (ativa só com E2E_SEED_READ_ONE_MISSION=1).
 * Quando ativa, a 1ª leitura completa a missão (toast de missão após o toast de XP).
 */
async function seedE2eMissions(): Promise<void> {
  const active = process.env.E2E_SEED_READ_ONE_MISSION === '1';
  await prisma.mission.upsert({
    where: { key: 'e2e_read_1_post' },
    create: {
      key: 'e2e_read_1_post',
      title: 'E2E Ler 1 post',
      description: 'Missão de teste E2E: leia 1 publicação.',
      metricKey: 'total_reads',
      target: 1,
      coinReward: 5,
      xpReward: 20,
      isActive: active,
      isReversible: false,
    },
    update: {
      title: 'E2E Ler 1 post',
      description: 'Missão de teste E2E: leia 1 publicação.',
      metricKey: 'total_reads',
      target: 1,
      coinReward: 5,
      xpReward: 20,
      isActive: active,
      isReversible: false,
    },
  });
}

async function main(): Promise<void> {
  await ensureWpOptionsTable();
  await resetAppTables();
  await seedE2eMissions();
  await seedDbUsers();
  await seedAuthUsers();
  console.log(
    JSON.stringify({
      ok: true,
      users: Object.fromEntries(
        Object.entries(E2E_USERS).map(([k, v]) => [k, { uid: v.uid, email: v.email }])
      ),
      mission: 'e2e_read_1_post',
    })
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    for (const app of admin.apps) {
      await app?.delete();
    }
  });
