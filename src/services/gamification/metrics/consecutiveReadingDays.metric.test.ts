import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tx } from '../types';
import {
  computeCurrentStreak,
  computeStreakStatus,
  consecutiveReadingDaysMetric,
} from './consecutiveReadingDays.metric';

describe('computeCurrentStreak — BR calendar + 1-day grace (M2)', () => {
  it('returns 0 when there are no reading days', () => {
    expect(computeCurrentStreak([], '2026-11-19')).toBe(0);
  });

  it('counts consecutive days ending today', () => {
    expect(
      computeCurrentStreak(['2026-11-17', '2026-11-18', '2026-11-19'], '2026-11-19')
    ).toBe(3);
  });

  it('keeps streak when today is missing but yesterday has a read (1-day grace)', () => {
    // today=2026-11-19, no read today; last read yesterday → streak anchored on yesterday
    expect(computeCurrentStreak(['2026-11-17', '2026-11-18'], '2026-11-19')).toBe(2);
  });

  it('returns 0 when last read is older than yesterday (grace exhausted)', () => {
    // today=2026-11-19; last read 2026-11-16 (2+ days ago) → streak broken
    expect(computeCurrentStreak(['2026-11-16'], '2026-11-19')).toBe(0);
    expect(computeCurrentStreak(['2026-11-15', '2026-11-16'], '2026-11-19')).toBe(0);
  });

  it('does not count gaps inside the streak chain', () => {
    // yesterday + today present, but a hole before → streak stops at the hole
    expect(
      computeCurrentStreak(['2026-11-15', '2026-11-18', '2026-11-19'], '2026-11-19')
    ).toBe(2);
  });

  it('anchors on yesterday alone when today is empty (single-day grace streak)', () => {
    expect(computeCurrentStreak(['2026-11-18'], '2026-11-19')).toBe(1);
  });
});

describe('computeStreakStatus — canonical streak fields for GET /user/me/frequency (P0-08)', () => {
  it('no reads: streak 0, no grace, not read today', () => {
    expect(computeStreakStatus([], '2026-11-29')).toEqual({
      currentStreak: 0,
      readToday: false,
      graceActive: false,
    });
  });

  it('Sunday morning after a Thu–Sat streak: streak stays alive on grace (does not reset at week start)', () => {
    // 2026-11-29 is a Sunday; the last read was Saturday 2026-11-28.
    expect(computeStreakStatus(['2026-11-26', '2026-11-27', '2026-11-28'], '2026-11-29')).toEqual({
      currentStreak: 3,
      readToday: false,
      graceActive: true,
    });
  });

  it('read today: grace is off and today extends the streak', () => {
    expect(
      computeStreakStatus(['2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29'], '2026-11-29')
    ).toEqual({ currentStreak: 4, readToday: true, graceActive: false });
  });

  it('read today after a gap: streak 1, no grace', () => {
    expect(computeStreakStatus(['2026-11-20', '2026-11-29'], '2026-11-29')).toEqual({
      currentStreak: 1,
      readToday: true,
      graceActive: false,
    });
  });

  it('last read two days ago: grace exhausted, streak 0', () => {
    expect(computeStreakStatus(['2026-11-26', '2026-11-27'], '2026-11-29')).toEqual({
      currentStreak: 0,
      readToday: false,
      graceActive: false,
    });
  });

  it('grace crosses month and year boundaries', () => {
    expect(computeStreakStatus(['2026-11-30'], '2026-12-01')).toEqual({
      currentStreak: 1,
      readToday: false,
      graceActive: true,
    });
    expect(computeStreakStatus(['2026-12-30', '2026-12-31'], '2027-01-01')).toEqual({
      currentStreak: 2,
      readToday: false,
      graceActive: true,
    });
  });
});

