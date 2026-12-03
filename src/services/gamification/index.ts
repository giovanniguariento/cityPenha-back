/**
 * Facade pública da engine de gamificação dinâmica.
 *
 * Controllers chamam apenas `notify(eventType, payload)` quando algo acontece.
 * Internamente roda em uma transação:
 *   1) Side effect específico do evento (ex.: insert read_post + XP).
 *   2) Avalia missões ativas → grant/revoke via ledger.
 *   3) Avalia insígnias ativas → concede e loga.
 *   4) Avalia level → grant level-up reward (idempotente).
 *   5) Devolve snapshot completo p/ a resposta HTTP.
 *
 * Listeners adicionais (analytics, push) podem se inscrever via `onDomainEvent`
 * sem acoplar ao engine principal.
 */
import { Prisma } from '../../generated/prisma/client';
import {
  getXpPerComment,
  getXpPerExperienceComment,
  getXpPerExperienceLike,
  getXpPerExperienceShare,
  getXpPerRead,
} from '../../config/gamificationXp';
import { prisma } from '../../lib/prisma';
import { toBrazilYyyyMmDd } from '../../lib/brTime';
import { listMetricKeys, registerBuiltInMetrics } from './metrics/index';
import { MetricCache } from './metrics/registry';
import { evaluateMissions, viewMissionsForUser } from './engine/missionEngine';
import { evaluateBadges, viewBadgesForUser } from './engine/badgeEngine';
import { evaluateLevel } from './engine/levelEngine';
import { applyReward, getNetLedgerForSource } from './engine/rewardLedger';
import { emitDomainEvent } from './events/bus';
import type {
  BadgeView,
  DomainEventPayload,
  DomainEventType,
  GamificationUser,
  LevelProgressView,
  LevelView,
  MissionWithProgressView,
  NotifyResult,
  RewardView,
  Tx,
  UserSummary,
} from './types';

/** Re-exported so callers can advertise the same configured read XP. */
export { getXpPerRead } from '../../config/gamificationXp';

const XP_PER_READ = getXpPerRead();
const XP_PER_COMMENT = getXpPerComment();
const XP_PER_EXPERIENCE_LIKE = getXpPerExperienceLike();
const XP_PER_EXPERIENCE_SHARE = getXpPerExperienceShare();
const XP_PER_EXPERIENCE_COMMENT = getXpPerExperienceComment();

registerBuiltInMetrics();

/**
 * Carrega missões ativas com filtro opcional de janela temporal (`startsAt`/`endsAt`).
 */
async function loadActiveMissions(tx: Tx) {
  const now = new Date();
  return tx.mission.findMany({
    where: {
      isActive: true,
      AND: [
        { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
        { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
      ],
    },
    orderBy: { key: 'asc' },
  });
}

async function loadActiveBadges(tx: Tx) {
  return tx.badge.findMany({ where: { isActive: true }, orderBy: { key: 'asc' } });
}

async function loadLevels(tx: Tx) {
  return tx.level.findMany({ orderBy: { levelNumber: 'asc' } });
}

async function loadDaysWithReads(tx: Tx, userId: string): Promise<string[]> {
  const reads = await tx.readPost.findMany({ where: { userId }, select: { createdAt: true } });
  return [...new Set(reads.map((r) => toBrazilYyyyMmDd(r.createdAt)))].sort();
}

const TRANSIENT_TX_MAX_ATTEMPTS = 5;
const TRANSIENT_TX_BASE_DELAY_MS = 15;
const TRANSIENT_TX_JITTER_MS = 15;

function isPrismaUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === 'P2002'
  );
}

function matchesTransientCode(value: unknown): boolean {
  return (
    value === 'P2034' ||
    value === 1020 ||
    value === '1020' ||
    value === 'ER_CHECKREAD' ||
    value === 1213 ||
    value === '1213' ||
    value === 'ER_LOCK_DEADLOCK'
  );
}

