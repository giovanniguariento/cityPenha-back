import { describe, expect, it, vi } from 'vitest';
import type { Level } from '../../../generated/prisma/client';
import type { Tx } from '../types';
import { evaluateLevel } from './levelEngine';

function makeLevel(overrides: Partial<Level> & Pick<Level, 'levelNumber' | 'minXp'>): Level {
  return {
    id: `level-${overrides.levelNumber}`,
    minCompletedMissions: 0,
    title: null,
    iconUrl: null,
    rewardCoins: 0,
    rewardXp: 0,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as Level;
}

/**
 * Stateful Tx stub covering user XP/coins, completed missions, and LEVEL_UP ledger idempotency.
 */
function createLevelTx(opts: {
  userId: string;
  xp: number;
  coins?: number;
  completedMissions?: number;
  highestLevelNumber?: number;
  existingLedgerSources?: string[];
}) {
  const state = {
    xp: opts.xp,
    coins: opts.coins ?? 0,
    completedMissions: opts.completedMissions ?? 0,
    highestLevelNumber: opts.highestLevelNumber ?? 0,
  };
  const ledger: Array<{
    userId: string;
    source: string;
    reason: string;
    coinsDelta: number;
    xpDelta: number;
  }> = (opts.existingLedgerSources ?? []).map((source) => ({
    userId: opts.userId,
    source,
    reason: 'granted',
    coinsDelta: 0,
    xpDelta: 0,
  }));

  const tx = {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (where.id !== opts.userId) return null;
        return {
          id: opts.userId,
          xp: state.xp,
          coins: state.coins,
          highestLevelNumber: state.highestLevelNumber,
        };
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: {
            xp?: { increment: number };
            coins?: { increment: number };
            highestLevelNumber?: number;
          };
        }) => {
          if (where.id !== opts.userId) return null;
          if (data.xp?.increment != null) state.xp += data.xp.increment;
          if (data.coins?.increment != null) state.coins += data.coins.increment;
          if (data.highestLevelNumber != null) state.highestLevelNumber = data.highestLevelNumber;
          return { id: opts.userId, xp: state.xp, coins: state.coins };
        }
      ),
    },
    userMission: {
      count: vi.fn(async () => state.completedMissions),
    },
    rewardLedger: {
      findMany: vi.fn(
        async ({ where }: { where: { userId: string; source: { in: string[] } } }) =>
          ledger
            .filter((r) => r.userId === where.userId && where.source.in.includes(r.source))
            .map((r) => ({ source: r.source }))
      ),
      create: vi.fn(
        async ({
          data,
        }: {
          data: {
            userId: string;
            source: string;
            reason: string;
            coinsDelta: number;
            xpDelta: number;
          };
        }) => {
          ledger.push({
            userId: data.userId,
            source: data.source,
            reason: data.reason,
            coinsDelta: data.coinsDelta,
            xpDelta: data.xpDelta,
          });
          return data;
        }
      ),
    },
  } as unknown as Tx;

  return { tx, state, ledger };
}

