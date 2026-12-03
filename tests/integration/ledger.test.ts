/**
 * GET /user/me/ledger — user-facing XP/Moedas statement (P1-09).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import { getTestApp } from '../helpers/app';
import { bearerFor, seedUser, TEST_UIDS } from '../helpers/seed';
import { disconnectPrisma, resetAppTables } from '../helpers/db';

describe('GET /user/me/ledger (P1-09)', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  async function ledgerAs(
    user: { firebaseUid: string; email: string },
    query: Record<string, string | number> = {}
  ) {
    return request(app)
      .get('/user/me/ledger')
      .query(query)
      .set('Authorization', bearerFor(user.firebaseUid, user.email));
  }

  async function seedLedgerRows(
    userId: string,
    rows: Array<{
      source: string;
      reason?: string;
      xpDelta?: number;
      coinsDelta?: number;
      createdAt: Date;
    }>
  ) {
    await prisma.rewardLedger.createMany({
      data: rows.map((r) => ({
        userId,
        source: r.source,
        reason: r.reason ?? 'granted',
        xpDelta: r.xpDelta ?? 0,
        coinsDelta: r.coinsDelta ?? 0,
        createdAt: r.createdAt,
      })),
    });
  }

  it('returns 401 for anonymous and invalid bearer', async () => {
    expect((await request(app).get('/user/me/ledger')).status).toBe(401);
    expect(
      (await request(app).get('/user/me/ledger').set('Authorization', 'Bearer invalid')).status
    ).toBe(401);
  });

  it('never returns another user\'s ledger rows (strict isolation)', async () => {
    const userA = await seedUser({ firebaseUid: TEST_UIDS.user });
    const userB = await seedUser({ firebaseUid: TEST_UIDS.user2, email: 'b@test.local' });
    const sameInstant = new Date('2026-12-01T12:00:00.000Z');
    await seedLedgerRows(userA.id, [
      { source: 'READ_XP:1', xpDelta: 10, createdAt: sameInstant },
    ]);
    await seedLedgerRows(userB.id, [
      { source: 'READ_XP:99', xpDelta: 10, createdAt: sameInstant },
      { source: 'MISSION:m-b', coinsDelta: 50, createdAt: new Date('2026-12-01T13:00:00.000Z') },
    ]);

    const res = await ledgerAs(userA);
    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(1);
    expect(res.body.data.items[0].source).toBe('READ_XP:1');
    expect(res.body.data.items.every((i: { source: string }) => !i.source.includes('99'))).toBe(
      true
    );
  });

  it('paginates deterministically across tied createdAt with zero duplicates or gaps', async () => {
    const user = await seedUser();
    const sameInstant = new Date('2026-12-01T12:00:00.000Z');
    await seedLedgerRows(
      user.id,
      Array.from({ length: 7 }, (_, i) => ({
        source: `READ_XP:${i}`,
        xpDelta: 1,
        createdAt: sameInstant,
      }))
    );

    const expectedOrder = (
      await prisma.rewardLedger.findMany({
        where: { userId: user.id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      })
    ).map((r) => r.id);

    const seen: string[] = [];
    let cursor: string | undefined;
    const sizes: number[] = [];
    for (let guard = 0; guard < 10; guard++) {
      const res = await ledgerAs(user, { limit: 3, ...(cursor ? { cursor } : {}) });
      expect(res.status).toBe(200);
      const page = res.body.data.items as Array<{ id: string }>;
      sizes.push(page.length);
      seen.push(...page.map((r) => r.id));
      cursor = res.body.data.nextCursor ?? undefined;
      if (!cursor) break;
    }

    expect(seen).toEqual(expectedOrder);
    expect(new Set(seen).size).toBe(7);
    expect(sizes).toEqual([3, 3, 1]);
  });

  it('clamps limit to 1..50 with safe defaults (never 500)', async () => {
    const user = await seedUser();
    await seedLedgerRows(
      user.id,
      Array.from({ length: 60 }, (_, i) => ({
        source: `T:${i}`,
        xpDelta: 1,
        createdAt: new Date(Date.UTC(2026, 11, 1, 12, 0, i)),
      }))
    );

    const dflt = await ledgerAs(user);
    expect(dflt.status).toBe(200);
    expect(dflt.body.data.items).toHaveLength(20);

    for (const raw of [0, -5, 'abc', '']) {
      const res = await ledgerAs(user, { limit: raw as never });
      expect(res.status).toBe(200);
      // 0 / -5 → clamp to 1; abc / '' → default 20
      if (raw === 0 || raw === -5) {
        expect(res.body.data.items).toHaveLength(1);
      } else {
        expect(res.body.data.items).toHaveLength(20);
      }
    }

    const huge = await ledgerAs(user, { limit: 100 });
    expect(huge.status).toBe(200);
    expect(huge.body.data.items).toHaveLength(50);

    const fiveHundred = await ledgerAs(user, { limit: 500 });
    expect(fiveHundred.body.data.items).toHaveLength(50);
  });

  it('maps human pt-BR labels for common sources', async () => {
    const user = await seedUser();
    const t0 = new Date('2026-12-01T10:00:00.000Z');
    await seedLedgerRows(user.id, [
      { source: 'READ_XP:10', xpDelta: 10, createdAt: new Date(t0.getTime() + 6000) },
      { source: 'COMMENT_XP:c1', xpDelta: 1, createdAt: new Date(t0.getTime() + 5000) },
      {
        source: 'MISSION:m1',
        reason: 'granted',
        coinsDelta: 50,
        createdAt: new Date(t0.getTime() + 4000),
      },
      {
        source: 'MISSION:m1',
        reason: 'revoked',
        coinsDelta: -50,
        xpDelta: -5,
        createdAt: new Date(t0.getTime() + 3000),
      },
      { source: 'LEVEL_UP:2', xpDelta: 20, coinsDelta: 10, createdAt: new Date(t0.getTime() + 2000) },
      {
        source: 'QR_SCAN:qr1:2026-12-01',
        xpDelta: 30,
        coinsDelta: 5,
        createdAt: new Date(t0.getTime() + 1000),
      },
      {
        source: 'EXPERIENCE_COMMENT_XP:ec1',
        xpDelta: 1,
        createdAt: t0,
      },
    ]);

    const res = await ledgerAs(user, { limit: 20 });
    expect(res.status).toBe(200);
    const labels = (res.body.data.items as Array<{ label: string }>).map((i) => i.label);
    expect(labels).toEqual([
      'Leitura de matéria',
      'Comentário em matéria',
      'Missão concluída',
      'Missão revertida',
      'Subiu para o Nível 2',
      'Check-in por QR code',
      'Comentário em experiência',
    ]);
  });

  it('sets Cache-Control private, no-store and Vary: Authorization, with zero DB writes', async () => {
    const user = await seedUser();
    await seedLedgerRows(user.id, [
      { source: 'READ_XP:1', xpDelta: 10, createdAt: new Date('2026-12-01T12:00:00.000Z') },
    ]);
    const beforeUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    const beforeCount = await prisma.rewardLedger.count({ where: { userId: user.id } });

    const res = await ledgerAs(user);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['vary']).toMatch(/Authorization/i);
    expect(await prisma.rewardLedger.count({ where: { userId: user.id } })).toBe(beforeCount);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).toEqual(beforeUser);
    expect(await prisma.userMission.count({ where: { userId: user.id } })).toBe(0);
  });
});