function isTransientTxConflict(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;

  const record = err as {
    code?: unknown;
    errno?: unknown;
    message?: unknown;
    meta?: {
      code?: unknown;
      driverAdapterError?: {
        cause?: {
          code?: unknown;
          originalCode?: unknown;
          message?: unknown;
          originalMessage?: unknown;
        };
      };
    };
  };

  if (matchesTransientCode(record.code) || matchesTransientCode(record.errno)) {
    return true;
  }
  if (matchesTransientCode(record.meta?.code)) {
    return true;
  }
  const adapterCause = record.meta?.driverAdapterError?.cause;
  if (
    matchesTransientCode(adapterCause?.code) ||
    matchesTransientCode(adapterCause?.originalCode)
  ) {
    return true;
  }

  const messages = [
    typeof record.message === 'string' ? record.message : '',
    typeof adapterCause?.message === 'string' ? adapterCause.message : '',
    typeof adapterCause?.originalMessage === 'string' ? adapterCause.originalMessage : '',
  ];

  return messages.some(
    (msg) =>
      msg.length > 0 &&
      (/Record has changed since last read/i.test(msg) ||
        /\bDeadlock\b/i.test(msg) ||
        /Transaction failed due to a write conflict or a deadlock/i.test(msg))
  );
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithTransientTxRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= TRANSIENT_TX_MAX_ATTEMPTS; attempt++) {
    try {
      return await operation();
    } catch (err) {
      if (attempt >= TRANSIENT_TX_MAX_ATTEMPTS || !isTransientTxConflict(err)) {
        throw err;
      }
      const backoff =
        TRANSIENT_TX_BASE_DELAY_MS * 2 ** (attempt - 1) +
        Math.floor(Math.random() * TRANSIENT_TX_JITTER_MS);
      await sleepMs(backoff);
    }
  }
  throw new Error('Unreachable: runWithTransientTxRetry exhausted');
}

interface ReadSideEffectResult {
  created: boolean;
  rewards: RewardView[];
}

/**
 * Side-effect do evento `read`: garante registro idempotente em `read_posts` e concede
 * `XP_PER_READ` pela primeira vez. Idempotente — chamado de dentro de `notify`.
 */
async function applyReadSideEffect(
  tx: Tx,
  userId: string,
  wordpressPostId: number
): Promise<ReadSideEffectResult> {
  const existing = await tx.readPost.findUnique({
    where: { userId_wordpressPostId: { userId, wordpressPostId } },
  });
  if (existing) return { created: false, rewards: [] };

  try {
    await tx.readPost.create({ data: { userId, wordpressPostId } });
  } catch (err) {
    if (isPrismaUniqueViolation(err)) {
      return { created: false, rewards: [] };
    }
    throw err;
  }

  const reward = await applyReward({
    tx,
    userId,
    source: `READ_XP:${wordpressPostId}`,
    reason: 'granted',
    coinsDelta: 0,
    xpDelta: XP_PER_READ,
    meta: { wordpressPostId },
  });
  return { created: true, rewards: reward ? [reward] : [] };
}

/**
 * Side-effect do evento `comment.added`: concede +1 XP idempotente por comentário criado.
 * A idempotência é garantida pelo `source = COMMENT_XP:<commentId>` no ledger.
 */
async function applyCommentSideEffect(tx: Tx, userId: string, commentId: string): Promise<RewardView[]> {
  const reward = await applyReward({
    tx,
    userId,
    source: `COMMENT_XP:${commentId}`,
    reason: 'granted',
    coinsDelta: 0,
    xpDelta: XP_PER_COMMENT,
    meta: { commentId },
  });
  return reward ? [reward] : [];
}

/**
 * Estorna o XP de comentário(s) removido(s). Idempotente: só estorna o saldo líquido positivo
 * do ledger de cada `source`, então revokes duplicados são no-op.
 */
async function revokeCommentXp(
  tx: Tx,
  userId: string,
  sourcePrefix: 'COMMENT_XP' | 'EXPERIENCE_COMMENT_XP',
  commentIds: string[],
  metaKey: 'commentId' | 'experienceCommentId'
): Promise<RewardView[]> {
  const rewards: RewardView[] = [];
  for (const commentId of new Set(commentIds)) {
    const source = `${sourcePrefix}:${commentId}`;
    const net = await getNetLedgerForSource(tx, userId, source);
    if (net.xp <= 0) continue;
    const reward = await applyReward({
      tx,
      userId,
      source,
      reason: 'revoked',
      coinsDelta: 0,
      xpDelta: -net.xp,
      meta: { [metaKey]: commentId },
    });
    if (reward) rewards.push(reward);
  }
  return rewards;
}