describe('evaluateLevel — LEVEL_UP idempotency (M1)', () => {
  const levels = [
    makeLevel({ levelNumber: 1, minXp: 0, title: 'Novice', rewardCoins: 0, rewardXp: 0 }),
    makeLevel({
      levelNumber: 2,
      minXp: 50,
      title: 'Explorer',
      rewardCoins: 10,
      rewardXp: 20,
    }),
  ];

  it('grants LEVEL_UP:n once when crossing a level and never again on re-evaluate', async () => {
    const { tx, state, ledger } = createLevelTx({ userId: 'user-1', xp: 50, coins: 0 });

    const first = await evaluateLevel({ tx, userId: 'user-1', levels });
    expect(first.level).toEqual(
      expect.objectContaining({
        levelNumber: 2,
        minXp: 50,
        title: 'Explorer',
      })
    );
    expect(first.rewards).toEqual([
      {
        source: 'LEVEL_UP:2',
        reason: 'granted',
        coinsDelta: 10,
        xpDelta: 20,
      },
    ]);
    expect(state.xp).toBe(70); // 50 + 20 level reward
    expect(state.coins).toBe(10);
    expect(ledger.filter((r) => r.source === 'LEVEL_UP:2')).toHaveLength(1);

    const second = await evaluateLevel({ tx, userId: 'user-1', levels });
    expect(second.level?.levelNumber).toBe(2);
    expect(second.rewards.filter((r) => r.source === 'LEVEL_UP:2')).toHaveLength(0);
    expect(ledger.filter((r) => r.source === 'LEVEL_UP:2')).toHaveLength(1);
    expect(state.xp).toBe(70);
    expect(state.coins).toBe(10);
  });

  it('does not revoke LEVEL_UP ledger nor demote when XP later drops below the level threshold', async () => {
    const { tx, state, ledger } = createLevelTx({ userId: 'user-1', xp: 50, coins: 0 });

    await evaluateLevel({ tx, userId: 'user-1', levels });
    expect(ledger.filter((r) => r.source === 'LEVEL_UP:2' && r.reason === 'granted')).toHaveLength(
      1
    );
    expect(state.highestLevelNumber).toBe(2);

    // Simulate XP drop (e.g. mission revoke elsewhere) without touching LEVEL_UP ledger.
    state.xp = 10;

    const afterDrop = await evaluateLevel({ tx, userId: 'user-1', levels });
    expect(afterDrop.level?.levelNumber).toBe(2);
    expect(afterDrop.progress).toEqual({
      percentage: 100,
      currentLevel: 2,
      nextLevel: null,
      xp: { current: 10, requiredForNext: null, bandMinXp: 50 },
      missions: { current: 0, requiredForNext: null },
    });
    expect(state.highestLevelNumber).toBe(2);
    expect(afterDrop.rewards.filter((r) => r.source.startsWith('LEVEL_UP:'))).toHaveLength(0);

    const levelUpRows = ledger.filter((r) => r.source === 'LEVEL_UP:2');
    expect(levelUpRows).toHaveLength(1);
    expect(levelUpRows[0]!.reason).toBe('granted');
    // No second grant and no revoke entry.
    expect(ledger.some((r) => r.source === 'LEVEL_UP:2' && r.reason === 'revoked')).toBe(false);
    expect(state.xp).toBe(10);
    expect(state.coins).toBe(10);
  });
});

