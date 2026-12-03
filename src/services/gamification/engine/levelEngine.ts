/**
 * Calcula o nível atual e o progresso para o próximo, e — se houver subida líquida —
 * concede `rewardCoins`/`rewardXp` por level cruzado, registrando no ledger
 * (idempotente: uma source `LEVEL_UP:N` só pode existir uma vez por usuário/level).
 *
 * Níveis são permanentes: o nível efetivo é `max(user.highestLevelNumber, nível elegível)`,
 * então perder XP ou uma missão reversível nunca rebaixa o usuário.
 */
import type { Level } from '../../../generated/prisma/client';
import type { Tx, LevelView, LevelProgressView, RewardView } from '../types';
import { applyReward } from './rewardLedger';

export interface LevelEvaluationResult {
  level: LevelView | null;
  progress: LevelProgressView | null;
  rewards: RewardView[];
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * XP progress relative to the current level band `[floorXp, next.minXp)`.
 * Avoids a half-full bar immediately after a level-up when absolute `xp / next.minXp` is used.
 */
function bandXpRatio(xp: number, floorXp: number, nextMinXp: number): number {
  const spanXp = nextMinXp - floorXp;
  if (spanXp > 0) {
    return clamp01((xp - floorXp) / spanXp);
  }
  return xp >= nextMinXp ? 1 : 0;
}

function missionRatio(current: number, required: number): number {
  if (required <= 0) return 1;
  return clamp01(current / required);
}

function pickCurrentLevel(
  levels: Level[],
  xp: number,
  completedMissionsCount: number
): Level | null {
  if (levels.length === 0) return null;
  let current = levels[0];
  for (const level of levels) {
    if (xp >= level.minXp && completedMissionsCount >= level.minCompletedMissions) {
      current = level;
    } else {
      break;
    }
  }
  return current;
}

/**
 * Maior level do catálogo com `levelNumber <= highWater` (o catálogo pode ter buracos ou
 * ter perdido o level exato registrado no high-water mark).
 */
function levelAtOrBelow(levels: Level[], highWater: number, fallback: Level): Level {
  let match = fallback;
  for (const level of levels) {
    if (level.levelNumber <= highWater && level.levelNumber > match.levelNumber) {
      match = level;
    }
  }
  return match;
}

export async function evaluateLevel(args: {
  tx: Tx;
  userId: string;
  levels: Level[];
  /** Sem escrita: não paga LEVEL_UP nem persiste o high-water mark (ex.: GET /user/me). */
  readOnly?: boolean;
}): Promise<LevelEvaluationResult> {
  const { tx, userId, levels, readOnly = false } = args;

  if (levels.length === 0) {
    return { level: null, progress: null, rewards: [] };
  }

  const [user, completedMissionsCount] = await Promise.all([
    tx.user.findUnique({ where: { id: userId } }),
    tx.userMission.count({ where: { userId, completed: true } }),
  ]);
  if (!user) {
    return { level: null, progress: null, rewards: [] };
  }

  const eligible = pickCurrentLevel(levels, user.xp, completedMissionsCount);
  if (!eligible) {
    return { level: null, progress: null, rewards: [] };
  }

  const storedHighest = user.highestLevelNumber ?? 0;
  const current = levelAtOrBelow(levels, Math.max(storedHighest, eligible.levelNumber), eligible);

  const rewards: RewardView[] = [];
  if (!readOnly) {
    // Concede recompensa para cada level alcançado (idempotente via ledger).
    const candidates = levels.filter(
      (l) => l.levelNumber <= current.levelNumber && (l.rewardCoins > 0 || l.rewardXp > 0)
    );
    if (candidates.length > 0) {
      const sources = candidates.map((l) => `LEVEL_UP:${l.levelNumber}`);
      const alreadyPaid = await tx.rewardLedger.findMany({
        where: { userId, source: { in: sources } },
        select: { source: true },
      });
      const paidSet = new Set(alreadyPaid.map((r) => r.source));
      for (const level of candidates) {
        const src = `LEVEL_UP:${level.levelNumber}`;
        if (paidSet.has(src)) continue;
        const reward = await applyReward({
          tx,
          userId,
          source: src,
          reason: 'granted',
          coinsDelta: level.rewardCoins,
          xpDelta: level.rewardXp,
          meta: { levelTitle: level.title ?? null },
        });
        if (reward) rewards.push(reward);
      }
    }

    if (current.levelNumber > storedHighest) {
      await tx.user.update({
        where: { id: userId },
        data: { highestLevelNumber: current.levelNumber },
      });
    }
  }

  // Snapshot final de XP após eventuais level-up rewards.
  const refreshedUser =
    rewards.length > 0
      ? await tx.user.findUnique({ where: { id: userId } })
      : user;
  const finalXp = refreshedUser?.xp ?? user.xp;

  const idx = levels.findIndex((l) => l.levelNumber === current.levelNumber);
  const next = idx >= 0 ? levels[idx + 1] ?? null : null;
  const floorXp = current.minXp;

  const view: LevelView = {
    levelNumber: current.levelNumber,
    minXp: current.minXp,
    minCompletedMissions: current.minCompletedMissions,
    title: current.title ?? null,
    iconUrl: current.iconUrl ?? null,
  };

  let progress: LevelProgressView;
  if (!next) {
    progress = {
      percentage: 100,
      currentLevel: current.levelNumber,
      nextLevel: null,
      xp: { current: finalXp, requiredForNext: null, bandMinXp: floorXp },
      missions: { current: completedMissionsCount, requiredForNext: null },
    };
  } else {
    const xpRatio = bandXpRatio(finalXp, floorXp, next.minXp);
    const missionsRatio = missionRatio(completedMissionsCount, next.minCompletedMissions);
    const percentage = clampPercent(((xpRatio + missionsRatio) / 2) * 100);
    progress = {
      percentage: Number(percentage.toFixed(2)),
      currentLevel: current.levelNumber,
      nextLevel: next.levelNumber,
      xp: {
        current: finalXp,
        requiredForNext: next.minXp,
        bandMinXp: floorXp,
      },
      missions: { current: completedMissionsCount, requiredForNext: next.minCompletedMissions },
    };
  }

  return { level: view, progress, rewards };
}
