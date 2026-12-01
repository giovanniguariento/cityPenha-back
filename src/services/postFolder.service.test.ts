import { beforeEach, describe, expect, it, vi } from 'vitest';

const { postFolder } = vi.hoisted(() => ({
  postFolder: {
    findMany: vi.fn(),
    create: vi.fn(),
    findFirst: vi.fn(),
    findFirstOrThrow: vi.fn(),
    delete: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('../lib/prisma', () => ({
  prisma: {
    postFolder,
    favorite: {
      findMany: vi.fn(),
      groupBy: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
      count: vi.fn(),
    },
  },
}));

import { PostFolderService } from './postFolder.service';

describe('PostFolderService — reserved names + trimming (M4)', () => {
  const service = new PostFolderService();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects reserved names curtidas/Salvos case-insensitively before any write', async () => {
    const reserved = ['curtidas', 'CURTIDAS', 'Salvos', 'salvos', ' SALVOS '];
    for (const name of reserved) {
      await expect(service.createCustomFolder('user-1', name)).rejects.toThrow(
        /Reserved folder name/i
      );
    }
    expect(postFolder.create).not.toHaveBeenCalled();
    expect(postFolder.findMany).not.toHaveBeenCalled();
  });

  it('allows a non-reserved custom name and persists trimmed value', async () => {
    postFolder.findMany.mockResolvedValue([
      { internalKey: 'likes' },
      { internalKey: 'default_saved' },
    ]);
    postFolder.create.mockResolvedValue({
      id: 'folder-1',
      userId: 'user-1',
      name: 'Viagens',
      internalKey: null,
    });

    const created = await service.createCustomFolder('user-1', '  Viagens  ');
    expect(created.name).toBe('Viagens');
    expect(postFolder.create).toHaveBeenCalledWith({
      data: {
        userId: 'user-1',
        name: 'Viagens',
        internalKey: null,
      },
    });
  });
});
