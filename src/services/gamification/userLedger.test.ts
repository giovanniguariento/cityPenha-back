import { describe, expect, it } from 'vitest';
import { labelForLedgerEntry, parseUserLedgerLimit } from './userLedger';

describe('parseUserLedgerLimit (P1-09)', () => {
  it('defaults to 20 for missing, empty, or non-numeric values', () => {
    expect(parseUserLedgerLimit(undefined)).toBe(20);
    expect(parseUserLedgerLimit(null)).toBe(20);
    expect(parseUserLedgerLimit('')).toBe(20);
    expect(parseUserLedgerLimit('abc')).toBe(20);
    expect(parseUserLedgerLimit('NaN')).toBe(20);
  });

  it('clamps to 1..50 and never returns 500', () => {
    expect(parseUserLedgerLimit(0)).toBe(1);
    expect(parseUserLedgerLimit(-5)).toBe(1);
    expect(parseUserLedgerLimit(1)).toBe(1);
    expect(parseUserLedgerLimit(20)).toBe(20);
    expect(parseUserLedgerLimit(50)).toBe(50);
    expect(parseUserLedgerLimit(100)).toBe(50);
    expect(parseUserLedgerLimit(500)).toBe(50);
    expect(parseUserLedgerLimit(100000)).toBe(50);
  });
});

describe('labelForLedgerEntry (P1-09)', () => {
  it('maps read / comment / experience comment sources', () => {
    expect(labelForLedgerEntry('READ_XP:42', 'granted')).toBe('Leitura de matéria');
    expect(labelForLedgerEntry('POST_READ:42', 'granted')).toBe('Leitura de matéria');
    expect(labelForLedgerEntry('COMMENT_XP:c1', 'granted')).toBe('Comentário em matéria');
    expect(labelForLedgerEntry('COMMENT:c1', 'granted')).toBe('Comentário em matéria');
    expect(labelForLedgerEntry('EXPERIENCE_COMMENT_XP:e1', 'granted')).toBe(
      'Comentário em experiência'
    );
  });

  it('maps mission granted vs revoked', () => {
    expect(labelForLedgerEntry('MISSION:m1', 'granted')).toBe('Missão concluída');
    expect(labelForLedgerEntry('MISSION:m1', 'revoked')).toBe('Missão revertida');
  });

  it('maps level-up and QR scan', () => {
    expect(labelForLedgerEntry('LEVEL_UP:3', 'granted')).toBe('Subiu para o Nível 3');
    expect(labelForLedgerEntry('QR_SCAN:qr1:2026-12-01', 'granted')).toBe('Check-in por QR code');
  });

  it('uses a safe fallback for unknown sources', () => {
    expect(labelForLedgerEntry('UNKNOWN_THING:1', 'granted')).toBe('Movimentação de recompensa');
    expect(labelForLedgerEntry('UNKNOWN_THING:1', 'revoked')).toBe('Movimentação revertida');
  });
});
