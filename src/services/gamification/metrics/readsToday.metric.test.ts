import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tx } from '../types';
import { countReadsToday, readsTodayMetric } from './readsToday.metric';

describe('readsTodayMetric — BR civil-day boundary (P1-07)', () => {
  function fakeTx(rows: Array<{ userId: string; createdAt: string }>) {
    const count = vi.fn(async (args: { where: { userId: string; createdAt: { gte: Date; lt: Date } } }) => {
      const { userId, createdAt } = args.where;
      return rows.filter(
        (r) =>
          r.userId === userId &&
          new Date(r.createdAt) >= createdAt.gte &&
          new Date(r.createdAt) < createdAt.lt
      ).length;
    });
    return { tx: { readPost: { count } } as unknown as Tx, count };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is registered under the documented metric key', () => {
    expect(readsTodayMetric.key).toBe('reads_today');
    expect(readsTodayMetric.acceptedParams).toEqual([]);
  });

  it('counts a read at 03:00:00Z as today and 02:59:59Z as the previous BR day', async () => {
    // BR 2026-11-20 starts at 2026-11-20T03:00:00.000Z
    vi.setSystemTime(new Date('2026-11-20T12:00:00.000Z'));
    const { tx, count } = fakeTx([
      { userId: 'u1', createdAt: '2026-11-20T02:59:59.000Z' }, // previous BR day
      { userId: 'u1', createdAt: '2026-11-20T03:00:00.000Z' }, // today BR
      { userId: 'u1', createdAt: '2026-11-20T15:00:00.000Z' }, // today BR
    ]);

    const value = await readsTodayMetric.handler({ userId: 'u1', params: null, tx });

    expect(value).toBe(2);
    expect(count).toHaveBeenCalledOnce();
    const arg = count.mock.calls[0][0] as {
      where: { createdAt: { gte: Date; lt: Date } };
    };
    expect(arg.where.createdAt.gte.toISOString()).toBe('2026-11-20T03:00:00.000Z');
    expect(arg.where.createdAt.lt.toISOString()).toBe('2026-11-21T03:00:00.000Z');
  });

  it('ignores other users when counting reads_today', async () => {
    vi.setSystemTime(new Date('2026-11-20T12:00:00.000Z'));
    const { tx } = fakeTx([
      { userId: 'u1', createdAt: '2026-11-20T10:00:00.000Z' },
      { userId: 'u2', createdAt: '2026-11-20T10:00:00.000Z' },
      { userId: 'u2', createdAt: '2026-11-20T11:00:00.000Z' },
    ]);

    expect(await countReadsToday(tx, 'u1')).toBe(1);
    expect(await countReadsToday(tx, 'u2')).toBe(2);
  });

  it('returns 0 when the user has no reads on the current BR day', async () => {
    vi.setSystemTime(new Date('2026-11-20T12:00:00.000Z'));
    const { tx } = fakeTx([{ userId: 'u1', createdAt: '2026-11-19T20:00:00.000Z' }]);
    expect(await readsTodayMetric.handler({ userId: 'u1', params: null, tx })).toBe(0);
  });

  it('flips the counted day at BR midnight (03:00Z), not UTC midnight', async () => {
    const { tx } = fakeTx([
      { userId: 'u1', createdAt: '2026-11-20T02:59:59.000Z' },
      { userId: 'u1', createdAt: '2026-11-20T03:00:00.000Z' },
    ]);

    vi.setSystemTime(new Date('2026-11-20T02:59:59.000Z')); // still BR 19th
    expect(await countReadsToday(tx, 'u1')).toBe(1);

    vi.setSystemTime(new Date('2026-11-20T03:00:00.000Z')); // BR 20th
    expect(await countReadsToday(tx, 'u1')).toBe(1);
  });
});