describe('evaluateLevel — mission gate, multi-level jump & progress math (M2)', () => {
  it('blocks level-up via minCompletedMissions even when user.xp exceeds minXp', async () => {
    const gatedLevels = [
      makeLevel({ levelNumber: 1, minXp: 0, minCompletedMissions: 0, title: 'Novice' }),
      makeLevel({
        levelNumber: 2,
        minXp: 50,
        minCompletedMissions: 2,
        title: 'Explorer',
        rewardCoins: 10,
        rewardXp: 20,
      }),
      makeLevel({
        levelNumber: 3,
        minXp: 100,
        minCompletedMissions: 2,
        title: 'Champion',
        rewardCoins: 15,
        rewardXp: 30,
      }),
    ];

    const { tx, state, ledger } = createLevelTx({
      userId: 'user-gated',
      xp: 250,
      coins: 0,
      completedMissions: 1,
    });

    const blocked = await evaluateLevel({ tx, userId: 'user-gated', levels: gatedLevels });
    expect(blocked.level?.levelNumber).toBe(1);
    expect(blocked.rewards).toEqual([]);
    expect(ledger).toHaveLength(0);
    expect(state.xp).toBe(250);
    expect(state.coins).toBe(0);
    // Band XP: floor=0, span=50 → (250-0)/50 clamped to 100%; missions 1/2 = 50% → avg 75
    expect(blocked.progress).toEqual({
      percentage: 75,
      currentLevel: 1,
      nextLevel: 2,
      xp: { current: 250, requiredForNext: 50, bandMinXp: 0 },
      missions: { current: 1, requiredForNext: 2 },
    });

    // Once completedMissions reaches 2, gate opens and user jumps across both L2 and L3.
    state.completedMissions = 2;
    const unlocked = await evaluateLevel({ tx, userId: 'user-gated', levels: gatedLevels });
    expect(unlocked.level?.levelNumber).toBe(3);
    expect(unlocked.rewards.map((r) => r.source)).toEqual(['LEVEL_UP:2', 'LEVEL_UP:3']);
  });

  it('pays both LEVEL_UP:2 and LEVEL_UP:3 once each when jumping multiple levels at once (1 -> 3)', async () => {
    const multiLevels = [
      makeLevel({ levelNumber: 1, minXp: 0, rewardCoins: 0, rewardXp: 0 }),
      makeLevel({
        levelNumber: 2,
        minXp: 50,
        title: 'Explorer',
        rewardCoins: 5,
        rewardXp: 10,
      }),
      makeLevel({
        levelNumber: 3,
        minXp: 100,
        title: 'Guardian',
        rewardCoins: 15,
        rewardXp: 25,
      }),
    ];

    const { tx, state, ledger } = createLevelTx({ userId: 'user-jump', xp: 120, coins: 0 });

    const first = await evaluateLevel({ tx, userId: 'user-jump', levels: multiLevels });
    expect(first.level?.levelNumber).toBe(3);
    expect(first.rewards).toEqual([
      { source: 'LEVEL_UP:2', reason: 'granted', coinsDelta: 5, xpDelta: 10 },
      { source: 'LEVEL_UP:3', reason: 'granted', coinsDelta: 15, xpDelta: 25 },
    ]);
    expect(state.xp).toBe(155); // 120 + 10 + 25
    expect(state.coins).toBe(20); // 5 + 15
    expect(ledger.filter((r) => r.source === 'LEVEL_UP:2')).toHaveLength(1);
    expect(ledger.filter((r) => r.source === 'LEVEL_UP:3')).toHaveLength(1);

    const second = await evaluateLevel({ tx, userId: 'user-jump', levels: multiLevels });
    expect(second.level?.levelNumber).toBe(3);
    expect(second.rewards).toEqual([]);
    expect(state.xp).toBe(155);
    expect(state.coins).toBe(20);
    expect(ledger).toHaveLength(2);
  });

  it('returns null level and null progress when levels catalog is empty', async () => {
    const { tx } = createLevelTx({ userId: 'user-empty', xp: 100 });
    const res = await evaluateLevel({ tx, userId: 'user-empty', levels: [] });
    expect(res).toEqual({ level: null, progress: null, rewards: [] });
  });

  it('computes progress.percentage as band-relative XP average with missions, and 100 at max level', async () => {
    const twoLevels = [
      makeLevel({ levelNumber: 1, minXp: 0, minCompletedMissions: 0 }),
      makeLevel({ levelNumber: 2, minXp: 200, minCompletedMissions: 4 }),
    ];

    // Band floor=0, span=200 → 50/200 = 25% XP, 3/4 = 75% missions -> average = 50%
    const exactAvg = await evaluateLevel({
      tx: createLevelTx({ userId: 'u1', xp: 50, completedMissions: 3 }).tx,
      userId: 'u1',
      levels: twoLevels,
    });
    expect(exactAvg.progress).toEqual({
      percentage: 50,
      currentLevel: 1,
      nextLevel: 2,
      xp: { current: 50, requiredForNext: 200, bandMinXp: 0 },
      missions: { current: 3, requiredForNext: 4 },
    });

    // Rounding to 2 decimal places: 10/30 = 33.333...%, 0/3 = 0% -> 16.67%
    const rounded = await evaluateLevel({
      tx: createLevelTx({ userId: 'u2', xp: 10, completedMissions: 0 }).tx,
      userId: 'u2',
      levels: [
        makeLevel({ levelNumber: 1, minXp: 0, minCompletedMissions: 0 }),
        makeLevel({ levelNumber: 2, minXp: 30, minCompletedMissions: 3 }),
      ],
    });
    expect(rounded.progress?.percentage).toBe(16.67);

    // Clamp lower bound [0, 100]: negative XP (-20) clamped to 0%, 0/4 missions = 0% -> 0%
    const clampedLow = await evaluateLevel({
      tx: createLevelTx({ userId: 'u3', xp: -20, completedMissions: 0 }).tx,
      userId: 'u3',
      levels: twoLevels,
    });
    expect(clampedLow.progress?.percentage).toBe(0);

    // Clamp upper bound per ratio: 1000/200 XP clamped to 100% (blocked by 0/4 missions = 0%) -> 50%
    const clampedRatio = await evaluateLevel({
      tx: createLevelTx({ userId: 'u4', xp: 1000, completedMissions: 0 }).tx,
      userId: 'u4',
      levels: twoLevels,
    });
    expect(clampedRatio.level?.levelNumber).toBe(1);
    expect(clampedRatio.progress?.percentage).toBe(50);

    // At max level -> percentage 100, nextLevel null, requiredForNext null
    const atMax = await evaluateLevel({
      tx: createLevelTx({ userId: 'u5', xp: 250, completedMissions: 5 }).tx,
      userId: 'u5',
      levels: twoLevels,
    });
    expect(atMax.level?.levelNumber).toBe(2);
    expect(atMax.progress).toEqual({
      percentage: 100,
      currentLevel: 2,
      nextLevel: null,
      xp: { current: 250, requiredForNext: null, bandMinXp: 200 },
      missions: { current: 5, requiredForNext: null },
    });
  });

  it('uses band-relative XP so a fresh level-up starts at 0% XP progress (not absolute xp/next.minXp)', async () => {
    const threeLevels = [
      makeLevel({ levelNumber: 1, minXp: 0, minCompletedMissions: 0 }),
      makeLevel({ levelNumber: 2, minXp: 100, minCompletedMissions: 0 }),
      makeLevel({ levelNumber: 3, minXp: 300, minCompletedMissions: 2 }),
    ];

    // Exactly at Level 2 floor with 0/2 missions: absolute would be 100/300 ≈ 33.33%; band is 0%.
    const atFloor = await evaluateLevel({
      tx: createLevelTx({
        userId: 'u-band',
        xp: 100,
        completedMissions: 0,
        highestLevelNumber: 2,
        existingLedgerSources: ['LEVEL_UP:2'],
      }).tx,
      userId: 'u-band',
      levels: threeLevels,
      readOnly: true,
    });
    expect(atFloor.level?.levelNumber).toBe(2);
    expect(atFloor.progress).toEqual({
      percentage: 0,
      currentLevel: 2,
      nextLevel: 3,
      xp: { current: 100, requiredForNext: 300, bandMinXp: 100 },
      missions: { current: 0, requiredForNext: 2 },
    });

    // Mid-band: xp=200 → (200-100)/(300-100) = 50%; missions 1/2 = 50% → 50
    const midBand = await evaluateLevel({
      tx: createLevelTx({
        userId: 'u-mid',
        xp: 200,
        completedMissions: 1,
        highestLevelNumber: 2,
        existingLedgerSources: ['LEVEL_UP:2'],
      }).tx,
      userId: 'u-mid',
      levels: threeLevels,
      readOnly: true,
    });
    expect(midBand.progress).toEqual({
      percentage: 50,
      currentLevel: 2,
      nextLevel: 3,
      xp: { current: 200, requiredForNext: 300, bandMinXp: 100 },
      missions: { current: 1, requiredForNext: 2 },
    });
  });
});