async function applyCommentRevokeSideEffect(
  tx: Tx,
  userId: string,
  commentIds: string[]
): Promise<RewardView[]> {
  return revokeCommentXp(tx, userId, 'COMMENT_XP', commentIds, 'commentId');
}

async function applyExperienceCommentRevokeSideEffect(
  tx: Tx,
  userId: string,
  commentIds: string[]
): Promise<RewardView[]> {
  return revokeCommentXp(tx, userId, 'EXPERIENCE_COMMENT_XP', commentIds, 'experienceCommentId');
}

async function applyExperienceLikeSideEffect(
  tx: Tx,
  userId: string,
  experienceId: string,
  added: boolean
): Promise<RewardView[]> {
  const source = `EXPERIENCE_LIKE_XP:${experienceId}`;
  const net = await getNetLedgerForSource(tx, userId, source);
  if (added) {
    if (net.xp > 0) return [];
    const reward = await applyReward({
      tx,
      userId,
      source,
      reason: 'granted',
      coinsDelta: 0,
      xpDelta: XP_PER_EXPERIENCE_LIKE,
      meta: { experienceId },
    });
    return reward ? [reward] : [];
  }
  if (net.xp <= 0) return [];
  const reward = await applyReward({
    tx,
    userId,
    source,
    reason: 'revoked',
    coinsDelta: 0,
    xpDelta: -Math.min(net.xp, XP_PER_EXPERIENCE_LIKE),
    meta: { experienceId },
  });
  return reward ? [reward] : [];
}

async function applyExperienceShareSideEffect(
  tx: Tx,
  userId: string,
  experienceId: string
): Promise<RewardView[]> {
  const source = `EXPERIENCE_SHARE_XP:${experienceId}`;
  const net = await getNetLedgerForSource(tx, userId, source);
  if (net.xp > 0) return [];
  const reward = await applyReward({
    tx,
    userId,
    source,
    reason: 'granted',
    coinsDelta: 0,
    xpDelta: XP_PER_EXPERIENCE_SHARE,
    meta: { experienceId },
  });
  return reward ? [reward] : [];
}

async function applyExperienceCommentSideEffect(
  tx: Tx,
  userId: string,
  experienceCommentId: string
): Promise<RewardView[]> {
  const reward = await applyReward({
    tx,
    userId,
    source: `EXPERIENCE_COMMENT_XP:${experienceCommentId}`,
    reason: 'granted',
    coinsDelta: 0,
    xpDelta: XP_PER_EXPERIENCE_COMMENT,
    meta: { experienceCommentId },
  });
  return reward ? [reward] : [];
}

/**
 * Side-effect do evento `qr.scan.added`: concede XP+coins do QR para o dia civil BR.
 * Idempotente via `source = QR_SCAN:<qrCodeId>:<scanDay>` no ledger.
 */
async function applyQrScanSideEffect(tx: Tx, userId: string, qrScanId: string): Promise<RewardView[]> {
  const scan = await tx.qrCodeScan.findUnique({
    where: { id: qrScanId },
    select: {
      id: true,
      qrCodeId: true,
      userId: true,
      scanDay: true,
      xpGranted: true,
      coinsGranted: true,
    },
  });
  if (!scan || scan.userId !== userId) return [];

  const source = `QR_SCAN:${scan.qrCodeId}:${scan.scanDay}`;
  const net = await getNetLedgerForSource(tx, userId, source);
  if (net.xp > 0 || net.coins > 0) return [];
  if (scan.xpGranted === 0 && scan.coinsGranted === 0) return [];

  const reward = await applyReward({
    tx,
    userId,
    source,
    reason: 'granted',
    coinsDelta: scan.coinsGranted,
    xpDelta: scan.xpGranted,
    meta: {
      qrScanId: scan.id,
      qrCodeId: scan.qrCodeId,
      scanDay: scan.scanDay,
    },
  });
  return reward ? [reward] : [];
}