describe('consecutiveReadingDaysMetric.handler — UTC→Brazil day bucketing (L3 / Stage B5)', () => {
  /** Fake transaction exposing only what the handler touches: `readPost.findMany`. */
  function fakeTx(readTimestamps: string[]) {
    const findMany = vi.fn(async () => readTimestamps.map((iso) => ({ createdAt: new Date(iso) })));
    return { tx: { readPost: { findMany } } as unknown as Tx, findMany };
  }

  async function streakFor(readTimestamps: string[], now: string): Promise<number> {
    vi.setSystemTime(new Date(now));
    const { tx } = fakeTx(readTimestamps);
    return consecutiveReadingDaysMetric.handler({ userId: 'user-1', params: null, tx });
  }

  beforeEach(() => {
    // Only Date is faked; the handler is async but does not rely on timers.
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is registered under the documented metric key', () => {
    expect(consecutiveReadingDaysMetric.key).toBe('consecutive_reading_days');
  });

  it('queries only the given user and selects just createdAt', async () => {
    vi.setSystemTime(new Date('2026-11-20T12:00:00.000Z'));
    const { tx, findMany } = fakeTx([]);

    const result = await consecutiveReadingDaysMetric.handler({ userId: 'user-42', params: null, tx });

    expect(result).toBe(0);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({ where: { userId: 'user-42' }, select: { createdAt: true } });
  });

  it('02:59:59Z and 03:00:00Z land on two different BR days → streak of 2 (a UTC bucketing would give 1)', async () => {
    // 2026-11-19 23:59:59 BRT and 2026-11-20 00:00:00 BRT; "now" is midday on BR 2026-11-20.
    const streak = await streakFor(
      ['2026-11-20T02:59:59.000Z', '2026-11-20T03:00:00.000Z'],
      '2026-11-20T15:00:00.000Z'
    );
    expect(streak).toBe(2);
  });

  it('a read at 01:00Z counts for the previous BR day, which changes the streak anchor', async () => {
    // BR today = 2026-11-20. The read at 2026-11-20T01:00Z is BR 2026-11-19 (21:00 BRT), so BR days are {18, 19}:
    // yesterday anchors the streak (1-day grace) and the 18th chains onto it → 2.
    // A UTC bucketing would see {18, 20}: anchored on today but with a hole on the 19th → 1.
    const streak = await streakFor(
      ['2026-11-18T15:00:00.000Z', '2026-11-20T01:00:00.000Z'],
      '2026-11-20T15:00:00.000Z'
    );
    expect(streak).toBe(2);
  });

  it('a read just after UTC midnight but before BR midnight is still "today" for a user at 23:30 BRT', async () => {
    // now = 2026-11-21T02:30Z = BR 2026-11-20 23:30. Reads: BR 19th (noon UTC) and BR 20th (21 Nov 01:00Z).
    // BR days {19, 20} with today=20 → streak 2. UTC days would be {19, 21} → anchor falls back to 19 → streak 1.
    const streak = await streakFor(
      ['2026-11-19T12:00:00.000Z', '2026-11-21T01:00:00.000Z'],
      '2026-11-21T02:30:00.000Z'
    );
    expect(streak).toBe(2);
  });

  it('boundary decides whether the grace day is still alive: 02:59:59Z → 2 days ago (0), 03:00:00Z → yesterday (1)', async () => {
    const now = '2026-11-21T15:00:00.000Z'; // BR 2026-11-21

    // BR 2026-11-19 is two days ago → grace exhausted.
    expect(await streakFor(['2026-11-20T02:59:59.000Z'], now)).toBe(0);
    // BR 2026-11-20 is yesterday → grace anchor.
    expect(await streakFor(['2026-11-20T03:00:00.000Z'], now)).toBe(1);
  });

  it('"today" is also evaluated on the BR calendar: at 02:59Z the BR day has not rolled over yet', async () => {
    // Read on BR 2026-11-19 (12:00Z). At 2026-11-20T02:59Z BR is still the 19th → the read is TODAY; streak 1.
    // At 03:00Z BR flips to the 20th → the read is YESTERDAY (grace) → still 1; one more day later → 0.
    const reads = ['2026-11-19T12:00:00.000Z'];
    expect(await streakFor(reads, '2026-11-20T02:59:59.000Z')).toBe(1);
    expect(await streakFor(reads, '2026-11-20T03:00:00.000Z')).toBe(1);
    expect(await streakFor(reads, '2026-11-21T02:59:59.000Z')).toBe(1); // BR 20th → yesterday is the 19th
    expect(await streakFor(reads, '2026-11-21T03:00:00.000Z')).toBe(0); // BR 21st → 19th is 2 days ago
  });

  it('several reads inside one BR day (03:00:00Z → next day 02:59:59Z) count as a single day', async () => {
    const streak = await streakFor(
      [
        '2026-11-20T03:00:00.000Z',
        '2026-11-20T18:00:00.000Z',
        '2026-11-21T02:59:59.000Z', // still BR 20th
      ],
      '2026-11-20T20:00:00.000Z'
    );
    expect(streak).toBe(1);
  });

  it('builds a multi-day streak from reads spread across the UTC/BR offset', async () => {
    // BR days: 17th (late evening → next UTC day), 18th, 19th (just after BR midnight).
    const streak = await streakFor(
      ['2026-11-18T01:30:00.000Z', '2026-11-18T14:00:00.000Z', '2026-11-19T03:00:00.000Z'],
      '2026-11-19T20:00:00.000Z'
    );
    expect(streak).toBe(3);
  });
});
