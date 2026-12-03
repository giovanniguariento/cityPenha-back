import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import request from 'supertest';
import { prisma } from '../../src/lib/prisma';
import adminRouter from '../../src/routes/admin.routes';
import { wordpressService } from '../../src/services/wordpress.service';
import { getTestApp } from '../helpers/app';
import { disconnectPrisma, resetAppTables } from '../helpers/db';
import {
  bearerFor,
  seedAdminUser,
  seedMission,
  seedPublishedExperience,
  seedQrCode,
  seedUser,
  TEST_UIDS,
} from '../helpers/seed';
import { restoreWordpressMocks } from '../helpers/wordpressMock';

describe('admin authorization', () => {
  const app = getTestApp();

  beforeEach(async () => {
    await resetAppTables();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('returns 401 without auth', async () => {
    const res = await request(app).get('/admin/metrics');
    expect(res.status).toBe(401);
  });

  it('returns 403 for registered non-admin UID', async () => {
    const user = await seedUser({ firebaseUid: TEST_UIDS.user });
    const res = await request(app)
      .get('/admin/metrics')
      .set('Authorization', bearerFor(user.firebaseUid, user.email));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN');
    expect(res.body.message).toMatch(/Admin role required/i);
  });

  it('allows UID listed in ADMIN_FIREBASE_UIDS', async () => {
    const admin = await seedAdminUser();
    const res = await request(app)
      .get('/admin/metrics')
      .set('Authorization', bearerFor(admin.firebaseUid, admin.email));
    expect(res.status).toBe(200);
    expect(res.body.data).toBeDefined();
  });
});

/**
 * H8 — complete `/admin/*` authorization sweep.
 *
 * Every route registered in `src/routes/admin.routes.ts` must answer 401 anonymously and 403 to a
 * registered non-admin, and rejected mutating calls must have zero side effects (DB + WordPress).
 */
type HttpMethod = 'get' | 'post' | 'patch' | 'put' | 'delete';

interface AdminRoute {
  method: HttpMethod;
  /** Express pattern exactly as registered (relative to the `/admin` mount). */
  pattern: string;
  /** Body that would be *valid* if the guard were missing, so a bypass is observable. */
  body?: Record<string, unknown>;
}

const MUTATING: ReadonlySet<HttpMethod> = new Set(['post', 'patch', 'put', 'delete']);

const ADMIN_ROUTES: AdminRoute[] = [
  // Metrics
  { method: 'get', pattern: '/metrics' },
  // Missions
  { method: 'get', pattern: '/missions' },
  {
    method: 'post',
    pattern: '/missions',
    body: { key: 'sweep_new_mission', title: 'Sweep', metricKey: 'total_reads', target: 1 },
  },
  { method: 'get', pattern: '/missions/:id' },
  { method: 'patch', pattern: '/missions/:id', body: { title: 'Hijacked' } },
  { method: 'delete', pattern: '/missions/:id' },
  { method: 'post', pattern: '/missions/:id/preview', body: { userId: 'victim' } },
  // Badges
  { method: 'get', pattern: '/badges' },
  {
    method: 'post',
    pattern: '/badges',
    body: { key: 'sweep_new_badge', title: 'Sweep', metricKey: 'total_reads', threshold: 1 },
  },
  { method: 'get', pattern: '/badges/:id' },
  { method: 'patch', pattern: '/badges/:id', body: { title: 'Hijacked' } },
  { method: 'delete', pattern: '/badges/:id' },
  // Levels
  { method: 'get', pattern: '/levels' },
  { method: 'post', pattern: '/levels', body: { levelNumber: 99, minXp: 1 } },
  { method: 'get', pattern: '/levels/:id' },
  { method: 'patch', pattern: '/levels/:id', body: { title: 'Hijacked' } },
  { method: 'delete', pattern: '/levels/:id' },
  // Recompute
  { method: 'post', pattern: '/recompute/:userId' },
  // WordPress access + creator permission toggles
  { method: 'get', pattern: '/users/wordpress-access' },
  { method: 'get', pattern: '/users/:userId/wordpress-access' },
  { method: 'post', pattern: '/users/:userId/wordpress-access/provision', body: { force: true } },
  { method: 'patch', pattern: '/users/:userId/can-create-posts', body: { enabled: true } },
  { method: 'patch', pattern: '/users/:userId/can-create-experiences', body: { enabled: true } },
  { method: 'patch', pattern: '/users/:userId/can-create-qr-codes', body: { enabled: true } },
  // Reward ledger
  { method: 'get', pattern: '/users/:userId/ledger' },
  // QR codes
  { method: 'get', pattern: '/qr-codes' },
  {
    method: 'post',
    pattern: '/qr-codes',
    body: {
      experienceId: 'exp',
      label: 'Sweep QR',
      xpReward: 10,
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
  },
  { method: 'get', pattern: '/qr-codes/:id' },
  { method: 'patch', pattern: '/qr-codes/:id', body: { label: 'Hijacked', xpReward: 9999 } },
  { method: 'delete', pattern: '/qr-codes/:id' },
];

/** Routes actually registered on the router (reads Express's own stack). */
function registeredAdminRoutes(): string[] {
  const stack = (adminRouter as unknown as {
    stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
  }).stack;
  const out: string[] = [];
  for (const layer of stack) {
    if (!layer.route) continue;
    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (enabled) out.push(`${method.toUpperCase()} ${layer.route.path}`);
    }
  }
  return out.sort();
}

describe('admin route sweep (H8)', () => {
  const app = getTestApp();

  let fetchSpy: MockInstance;
  let wpSpies: Array<[string, MockInstance]> = [];
  let ids: { mission: string; badge: string; level: string; qr: string; user: string };

  /** Deterministic dump of every table an admin route can write to. */
  async function dbSnapshot(): Promise<string> {
    const [
      users,
      missions,
      badges,
      levels,
      qrCodes,
      qrScans,
      ledger,
      userMissions,
      userBadges,
      experiences,
    ] = await prisma.$transaction([
      prisma.user.findMany({ orderBy: { id: 'asc' } }),
      prisma.mission.findMany({ orderBy: { id: 'asc' } }),
      prisma.badge.findMany({ orderBy: { id: 'asc' } }),
      prisma.level.findMany({ orderBy: { id: 'asc' } }),
      prisma.qrCode.findMany({ orderBy: { id: 'asc' } }),
      prisma.qrCodeScan.findMany({ orderBy: { id: 'asc' } }),
      prisma.rewardLedger.findMany({ orderBy: { id: 'asc' } }),
      prisma.userMission.findMany({ orderBy: { id: 'asc' } }),
      prisma.userBadge.findMany({ orderBy: { id: 'asc' } }),
      prisma.experience.findMany({ orderBy: { id: 'asc' } }),
    ]);
    return JSON.stringify(
      { users, missions, badges, levels, qrCodes, qrScans, ledger, userMissions, userBadges, experiences },
      (_k, v) => (typeof v === 'bigint' ? v.toString() : v)
    );
  }

  function resolvePath(pattern: string): string {
    const id = pattern.startsWith('/missions')
      ? ids.mission
      : pattern.startsWith('/badges')
        ? ids.badge
        : pattern.startsWith('/levels')
          ? ids.level
          : ids.qr;
    return `/admin${pattern.replace(':userId', ids.user).replace(':id', id)}`;
  }

  function send(route: AdminRoute) {
    const req = request(app)[route.method](resolvePath(route.pattern));
    return route.body ? req.send(route.body) : req;
  }

  function expectNoWordpressCalls() {
    expect(fetchSpy, 'global fetch (WordPress REST) must not be called').not.toHaveBeenCalled();
    for (const [name, spy] of wpSpies) {
      expect(spy, `wordpressService.${name} must not be called`).not.toHaveBeenCalled();
    }
  }

  beforeEach(async () => {
    await resetAppTables();

    // Victim = the registered non-admin we later authenticate as. Linked to WordPress so that a
    // bypassed provision/toggle would have real work (and WP calls) to do.
    const user = await seedUser({ firebaseUid: TEST_UIDS.user });
    await prisma.user.update({
      where: { id: user.id },
      data: { wordpressId: 7001, wordpressUsername: 'victim_wp' },
    });
    const mission = await seedMission({ key: 'sweep_mission', metricKey: 'total_reads', target: 5 });
    const badge = await prisma.badge.create({
      data: { key: 'sweep_badge', title: 'Sweep badge', metricKey: 'total_reads', threshold: 3 },
    });
    const level = await prisma.level.create({ data: { levelNumber: 2, minXp: 100, title: 'L2' } });
    const exp = await seedPublishedExperience(user.id);
    const qr = await seedQrCode({ experienceId: exp.id });
    ids = { mission: mission.id, badge: badge.id, level: level.id, qr: qr.id, user: user.id };

    fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected WP fetch'));
    const proto = Object.getPrototypeOf(wordpressService) as Record<string, unknown>;
    wpSpies = Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor' && typeof proto[name] === 'function')
      .map((name) => [
        name,
        vi
          .spyOn(wordpressService as never, name as never)
          .mockRejectedValue(new Error(`unexpected wordpressService.${name}`) as never) as MockInstance,
      ]);
  });

  afterEach(() => {
    restoreWordpressMocks();
  });

  afterAll(async () => {
    await disconnectPrisma();
  });

  it('table covers every route registered in admin.routes.ts (no more, no less)', () => {
    const tested = ADMIN_ROUTES.map((r) => `${r.method.toUpperCase()} ${r.pattern}`).sort();
    expect(tested).toEqual(registeredAdminRoutes());
  });

  it('exercises a non-trivial set of mutating routes', () => {
    expect(ADMIN_ROUTES.filter((r) => MUTATING.has(r.method)).length).toBeGreaterThanOrEqual(15);
  });

  it.each(ADMIN_ROUTES)('$method /admin$pattern → 401 without Authorization', async (route) => {
    const before = await dbSnapshot();
    const res = await send(route);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('UNAUTHORIZED');
    expect(await dbSnapshot()).toBe(before);
    expectNoWordpressCalls();
  });

  it.each(ADMIN_ROUTES)(
    '$method /admin$pattern → 401 for a valid token of an unregistered user',
    async (route) => {
      const before = await dbSnapshot();
      const res = await send(route).set('Authorization', bearerFor(TEST_UIDS.unregistered));
      expect(res.status).toBe(401);
      expect(await dbSnapshot()).toBe(before);
      expectNoWordpressCalls();
    }
  );

  it.each(ADMIN_ROUTES)('$method /admin$pattern → 403 for a registered non-admin', async (route) => {
    const before = await dbSnapshot();
    const res = await send(route).set('Authorization', bearerFor(TEST_UIDS.user));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN');
    expect(res.body.message).toMatch(/Admin role required/i);
    expect(await dbSnapshot()).toBe(before);
    expectNoWordpressCalls();
  });

  it('403 holds for a non-admin who already holds creator permissions', async () => {
    await prisma.user.update({
      where: { id: ids.user },
      data: { canCreatePosts: true, canCreateExperiences: true },
    });
    const before = await dbSnapshot();
    for (const route of ADMIN_ROUTES.filter((r) => MUTATING.has(r.method))) {
      const res = await send(route).set('Authorization', bearerFor(TEST_UIDS.user));
      expect(res.status, `${route.method} ${route.pattern}`).toBe(403);
    }
    expect(await dbSnapshot()).toBe(before);
    expectNoWordpressCalls();
  });

  it('control: the snapshot detects a real mutation when an admin calls the same route', async () => {
    const admin = await seedAdminUser();
    const before = await dbSnapshot();
    const res = await request(app)
      .patch(`/admin/users/${ids.user}/can-create-posts`)
      .set('Authorization', bearerFor(admin.firebaseUid, admin.email))
      .send({ enabled: true });
    expect(res.status).toBe(200);
    expect(await dbSnapshot()).not.toBe(before);
    const target = await prisma.user.findUniqueOrThrow({ where: { id: ids.user } });
    expect(target.canCreatePosts).toBe(true);
  });
});
