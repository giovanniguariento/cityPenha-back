import { prisma } from '../../src/lib/prisma';
import { postFolderService } from '../../src/services/postFolder.service';

export const TEST_UIDS = {
  user: 'firebase-user-1',
  user2: 'firebase-user-2',
  admin: 'firebase-admin-1',
  unregistered: 'firebase-unregistered-1',
} as const;

export function bearerFor(uid: string, email?: string): string {
  return email ? `Bearer ${uid}:${email}` : `Bearer ${uid}`;
}

export async function seedUser(opts?: {
  firebaseUid?: string;
  email?: string;
  name?: string;
  withSystemFolders?: boolean;
}) {
  const firebaseUid = opts?.firebaseUid ?? TEST_UIDS.user;
  const email = opts?.email ?? `${firebaseUid}@test.local`;
  const name = opts?.name ?? 'Test User';

  const user = await prisma.user.create({
    data: {
      firebaseUid,
      email,
      name,
      xp: 0,
      coins: 0,
    },
  });

  if (opts?.withSystemFolders !== false) {
    await postFolderService.ensureSystemFoldersForUser(user.id);
  }

  return user;
}

export async function seedAdminUser() {
  return seedUser({
    firebaseUid: TEST_UIDS.admin,
    email: 'admin@test.local',
    name: 'Admin User',
  });
}

export async function seedMission(opts: {
  key: string;
  title?: string;
  metricKey: string;
  target: number;
  coinReward?: number;
  xpReward?: number;
  isReversible?: boolean;
  isActive?: boolean;
  metricParams?: Record<string, unknown> | null;
}) {
  return prisma.mission.create({
    data: {
      key: opts.key,
      title: opts.title ?? opts.key,
      metricKey: opts.metricKey,
      target: opts.target,
      coinReward: opts.coinReward ?? 10,
      xpReward: opts.xpReward ?? 20,
      isReversible: opts.isReversible ?? false,
      isActive: opts.isActive ?? true,
      ...(opts.metricParams !== undefined
        ? { metricParams: opts.metricParams as never }
        : {}),
    },
  });
}

export async function seedPublishedExperience(
  creatorId: string,
  opts?: {
    slug?: string;
    title?: string;
    status?: string;
    xpReward?: number;
  }
) {
  const startsAt = new Date('2026-12-01T15:00:00.000Z');
  return prisma.experience.create({
    data: {
      slug: opts?.slug ?? 'festa-na-praca',
      title: opts?.title ?? 'Festa na Praça',
      description: 'Evento cultural na praça central.',
      coverUrl: 'https://example.com/experience-cover.jpg',
      venue: 'Praça Central',
      address: 'Centro, Penha',
      startsAt,
      endsAt: null,
      timeLabel: '12h',
      conditionLabel: null,
      tags: ['cultura'],
      status: opts?.status ?? 'published',
      createdByUserId: creatorId,
      xpReward: opts?.xpReward ?? 50,
      featured: false,
      isAd: false,
    },
  });
}

export async function seedQrCode(opts: {
  experienceId: string;
  label?: string;
  code?: string;
  xpReward?: number;
  coinReward?: number;
  expiresAt?: Date;
  revokedAt?: Date | null;
  createdByUserId?: string | null;
}) {
  return prisma.qrCode.create({
    data: {
      code: opts.code ?? `qr${Math.random().toString(16).slice(2, 14)}${Date.now().toString(16)}`,
      label: opts.label ?? 'QR do evento',
      experienceId: opts.experienceId,
      xpReward: opts.xpReward ?? 50,
      coinReward: opts.coinReward ?? 0,
      expiresAt: opts.expiresAt ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      revokedAt: opts.revokedAt ?? null,
      ...(opts.createdByUserId ? { createdByUserId: opts.createdByUserId } : {}),
    },
  });
}
