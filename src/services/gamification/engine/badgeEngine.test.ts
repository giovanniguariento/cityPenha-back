import { describe, expect, it, vi } from 'vitest';
import type { Badge, UserBadge } from '../../../generated/prisma/client';
import type { MetricCache } from '../metrics/registry';
import type { Tx } from '../types';
import { evaluateBadges } from './badgeEngine';

function cacheWith(values: Record<string, number>): MetricCache {
  return {
    get: vi.fn(async (metric: string) => values[metric] ?? 0),
  } as unknown as MetricCache;
}

function makeBadge(overrides: Partial<Badge> = {}): Badge {
  return {
    id: 'badge-likes-5',
    key: 'likes_5',
    title: 'Five likes',
    description: null,
    iconUrl: null,
    metricKey: 'total_likes',
    metricParams: null,
    threshold: 5,
    criteria: null,
    isActive: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as Badge;
}

/**
 * Stateful Tx stub: user_badges + reward_ledger behave like real tables for badge permanence.
 */
function createBadgeTx(initial: UserBadge[] = []) {
  const userBadges = [...initial];
  const ledger: Array<{ userId: string; source: string; reason: string }> = [];

  const tx = {
    userBadge: {
      findMany: vi.fn(async ({ where }: { where: { userId: string } }) =>
        userBadges.filter((ub) => ub.userId === where.userId)
      ),
      create: vi.fn(async ({ data }: { data: { userId: string; badgeId: string } }) => {
        const created: UserBadge = {
          id: `ub-${userBadges.length + 1}`,
          userId: data.userId,
          badgeId: data.badgeId,
          earnedAt: new Date('2026-11-19T12:00:00.000Z'),
        };
        userBadges.push(created);
        return created;
      }),
      deleteMany: vi.fn(async () => {
        throw new Error('badges must never be revoked — deleteMany should not be called');
      }),
      delete: vi.fn(async () => {
        throw new Error('badges must never be revoked — delete should not be called');
      }),
    },
    user: {
      update: vi.fn(async () => ({})),
    },
    rewardLedger: {
      create: vi.fn(async ({ data }: { data: { userId: string; source: string; reason: string } }) => {
        ledger.push({ userId: data.userId, source: data.source, reason: data.reason });
        return data;
      }),
      findMany: vi.fn(async () => []),
    },
  } as unknown as Tx;

  return { tx, userBadges, ledger };
}

describe('evaluateBadges — permanence (M1)', () => {
  it('earns a badge at threshold and keeps it when the metric later drops', async () => {
    const badge = makeBadge();
    const { tx, userBadges } = createBadgeTx();
    const knownMetricKeys = new Set(['total_likes']);

    const first = await evaluateBadges({
      tx,
      userId: 'user-1',
      badges: [badge],
      cache: cacheWith({ total_likes: 5 }),
      knownMetricKeys,
    });

    expect(first.views).toEqual([
      expect.objectContaining({
        id: badge.id,
        key: 'likes_5',
        earned: true,
        progress: 5,
        threshold: 5,
        earnedAt: '2026-11-19T12:00:00.000Z',
      }),
    ]);
    expect(userBadges).toHaveLength(1);
    expect(userBadges[0]).toEqual(
      expect.objectContaining({ userId: 'user-1', badgeId: badge.id })
    );
    expect(tx.userBadge.create).toHaveBeenCalledOnce();

    const second = await evaluateBadges({
      tx,
      userId: 'user-1',
      badges: [badge],
      cache: cacheWith({ total_likes: 0 }),
      knownMetricKeys,
    });

    expect(second.views).toEqual([
      expect.objectContaining({
        id: badge.id,
        earned: true,
        progress: 0,
        earnedAt: '2026-11-19T12:00:00.000Z',
      }),
    ]);
    // Still exactly one user_badge row — never revoked when metric drops.
    expect(userBadges).toHaveLength(1);
    expect(tx.userBadge.create).toHaveBeenCalledOnce();
    expect(tx.userBadge.delete).not.toHaveBeenCalled();
    expect(tx.userBadge.deleteMany).not.toHaveBeenCalled();
  });

  it('does not earn a badge when metric is below threshold', async () => {
    const badge = makeBadge({ id: 'badge-below', key: 'likes_5_below' });
    const { tx, userBadges } = createBadgeTx();

    const result = await evaluateBadges({
      tx,
      userId: 'user-1',
      badges: [badge],
      cache: cacheWith({ total_likes: 4 }),
      knownMetricKeys: new Set(['total_likes']),
    });

    expect(result.views[0]).toEqual(
      expect.objectContaining({
        id: badge.id,
        earned: false,
        earnedAt: null,
        progress: 4,
      })
    );
    expect(userBadges).toHaveLength(0);
    expect(tx.userBadge.create).not.toHaveBeenCalled();
  });
});
