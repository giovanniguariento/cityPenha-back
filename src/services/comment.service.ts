import { prisma } from '../lib/prisma';
import { formatPublishedRelativePtBr } from '../helpers/relativeTimePt.helper';
import { notFound } from '../lib/httpErrors';
import type { CommentView, FeedItem } from '../types';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_CONTENT_LENGTH = 2000;

/** Normalizes a user-supplied page size: NaN/non-numeric → default, otherwise clamped to 1..MAX_LIMIT. */
export function normalizeLimit(limit?: number): number {
  if (typeof limit !== 'number' || Number.isNaN(limit)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT);
}

export interface ListOptions {
  cursor?: string;
  limit?: number;
}

export interface ListResult {
  comments: CommentView[];
  nextCursor: string | null;
}

function toView(
  comment: {
    id: string;
    content: string;
    createdAt: Date;
    user: { id: string; name: string; nickname: string | null; photoUrl: string | null };
    _count: { likes: number; replies: number };
  },
  viewerId?: string,
  likedIds?: Set<string>
): CommentView {
  const liked = viewerId != null && likedIds != null ? likedIds.has(comment.id) : undefined;
  return {
    id: comment.id,
    content: comment.content,
    author: {
      id: comment.user.id,
      name: comment.user.nickname?.trim() || comment.user.name,
      avatarUrl: comment.user.photoUrl,
    },
    createdAt: comment.createdAt.toISOString(),
    createdAtRelative: formatPublishedRelativePtBr(comment.createdAt),
    likeCount: comment._count.likes,
    replyCount: comment._count.replies,
    liked,
    isOwn: viewerId != null ? comment.user.id === viewerId : undefined,
  };
}

function toReplyView(
  comment: {
    id: string;
    content: string;
    createdAt: Date;
    user: { id: string; name: string; nickname: string | null; photoUrl: string | null };
    _count: { likes: number; replies: number };
  },
  viewerId?: string,
  likedIds?: Set<string>
): CommentView {
  const view = toView(comment, viewerId, likedIds);
  const { replyCount: _rc, ...rest } = view;
  void _rc;
  return rest;
}

async function getLikedIds(viewerId: string, commentIds: string[]): Promise<Set<string>> {
  if (commentIds.length === 0) return new Set();
  const likes = await prisma.commentLike.findMany({
    where: { userId: viewerId, commentId: { in: commentIds } },
    select: { commentId: true },
  });
  return new Set(likes.map((l) => l.commentId));
}

export class CommentService {
  async getCommentsCounts(wordpressPostIds: number[]): Promise<Map<number, number>> {
    const uniqueIds = [...new Set(wordpressPostIds)];
    const counts = new Map<number, number>();
    if (uniqueIds.length === 0) return counts;

    for (const id of uniqueIds) counts.set(id, 0);

    const groups = await prisma.comment.groupBy({
      by: ['wordpressPostId'],
      where: { wordpressPostId: { in: uniqueIds } },
      _count: { _all: true },
    });

    for (const row of groups) {
      counts.set(row.wordpressPostId, row._count._all);
    }

    return counts;
  }

  async applyCommentsCountsToFeedItems(items: FeedItem[]): Promise<void> {
    if (items.length === 0) return;
    const ids = [...new Set(items.map((item) => item.id))];
    const counts = await this.getCommentsCounts(ids);
    for (const item of items) {
      item.commentsCount = counts.get(item.id) ?? 0;
    }
  }

