import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../../lib/prisma';
import { disconnectPrisma, resetAppTables } from '../../../../tests/helpers/db';
import { seedUser } from '../../../../tests/helpers/seed';
import { applyReward, getNetLedgerForSource } from './rewardLedger';

/**
 * DB-backed supplement to the mocked rewardLedger.test.ts (L6).
 * Uses real Prisma — verifies persistence, net sums, and concurrent same-source grants.
 */
describe('rewardLedger (DB-backed)', () => {
  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('persists ledger row and increments user XP/coins', async () => {
    const user = await seedUser({ withSystemFolders: false });

    const result = await applyReward({
      userId: user.id,
      source: 'READ_XP:42',
      reason: 'granted',
      coinsDelta: 3,
      xpDelta: 10,
      meta: { wordpressPostId: 42 },
      tx: prisma,
    });

    expect(result).toEqual({
      source: 'READ_XP:42',
      reason: 'granted',
      coinsDelta: 3,
      xpDelta: 10,
    });

    const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(refreshed.xp).toBe(10);
    expect(refreshed.coins).toBe(3);

    const rows = await prisma.rewardLedger.findMany({
      where: { userId: user.id, source: 'READ_XP:42' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        reason: 'granted',
        xpDelta: 10,
        coinsDelta: 3,
      })
    );
  });

  it('getNetLedgerForSource sums granted and revoked rows from the DB', async () => {
    const user = await seedUser({ withSystemFolders: false });

    await applyReward({
      userId: user.id,
      source: 'EXPERIENCE_LIKE_XP:exp-1',
      reason: 'granted',
      coinsDelta: 0,
      xpDelta: 5,
      tx: prisma,
    });
    await applyReward({
      userId: user.id,
      source: 'EXPERIENCE_LIKE_XP:exp-1',
      reason: 'revoked',
      coinsDelta: 0,
      xpDelta: -5,
      tx: prisma,
    });

    const net = await getNetLedgerForSource(prisma, user.id, 'EXPERIENCE_LIKE_XP:exp-1');
    expect(net).toEqual({ coins: 0, xp: 0, count: 2 });
  });

  it('does not enforce unique (userId, source) — double applyReward creates two ledger rows', async () => {
    const user = await seedUser({ withSystemFolders: false });
    const source = 'COMMENT_XP:dup-1';

    const first = await applyReward({
      userId: user.id,
      source,
      reason: 'granted',
      coinsDelta: 0,
      xpDelta: 1,
      tx: prisma,
    });
    const second = await applyReward({
      userId: user.id,
      source,
      reason: 'granted',
      coinsDelta: 0,
      xpDelta: 1,
      tx: prisma,
    });

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    const ledgerCount = await prisma.rewardLedger.count({
      where: { userId: user.id, source },
    });
    // No @@unique([userId, source]) on RewardLedger — applyReward is not idempotent.
    expect(ledgerCount).toBe(2);

    const refreshed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(refreshed.xp).toBe(2);

    const net = await getNetLedgerForSource(prisma, user.id, source);
    expect(net).toEqual({ coins: 0, xp: 2, count: 2 });
  });

  it('concurrent same-source applyReward never hits a ledger unique constraint', async () => {
    const user = await seedUser({ withSystemFolders: false });
    const source = 'COMMENT_XP:concurrent-1';

    const outcomes = await Promise.allSettled([
      prisma.$transaction((tx) =>
        applyReward({
          userId: user.id,
          source,
          reason: 'granted',
          coinsDelta: 0,
          xpDelta: 1,
          tx,
        })
      ),
      prisma.$transaction((tx) =>
        applyReward({
          userId: user.id,
          source,
          reason: 'granted',
          coinsDelta: 0,
          xpDelta: 1,
          tx,
        })
      ),
    ]);

    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        const message =
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        // MariaDB may abort one txn on concurrent user.xp updates; that is not ledger uniqueness.
        expect(message).not.toMatch(/Unique constraint|P2002/i);
        expect(message).toMatch(/changed since last read|Deadlock|try restarting transaction/i);
      }
    }

    const ledgerCount = await prisma.rewardLedger.count({
      where: { userId: user.id, source },
    });
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled').length;
    expect(ledgerCount).toBe(fulfilled);
    expect(ledgerCount).toBeGreaterThanOrEqual(1);

    const net = await getNetLedgerForSource(prisma, user.id, source);
    expect(net.count).toBe(ledgerCount);
    expect(net.xp).toBe(ledgerCount);
  });
});