export class GamificationFacade {
  /**
   * Publica um evento de domínio e devolve o snapshot atualizado.
   * Chamado pelos controllers após cada ação relevante.
   */
  async notify(eventType: DomainEventType, payload: DomainEventPayload): Promise<NotifyResult> {
    const { userId } = payload;
    if (!userId) throw new Error('notify: userId is required');

    const result = await runWithTransientTxRetry(() =>
      prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;

          const rewards: RewardView[] = [];
          let readCreated: boolean | undefined = eventType === 'read' ? false : undefined;

          if (eventType === 'read' && payload.wordpressPostId) {
            const readOutcome = await applyReadSideEffect(tx, userId, payload.wordpressPostId);
            readCreated = readOutcome.created;
            rewards.push(...readOutcome.rewards);
          }

          if (eventType === 'comment.added' && payload.commentId) {
            rewards.push(...(await applyCommentSideEffect(tx, userId, payload.commentId)));
          }

          if (eventType === 'comment.removed') {
            const ids = payload.revokedCommentIds ?? (payload.commentId ? [payload.commentId] : []);
            rewards.push(...(await applyCommentRevokeSideEffect(tx, userId, ids)));
          }

          if (eventType === 'experience.comment.removed') {
            const ids =
              payload.revokedCommentIds ??
              (payload.experienceCommentId ? [payload.experienceCommentId] : []);
            rewards.push(...(await applyExperienceCommentRevokeSideEffect(tx, userId, ids)));
          }

          if (eventType === 'experience.like.added' && payload.experienceId) {
            rewards.push(
              ...(await applyExperienceLikeSideEffect(tx, userId, payload.experienceId, true))
            );
          }
          if (eventType === 'experience.like.removed' && payload.experienceId) {
            rewards.push(
              ...(await applyExperienceLikeSideEffect(tx, userId, payload.experienceId, false))
            );
          }
          if (eventType === 'experience.share.added' && payload.experienceId) {
            rewards.push(
              ...(await applyExperienceShareSideEffect(tx, userId, payload.experienceId))
            );
          }
          if (eventType === 'experience.comment.added' && payload.experienceCommentId) {
            rewards.push(
              ...(await applyExperienceCommentSideEffect(
                tx,
                userId,
                payload.experienceCommentId
              ))
            );
          }

          if (eventType === 'qr.scan.added' && payload.qrScanId) {
            rewards.push(...(await applyQrScanSideEffect(tx, userId, payload.qrScanId)));
          }

          const [missions, badges, levels] = await Promise.all([
            loadActiveMissions(tx),
            loadActiveBadges(tx),
            loadLevels(tx),
          ]);
          const knownMetricKeys = new Set(listMetricKeys());
          const cache = new MetricCache(userId, tx);

          const missionResult = await evaluateMissions({
            tx,
            userId,
            missions,
            cache,
            knownMetricKeys,
          });
          rewards.push(...missionResult.rewards);

          // Mission completion changes `missions_completed` → invalida cache antes de badges/level.
          cache.invalidate('missions_completed');

          const badgeResult = await evaluateBadges({
            tx,
            userId,
            badges,
            cache,
            knownMetricKeys,
          });
          rewards.push(...badgeResult.rewards);

          const levelResult = await evaluateLevel({ tx, userId, levels });
          rewards.push(...levelResult.rewards);

          const [user, completedMissionsCount, daysWithReads] = await Promise.all([
            tx.user.findUniqueOrThrow({
              where: { id: userId },
              select: { id: true, xp: true, coins: true },
            }),
            tx.userMission.count({ where: { userId, completed: true } }),
            loadDaysWithReads(tx, userId),
          ]);

          return {
            user: user as GamificationUser,
            completedMissionsCount,
            daysWithReads,
            missions: missionResult.views,
            badges: badgeResult.views,
            level: levelResult.level,
            levelProgress: levelResult.progress,
            rewards,
            ...(readCreated !== undefined ? { readCreated } : {}),
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 15_000,
        }
      )
    );

    // Emite evento "fora" da transação para não atrapalhar o ROLLBACK em listeners pesados.
    void emitDomainEvent(eventType, payload);

