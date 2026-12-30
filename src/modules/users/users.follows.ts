import { NextFunction, Response } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { getBlockedIdsForViewer } from '../../services/nearbyCache';

const DEFAULT_FOLLOW_LIMIT = 100;
const MAX_FOLLOW_LIMIT = 200;

function parseFollowCursor(
  raw: unknown
): { createdAt: Date; hostId: string } | null | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const [instant, hostId] = raw.split('|');
  const createdAt = new Date(instant);
  return hostId && !Number.isNaN(createdAt.getTime()) ? { createdAt, hostId } : null;
}

export const followMethods = {
  /** GET /api/v1/users/me/following */
  async listFollowing(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const followerId = req.user!.id;
      const query = req.query ?? {};
      const parsedLimit = parseInt(query.limit as string, 10);
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(MAX_FOLLOW_LIMIT, Math.max(1, parsedLimit))
        : DEFAULT_FOLLOW_LIMIT;
      const cursor = parseFollowCursor(query.cursor);
      if (cursor === null) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }

      const blockedIds = [...(await getBlockedIdsForViewer(followerId))];
      const rawRows = await prisma.hostFollow.findMany({
        where: {
          followerId,
          ...(blockedIds.length > 0 ? { hostId: { notIn: blockedIds } } : {}),
          ...(cursor
            ? {
                OR: [
                  { createdAt: { lt: cursor.createdAt } },
                  { createdAt: cursor.createdAt, hostId: { lt: cursor.hostId } },
                ],
              }
            : {}),
          host: {
            deletedAt: null,
          },
        },
        orderBy: [{ createdAt: 'desc' }, { hostId: 'desc' }],
        take: limit + 1,
        select: {
          hostId: true,
          createdAt: true,
          host: {
            select: {
              id: true,
              name: true,
              city: true,
              avatarUrl: true,
              isVerified: true,
            },
          },
        },
      });
      const hasMore = rawRows.length > limit;
      const rows = hasMore ? rawRows.slice(0, limit) : rawRows;
      const last = rows[rows.length - 1];

      return res.status(200).json({
        success: true,
        pagination: {
          limit,
          hasMore,
          nextCursor:
            hasMore && last ? `${last.createdAt.toISOString()}|${last.hostId}` : null,
        },
        hostIds: rows.map((r) => r.hostId),
        data: rows.map((r) => ({
          ...r.host,
          followedAt: r.createdAt.toISOString(),
        })),
      });
    } catch (err) {
      next(err);
    }
  },

  /** POST /api/v1/users/:id/follow */
  async followHost(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const followerId = req.user!.id;
      const hostId = req.params.id;
      if (followerId === hostId) {
        return res.status(400).json({ success: false, message: 'You cannot follow yourself' });
      }
      const [host, blocked] = await Promise.all([
        prisma.user.findUnique({
          where: { id: hostId },
          select: { id: true, deletedAt: true },
        }),
        prisma.block.findFirst({
          where: {
            OR: [
              { blockerId: followerId, blockedId: hostId },
              { blockerId: hostId, blockedId: followerId },
            ],
          },
          select: { id: true },
        }),
      ]);
      if (!host || host.deletedAt || blocked) {
        return res.status(404).json({ success: false, message: 'Member not found' });
      }

      await prisma.hostFollow.upsert({
        where: { followerId_hostId: { followerId, hostId } },
        create: { followerId, hostId },
        update: {},
      });
      return res.status(201).json({ success: true, data: { hostId, following: true } });
    } catch (err) {
      next(err);
    }
  },

  /** DELETE /api/v1/users/:id/follow */
  async unfollowHost(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const followerId = req.user!.id;
      const hostId = req.params.id;
      await prisma.hostFollow.deleteMany({
        where: { followerId, hostId },
      });
      return res.status(200).json({ success: true, data: { hostId, following: false } });
    } catch (err) {
      next(err);
    }
  },
};
