/**
 * Tipos compartilhados pela engine de gamificação dinâmica.
 */
import type { Prisma } from '../../generated/prisma/client';

/** Cliente Prisma transacional ou raiz; engines aceitam ambos. */
export type Tx = Prisma.TransactionClient;

/**
 * Um nó da árvore de critério persistida em `Mission.criteria` / `Badge.criteria`.
 * Suporta composições aninhadas (`all`/`any`) e folhas referenciando uma métrica.
 */
export type CriteriaNode = AllNode | AnyNode | MetricNode;

export interface AllNode {
  all: CriteriaNode[];
}
export interface AnyNode {
  any: CriteriaNode[];
}

/** Operadores aceitos em uma folha de critério. */
export type CriteriaOp = '>=' | '<=' | '>' | '<' | '==' | '!=';

export interface MetricNode {
  metric: string;
  params?: Record<string, unknown> | null;
  op: CriteriaOp;
  value: number;
}

/** Eventos de domínio publicados pelos controllers via `notify`. */
export type DomainEventType =
  | 'read'
  | 'like.added'
  | 'like.removed'
  | 'save.added'
  | 'save.removed'
  | 'comment.added'
  | 'comment.removed'
  | 'experience.like.added'
  | 'experience.like.removed'
  | 'experience.share.added'
  | 'experience.comment.added'
  | 'experience.comment.removed'
  | 'qr.scan.added'
  | 'manual_recompute';

export interface DomainEventPayload {
  userId: string;
  wordpressPostId?: number;
  /** IDs WordPress de categorias do post envolvido (necessário para métricas filtradas por categoria). */
  categoryIds?: number[];
  /** ID do comentário criado/removido (necessário para evento comment.*). */
  commentId?: string;
  /**
   * IDs de comentários (post ou experiência) removidos cujo XP deve ser estornado
   * (comentário deletado + respostas do mesmo autor removidas em cascata).
   */
  revokedCommentIds?: string[];
  /** ID da experiência (Agenda). */
  experienceId?: string;
  /** ID do comentário de experiência. */
  experienceCommentId?: string;
  /** ID do registro QrCodeScan (necessário para evento qr.scan.added). */
  qrScanId?: string;
  /** ID do QrCode (auditoria / métricas). */
  qrCodeId?: string;
  /** Hint para o ledger sobre quem disparou (auditoria). */
  source?: string;
}

/** Resultado do `notify` retornado ao caller (controllers). */
export interface NotifyResult {
  user: GamificationUser;
  completedMissionsCount: number;
  daysWithReads: string[];
  missions: MissionWithProgressView[];
  badges: BadgeView[];
  level: LevelView | null;
  levelProgress: LevelProgressView | null;
  rewards: RewardView[];
  /** Definido em eventos `read`: `true` quando o registro em `read_posts` foi criado nesta transação. */
  readCreated?: boolean;
}

/** Snapshot read-only (GET /user/me): mesmo formato do `NotifyResult`, sem `rewards`. */
export type UserSummary = Omit<NotifyResult, 'rewards' | 'readCreated'>;

export interface GamificationUser {
  id: string;
  xp: number;
  coins: number;
}

export interface MissionWithProgressView {
  id: string;
  key: string;
  title: string;
  description: string | null;
  iconUrl: string | null;
  category: string | null;
  metricKey: string;
  target: number;
  coinReward: number;
  xpReward: number;
  progress: number;
  completed: boolean;
  completedAt: string | null;
  isReversible: boolean;
  /** ISO-8601; `null` = sem início limitado. */
  startsAt: string | null;
  /** ISO-8601; `null` = sem prazo. */
  endsAt: string | null;
}

export interface BadgeView {
  id: string;
  key: string;
  title: string;
  description: string | null;
  iconUrl: string | null;
  metricKey: string | null;
  threshold: number | null;
  earned: boolean;
  earnedAt: string | null;
  /** Valor atual da métrica primária (se houver), para barra de progresso. */
  progress: number | null;
}

export interface LevelView {
  levelNumber: number;
  minXp: number;
  minCompletedMissions: number;
  title: string | null;
  iconUrl: string | null;
}

export interface LevelProgressView {
  percentage: number;
  currentLevel: number;
  nextLevel: number | null;
  xp: {
    current: number;
    requiredForNext: number | null;
    /** Floor XP of the current level band (0 when no level). Used for band-relative bars. */
    bandMinXp: number;
  };
  missions: { current: number; requiredForNext: number | null };
}

export interface RewardView {
  source: string;
  reason: 'granted' | 'revoked';
  coinsDelta: number;
  xpDelta: number;
}
