import { describe, expect, it, vi } from 'vitest';
import { defaultCriteriaFor, evaluateCriteria } from './evaluator';
import type { MetricCache } from '../metrics/registry';

function cacheWith(values: Record<string, number>): MetricCache {
  return {
    get: vi.fn(async (metric: string) => values[metric] ?? 0),
  } as unknown as MetricCache;
}

describe('evaluateCriteria', () => {
  it('evaluates a metric leaf with >=', async () => {
    const result = await evaluateCriteria(
      { metric: 'total_reads', op: '>=', value: 10 },
      cacheWith({ total_reads: 10 })
    );
    expect(result.ok).toBe(true);
    expect(result.observed.total_reads).toBe(10);
  });

  it('fails when metric is below threshold', async () => {
    const result = await evaluateCriteria(
      { metric: 'total_reads', op: '>=', value: 10 },
      cacheWith({ total_reads: 9 })
    );
    expect(result.ok).toBe(false);
  });

  it('requires all children in an all-node', async () => {
    const result = await evaluateCriteria(
      {
        all: [
          { metric: 'total_reads', op: '>=', value: 5 },
          { metric: 'total_likes', op: '>=', value: 2 },
        ],
      },
      cacheWith({ total_reads: 5, total_likes: 1 })
    );
    expect(result.ok).toBe(false);
  });

  it('passes any-node when one child matches', async () => {
    const result = await evaluateCriteria(
      {
        any: [
          { metric: 'total_reads', op: '>=', value: 100 },
          { metric: 'total_likes', op: '==', value: 3 },
        ],
      },
      cacheWith({ total_reads: 0, total_likes: 3 })
    );
    expect(result.ok).toBe(true);
  });

  it('supports comparison operators', async () => {
    const cache = cacheWith({ n: 5 });
    expect((await evaluateCriteria({ metric: 'n', op: '>', value: 4 }, cache)).ok).toBe(true);
    expect((await evaluateCriteria({ metric: 'n', op: '<', value: 5 }, cache)).ok).toBe(false);
    expect((await evaluateCriteria({ metric: 'n', op: '!=', value: 4 }, cache)).ok).toBe(true);
    expect((await evaluateCriteria({ metric: 'n', op: '<=', value: 5 }, cache)).ok).toBe(true);
  });
});

describe('defaultCriteriaFor', () => {
  it('builds a primary metric >= target leaf', () => {
    expect(defaultCriteriaFor('total_reads', 10, null)).toEqual({
      metric: 'total_reads',
      params: null,
      op: '>=',
      value: 10,
    });
  });
});
