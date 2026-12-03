/**
 * User-facing reward ledger (GET /user/me/ledger).
 * Strictly read-only: maps raw sources into pt-BR labels and paginates deterministically.
 */
import { prisma } from '../../lib/prisma';

export interface UserLedgerItem {
  id: string;
  source: string;
  label: string;
  xpDelta: number;
  coinsDelta: number;
  reason: string;
  createdAt: string;
}

export interface UserLedgerPage {
  items: UserLedgerItem[];
  nextCursor: string | null;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/** Clamp limit: invalid/non-numeric → 20; clamp to 1..50 (never 500). */
export function parseUserLedgerLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_LIMIT;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  const int = Math.trunc(n);
  if (int < 1) return 1;
  if (int > MAX_LIMIT) return MAX_LIMIT;
  return int;
}

/**
 * Map ledger `source` + `reason` into a short pt-BR label.
 * Accepts both engine prefixes (READ_XP, COMMENT_XP, …) and aliases from the product brief.
 */
export function labelForLedgerEntry(source: string, reason: string): string {
  const revoked = reason === 'revoked';
  const [prefix, ...rest] = source.split(':');
  const key = (prefix ?? '').toUpperCase();

  switch (key) {
    case 'READ_XP':
    case 'POST_READ':
      return 'Leitura de matéria';
    case 'COMMENT_XP':
    case 'COMMENT':
      return 'Comentário em matéria';
    case 'EXPERIENCE_COMMENT_XP':
    case 'EXPERIENCE_COMMENT':
      return 'Comentário em experiência';
    case 'EXPERIENCE_LIKE_XP':
    case 'EXPERIENCE_LIKE':
      return 'Curtida em experiência';
    case 'EXPERIENCE_SHARE_XP':
    case 'EXPERIENCE_SHARE':
      return 'Compartilhamento de experiência';
    case 'MISSION':
      return revoked ? 'Missão revertida' : 'Missão concluída';
    case 'BADGE':
      return revoked ? 'Insígnia removida' : 'Insígnia conquistada';
    case 'LEVEL_UP': {
      const n = rest[0]?.trim();
      if (n && /^\d+$/.test(n)) {
        return `Subiu para o Nível ${n}`;
      }
      return 'Subiu de nível';
    }
    case 'QR_SCAN':
      return 'Check-in por QR code';
    default:
      return revoked ? 'Movimentação revertida' : 'Movimentação de recompensa';
  }
}

export async function listUserLedger(
  userId: string,
  opts: { limit?: unknown; cursor?: string | null } = {}
): Promise<UserLedgerPage> {
  const take = parseUserLedgerLimit(opts.limit);
  const cursor = typeof opts.cursor === 'string' && opts.cursor.length > 0 ? opts.cursor : undefined;

  const rows = await prisma.rewardLedger.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: take + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: {
      id: true,
      source: true,
      reason: true,
      xpDelta: true,
      coinsDelta: true,
      createdAt: true,
    },
  });

  const hasMore = rows.length > take;
  const page = hasMore ? rows.slice(0, take) : rows;

  return {
    items: page.map((r) => ({
      id: r.id,
      source: r.source,
      label: labelForLedgerEntry(r.source, r.reason),
      xpDelta: r.xpDelta,
      coinsDelta: r.coinsDelta,
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
    })),
    nextCursor: hasMore ? page[page.length - 1].id : null,
  };
}