  async listTopLevel(
    wordpressPostId: number,
    { cursor, limit }: ListOptions,
    viewerId?: string
  ): Promise<ListResult> {
    const take = normalizeLimit(limit);

    const comments = await prisma.comment.findMany({
      where: { wordpressPostId, parentId: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: {
        user: { select: { id: true, name: true, nickname: true, photoUrl: true } },
        _count: { select: { likes: true, replies: true } },
      },
    });

    const hasMore = comments.length > take;
    const page = hasMore ? comments.slice(0, take) : comments;
    const nextCursor = hasMore ? page[page.length - 1].id : null;

    const likedIds = viewerId ? await getLikedIds(viewerId, page.map((c) => c.id)) : undefined;

    return {
      comments: page.map((c) => toView(c, viewerId, likedIds)),
      nextCursor,
    };
  }

  async listReplies(
    parentCommentId: string,
    { cursor, limit }: ListOptions,
    viewerId?: string
  ): Promise<ListResult> {
    const parent = await prisma.comment.findUnique({
      where: { id: parentCommentId },
      select: { id: true, parentId: true },
    });
    if (!parent) throw notFound('Comment not found');

    // Replies always target the root comment.
    const rootId = parent.parentId ?? parent.id;

    const take = normalizeLimit(limit);

    const replies = await prisma.comment.findMany({
      where: { parentId: rootId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: {
        user: { select: { id: true, name: true, nickname: true, photoUrl: true } },
        _count: { select: { likes: true, replies: true } },
      },
    });

    const hasMore = replies.length > take;
    const page = hasMore ? replies.slice(0, take) : replies;
    const nextCursor = hasMore ? page[page.length - 1].id : null;

    const likedIds = viewerId ? await getLikedIds(viewerId, page.map((c) => c.id)) : undefined;

    return {
      comments: page.map((c) => toReplyView(c, viewerId, likedIds)),
      nextCursor,
    };
  }

  async create(
    userId: string,
    wordpressPostId: number,
    content: string,
    parentId?: string
  ): Promise<CommentView> {
    const trimmed = content.trim();
    if (!trimmed) throw new Error('content_empty');
    if (trimmed.length > MAX_CONTENT_LENGTH) throw new Error('content_too_long');

    // Enforce depth limit: always attach to the root comment.
    let resolvedParentId: string | undefined;
    if (parentId) {
      const parent = await prisma.comment.findUnique({
        where: { id: parentId },
        select: { id: true, parentId: true, wordpressPostId: true },
      });
      // A parent from another post must look like a missing one (no cross-post injection).
      if (!parent || parent.wordpressPostId !== wordpressPostId) {
        throw notFound('Parent comment not found');
      }
      resolvedParentId = parent.parentId ?? parent.id;
    }

    const comment = await prisma.comment.create({
      data: {
        userId,
        wordpressPostId,
        content: trimmed,
        parentId: resolvedParentId ?? null,
      },
      include: {
        user: { select: { id: true, name: true, nickname: true, photoUrl: true } },
        _count: { select: { likes: true, replies: true } },
      },
    });

    return toView(comment, userId, new Set());
  }

  async toggleLike(userId: string, commentId: string): Promise<{ liked: boolean; likeCount: number }> {
    const comment = await prisma.comment.findUnique({ where: { id: commentId }, select: { id: true } });
    if (!comment) throw notFound('Comment not found');

    const existing = await prisma.commentLike.findUnique({
      where: { commentId_userId: { commentId, userId } },
    });

    if (existing) {
      await prisma.commentLike.delete({ where: { id: existing.id } });
    } else {
      await prisma.commentLike.create({ data: { commentId, userId } });
    }

    const likeCount = await prisma.commentLike.count({ where: { commentId } });
    return { liked: !existing, likeCount };
  }

  /**
   * Deletes a comment (cascading to its replies) and returns the IDs whose comment XP must be
   * revoked: the deleted comment plus any cascaded replies authored by the same user.
   * Third-party replies are removed but their authors keep the XP they earned.
   */
  async delete(userId: string, commentId: string): Promise<{ revokedCommentIds: string[] }> {
    const comment = await prisma.comment.findUnique({
      where: { id: commentId },
      select: { userId: true },
    });
    if (!comment) throw notFound('Comment not found');
    if (comment.userId !== userId) {
      const { forbidden } = await import('../lib/httpErrors');
      throw forbidden('You can only delete your own comments');
    }
    const ownReplies = await prisma.comment.findMany({
      where: { parentId: commentId, userId },
      select: { id: true },
    });
    await prisma.comment.delete({ where: { id: commentId } });
    return { revokedCommentIds: [commentId, ...ownReplies.map((r) => r.id)] };
  }
}

export const commentService = new CommentService();