    return result;
  }

  /**
   * Snapshot completo do usuário, estritamente read-only (zero escritas: sem grant/revoke,
   * sem upsert de progresso, sem LEVEL_UP). Usado em `GET /user/me`; a recomputação explícita
   * fica em `recompute` (`POST /admin/recompute/:userId`) e nos writes via `notify`.
   */
  async getUserSummary(userId: string): Promise<UserSummary> {
    const [missions, badges, levels] = await Promise.all([
      loadActiveMissions(prisma),
      loadActiveBadges(prisma),
      loadLevels(prisma),
    ]);
    const knownMetricKeys = new Set(listMetricKeys());
    const cache = new MetricCache(userId, prisma);

    const missionViews = await viewMissionsForUser({
      tx: prisma,
      userId,
      missions,
      cache,
      knownMetricKeys,
    });
    const badgeViews = await viewBadgesForUser({
      tx: prisma,
      userId,
      badges,
      cache,
      knownMetricKeys,
    });
    const levelResult = await evaluateLevel({ tx: prisma, userId, levels, readOnly: true });

    const [user, completedMissionsCount, daysWithReads] = await Promise.all([
      prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { id: true, xp: true, coins: true },
      }),
      this.getCompletedMissionsCount(userId),
      loadDaysWithReads(prisma, userId),
    ]);

    return {
      user: user as GamificationUser,
      completedMissionsCount,
      daysWithReads,
      missions: missionViews,
      badges: badgeViews,
      level: levelResult.level,
      levelProgress: levelResult.progress,
    };
  }

  /** Lista de dias (YYYY-MM-DD, fuso BR) em que o usuário leu pelo menos um post. */
  async getDaysWithReads(userId: string): Promise<string[]> {
    return loadDaysWithReads(prisma, userId);
  }

  /** Quantidade de missões concluídas atualmente (UserMission.completed=true). */
  async getCompletedMissionsCount(userId: string): Promise<number> {
    return prisma.userMission.count({ where: { userId, completed: true } });
  }

  /** Catálogo (sem progresso) — usado em GET /mission anônimo. */
  async getAllMissions(): Promise<MissionWithProgressView[]> {
    const missions = await loadActiveMissions(prisma);
    return missions.map((m) => ({
      id: m.id,
      key: m.key,
      title: m.title,
      description: m.description ?? null,
      iconUrl: m.iconUrl ?? null,
      category: m.category ?? null,
      metricKey: m.metricKey,
      target: m.target,
      coinReward: m.coinReward,
      xpReward: m.xpReward,
      progress: 0,
      completed: false,
      completedAt: null,
      isReversible: m.isReversible,
      startsAt: m.startsAt ? m.startsAt.toISOString() : null,
      endsAt: m.endsAt ? m.endsAt.toISOString() : null,
    }));
  }

  /** Lista missões com progresso para usuário registrado, sem efeitos colaterais. */
  async getMissionsWithUserProgress(userId: string): Promise<MissionWithProgressView[]> {
    const missions = await loadActiveMissions(prisma);
    const knownMetricKeys = new Set(listMetricKeys());
    const cache = new MetricCache(userId, prisma);
    return viewMissionsForUser({
      tx: prisma,
      userId,
      missions,
      cache,
      knownMetricKeys,
    });
  }

  /** Insígnias do usuário (todas as ativas com flag `earned` + progresso). */
  async getUserBadges(userId: string): Promise<BadgeView[]> {
    const badges = await loadActiveBadges(prisma);
    return viewBadgesForUser({
      tx: prisma,
      userId,
      badges,
      cache: new MetricCache(userId, prisma),
      knownMetricKeys: new Set(listMetricKeys()),
    });
  }

  /** Nível atual (sem efeitos colaterais, respeitando o high-water mark). */
  async getUserLevel(userId: string): Promise<LevelView | null> {
    const levels = await loadLevels(prisma);
    const r = await evaluateLevel({ tx: prisma, userId, levels, readOnly: true });
    return r.level;
  }

  /** Snapshot de progresso para a barra de UI (sem efeitos colaterais); null se não houver levels. */
  async getUserLevelProgress(userId: string): Promise<LevelProgressView | null> {
    const levels = await loadLevels(prisma);
    const r = await evaluateLevel({ tx: prisma, userId, levels, readOnly: true });
    return r.progress;
  }

  /**
   * Recomputa do zero todas as missões/insígnias/level para um usuário.
   * Útil em endpoint admin após mudar regras (`POST /admin/recompute/:userId`).
   */
  async recompute(userId: string): Promise<NotifyResult> {
    return this.notify('manual_recompute', { userId });
  }
}

export const gamificationFacade = new GamificationFacade();
