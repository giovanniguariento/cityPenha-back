import { describe, expect, it, vi } from 'vitest';
import { applyReward, getNetLedgerForSource } from './rewardLedger';
import type { Tx } from '../types';

function mockTx(ledgerRows: Array<{ coinsDelta: number; xpDelta: number; reason: string }> = []) {
  return {
    user: {
      update: vi.fn(async () => ({})),
    },
    rewardLedger: {
      create: vi.fn(async () => ({})),
      findMany: vi.fn(async () => ledgerRows),
    },
  } as unknown as Tx;
}

describe('applyReward', () => {
  it('returns null when both deltas are zero (no-op)', async () => {
    const tx = mockTx();
    const result = await applyReward({
      userId: 'u1',
      source: 'READ_XP:1',
      reason: 'granted',
      coinsDelta: 0,
      xpDelta: 0,
      tx,
    });
    expect(result).toBeNull();
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('increments user XP/coins and writes ledger', async () => {
    const tx = mockTx();
    const result = await applyReward({
      userId: 'u1',
      source: 'READ_XP:42',
      reason: 'granted',
      coinsDelta: 0,
      xpDelta: 10,
      meta: { wordpressPostId: 42 },
      tx,
    });
    expect(result).toEqual({
      source: 'READ_XP:42',
      reason: 'granted',
      coinsDelta: 0,
      xpDelta: 10,
    });
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { xp: { increment: 10 }, coins: { increment: 0 } },
    });
    expect(tx.rewardLedger.create).toHaveBeenCalledOnce();
  });
});

describe('getNetLedgerForSource', () => {
  it('sums deltas for idempotency checks', async () => {
    const tx = mockTx([
      { coinsDelta: 0, xpDelta: 10, reason: 'granted' },
      { coinsDelta: 0, xpDelta: -10, reason: 'revoked' },
    ]);
    const net = await getNetLedgerForSource(tx, 'u1', 'READ_XP:1');
    expect(net).toEqual({ coins: 0, xp: 0, count: 2 });
  });
});
