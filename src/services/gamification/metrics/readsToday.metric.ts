import type { MetricDescriptor } from './registry';
import { brazilDayUtcBounds, brazilTodayYyyyMmDd } from '../../../lib/brTime';

/**
 * Distinct posts the user read on the current Brazilian civil day (America/Sao_Paulo).
 * Uses UTC bounds so BR midnight (03:00Z) is the day boundary.
 */
export async function countReadsToday(
  tx: { readPost: { count: (args: unknown) => Promise<number> } },
  userId: string,
  todayYmd = brazilTodayYyyyMmDd()
): Promise<number> {
  const { start, endExclusive } = brazilDayUtcBounds(todayYmd);
  return tx.readPost.count({
    where: {
      userId,
      createdAt: { gte: start, lt: endExclusive },
    },
  });
}

export const readsTodayMetric: MetricDescriptor = {
  key: 'reads_today',
  description:
    'Quantidade de posts distintos lidos pelo usuário no dia civil atual (calendário Brasil, America/Sao_Paulo).',
  acceptedParams: [],
  handler: async ({ userId, tx }) => countReadsToday(tx, userId),
};