describe('evaluateLevel — permanent levels (high-water mark, P0-03)', () => {
  const threeLevels = [
    makeLevel({ levelNumber: 1, minXp: 0, title: 'Iniciante' }),
    makeLevel({
      levelNumber: 2,
      minXp: 50,
      minCompletedMissions: 1,
      title: 'Explorador',
      rewardCoins: 10,
      rewardXp: 5,
    }),
    makeLevel({ levelNumber: 3, minXp: 200, minCompletedMissions: 2, title: 'Guardião' }),
  ];

  it('keeps the stored level when both XP and completed missions fall below it, and progress targets the next level', async () => {
    const { tx, state } = createLevelTx({
      userId: 'u-hw',
      xp: 0,
      completedMissions: 0,
      highestLevelNumber: 2,
      existingLedgerSources: ['LEVEL_UP:2'],
    });

    const res = await evaluateLevel({ tx, userId: 'u-hw', levels: threeLevels });

    expect(res.level).toEqual(expect.objectContaining({ levelNumber: 2, title: 'Explorador' }));
    expect(res.rewards).toEqual([]);
    expect(res.progress).toEqual({
      percentage: 0,
      currentLevel: 2,
      nextLevel: 3,
      xp: { current: 0, requiredForNext: 200, bandMinXp: 50 },
      missions: { current: 0, requiredForNext: 2 },
    });
    expect(state.highestLevelNumber).toBe(2);
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('persists a new high-water mark only when the user advances, and never lowers it', async () => {
    const { tx, state } = createLevelTx({ userId: 'u-adv', xp: 60, completedMissions: 1 });

    await evaluateLevel({ tx, userId: 'u-adv', levels: threeLevels });
    expect(state.highestLevelNumber).toBe(2);
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'u-adv' },
      data: { highestLevelNumber: 2 },
    });

    vi.mocked(tx.user.update).mockClear();
    state.completedMissions = 0;
    const afterLoss = await evaluateLevel({ tx, userId: 'u-adv', levels: threeLevels });
    expect(afterLoss.level?.levelNumber).toBe(2);
    expect(state.highestLevelNumber).toBe(2);
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('maps a high-water mark to the closest existing level when the exact level was removed from the catalog', async () => {
    const withoutLevel3 = threeLevels.filter((l) => l.levelNumber !== 3);
    const { tx, state } = createLevelTx({
      userId: 'u-gap',
      xp: 0,
      highestLevelNumber: 3,
      existingLedgerSources: ['LEVEL_UP:2'],
    });

    const res = await evaluateLevel({ tx, userId: 'u-gap', levels: withoutLevel3 });
    expect(res.level?.levelNumber).toBe(2);
    expect(res.progress?.nextLevel).toBeNull();
    expect(state.highestLevelNumber).toBe(3);
  });

  it('pays a still-unpaid LEVEL_UP at or below the stored level exactly once', async () => {
    const { tx, state, ledger } = createLevelTx({
      userId: 'u-unpaid',
      xp: 0,
      highestLevelNumber: 2,
    });

    const first = await evaluateLevel({ tx, userId: 'u-unpaid', levels: threeLevels });
    expect(first.rewards).toEqual([
      { source: 'LEVEL_UP:2', reason: 'granted', coinsDelta: 10, xpDelta: 5 },
    ]);
    const second = await evaluateLevel({ tx, userId: 'u-unpaid', levels: threeLevels });
    expect(second.rewards).toEqual([]);
    expect(ledger.filter((r) => r.source === 'LEVEL_UP:2')).toHaveLength(1);
    expect(state.coins).toBe(10);
  });

  it('readOnly reports the eligible level without paying LEVEL_UP or persisting the high-water mark', async () => {
    const { tx, state, ledger } = createLevelTx({ userId: 'u-ro', xp: 60, completedMissions: 1 });

    const res = await evaluateLevel({ tx, userId: 'u-ro', levels: threeLevels, readOnly: true });

    expect(res.level?.levelNumber).toBe(2);
    expect(res.rewards).toEqual([]);
    expect(res.progress?.xp).toEqual({ current: 60, requiredForNext: 200, bandMinXp: 50 });
    expect(ledger).toHaveLength(0);
    expect(state).toEqual({ xp: 60, coins: 0, completedMissions: 1, highestLevelNumber: 0 });
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.rewardLedger.create).not.toHaveBeenCalled();
    expect(tx.rewardLedger.findMany).not.toHaveBeenCalled();
  });

  it('readOnly still honors the stored high-water mark', async () => {
    const { tx } = createLevelTx({ userId: 'u-ro2', xp: 0, highestLevelNumber: 3 });
    const res = await evaluateLevel({ tx, userId: 'u-ro2', levels: threeLevels, readOnly: true });
    expect(res.level?.levelNumber).toBe(3);
    expect(res.progress).toEqual(
      expect.objectContaining({ currentLevel: 3, nextLevel: null, percentage: 100 })
    );
  });

  it('returns null level when the user does not exist', async () => {
    const { tx } = createLevelTx({ userId: 'u-real', xp: 0 });
    const res = await evaluateLevel({ tx, userId: 'u-missing', levels: threeLevels });
    expect(res).toEqual({ level: null, progress: null, rewards: [] });
  });
});
