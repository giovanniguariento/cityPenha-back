import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/lib/prisma';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import { seedMission, seedUser, TEST_UIDS } from '../helpers/seed';

/**
 * Executes the data statements (UPDATE) of a migration against the already-migrated test DB,
 * proving the SQL itself does what the slice requires. DDL is skipped (already applied).
 */
async function runMigrationDataStatements(migrationDir: string): Promise<number> {
  const sql = readFileSync(
    resolve(process.cwd(), 'prisma/migrations', migrationDir, 'migration.sql'),
    'utf8'
  );
  const statements = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && /^UPDATE\b/i.test(s));
  for (const statement of statements) {
    await prisma.$executeRawUnsafe(statement);
  }
  return statements.length;
}

describe('UX-2 data migrations against MariaDB', () => {
  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  describe('20261201120000_mission_reversibility_defaults (P0-02)', () => {
    it('makes read_7_days and save_10_posts permanent, leaves like_10_posts and other missions untouched', async () => {
      await seedMission({ key: 'read_7_days', metricKey: 'consecutive_reading_days', target: 7, isReversible: true });
      await seedMission({ key: 'save_10_posts', metricKey: 'total_saves', target: 10, isReversible: true });
      await seedMission({ key: 'like_10_posts', metricKey: 'total_likes', target: 10, isReversible: true });
      await seedMission({ key: 'custom_reversible', metricKey: 'total_likes', target: 3, isReversible: true });
      await seedMission({ key: 'read_10_posts', metricKey: 'total_reads', target: 10, isReversible: false });

      expect(await runMigrationDataStatements('20261201120000_mission_reversibility_defaults')).toBe(1);

      const rows = await prisma.mission.findMany({ select: { key: true, isReversible: true } });
      expect(Object.fromEntries(rows.map((r) => [r.key, r.isReversible]))).toEqual({
        read_7_days: false,
        save_10_posts: false,
        like_10_posts: true,
        custom_reversible: true,
        read_10_posts: false,
      });
    });

    it('is idempotent and a no-op when the default missions do not exist', async () => {
      await runMigrationDataStatements('20261201120000_mission_reversibility_defaults');
      await runMigrationDataStatements('20261201120000_mission_reversibility_defaults');
      expect(await prisma.mission.count()).toBe(0);
    });
  });

  describe('20261201120100_add_user_highest_level_number (P0-03 backfill)', () => {
    it('backfills from paid LEVEL_UP rows and current eligibility (sequential gate), keeping the max', async () => {
      await prisma.level.createMany({
        data: [
          { levelNumber: 1, minXp: 0, minCompletedMissions: 0 },
          { levelNumber: 2, minXp: 50, minCompletedMissions: 0 },
          { levelNumber: 3, minXp: 100, minCompletedMissions: 1 },
          { levelNumber: 4, minXp: 150, minCompletedMissions: 0 },
        ],
      });
      const mission = await seedMission({ key: 'm', metricKey: 'total_reads', target: 1 });

      // Paid LEVEL_UP:3 in the past but lost XP since → 3 from the ledger.
      const paidThenDropped = await seedUser({ firebaseUid: 'uid-paid', withSystemFolders: false });
      await prisma.rewardLedger.createMany({
        data: [
          { userId: paidThenDropped.id, source: 'LEVEL_UP:2', reason: 'granted', coinsDelta: 1, xpDelta: 0 },
          { userId: paidThenDropped.id, source: 'LEVEL_UP:3', reason: 'granted', coinsDelta: 1, xpDelta: 0 },
          { userId: paidThenDropped.id, source: 'LEVEL_UPX:9', reason: 'granted', coinsDelta: 1, xpDelta: 0 },
          { userId: paidThenDropped.id, source: 'MISSION:LEVEL_UP:9', reason: 'granted', coinsDelta: 1, xpDelta: 0 },
        ],
      });

      // XP 200 but no completed mission: gate at Level 3 stops the walk at 2 (4 is not reachable).
      const gated = await seedUser({ firebaseUid: 'uid-gated', withSystemFolders: false });
      await prisma.user.update({ where: { id: gated.id }, data: { xp: 200 } });

      // XP 200 + 1 completed mission: eligible for 4 (levels without rewards never hit the ledger).
      const eligible = await seedUser({ firebaseUid: 'uid-eligible', withSystemFolders: false });
      await prisma.user.update({ where: { id: eligible.id }, data: { xp: 200 } });
      await prisma.userMission.create({
        data: { userId: eligible.id, missionId: mission.id, progress: 1, completed: true, completedAt: new Date() },
      });

      // Already above anything computable (manual/admin) → kept.
      const alreadyHigh = await seedUser({ firebaseUid: TEST_UIDS.user2, withSystemFolders: false });
      await prisma.user.update({ where: { id: alreadyHigh.id }, data: { highestLevelNumber: 9 } });

      const fresh = await seedUser({ firebaseUid: TEST_UIDS.user, withSystemFolders: false });

      expect(await runMigrationDataStatements('20261201120100_add_user_highest_level_number')).toBe(2);

      const levelOf = async (id: string) =>
        (await prisma.user.findUniqueOrThrow({ where: { id } })).highestLevelNumber;
      expect(await levelOf(paidThenDropped.id)).toBe(3);
      expect(await levelOf(gated.id)).toBe(2);
      expect(await levelOf(eligible.id)).toBe(4);
      expect(await levelOf(alreadyHigh.id)).toBe(9);
      expect(await levelOf(fresh.id)).toBe(1);
    });

    it('leaves highest_level_number at 0 when the levels catalog is empty and no LEVEL_UP was paid', async () => {
      const user = await seedUser({ withSystemFolders: false });
      await runMigrationDataStatements('20261201120100_add_user_highest_level_number');
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).highestLevelNumber).toBe(0);
    });
  });
});
