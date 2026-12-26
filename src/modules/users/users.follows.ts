import { NextFunction, Response } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';

export const followMethods = {
  /** GET /api/v1/users/me/following */
  async listFollowing(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const followerId = req.user!.id;
      const rows = await prisma.hostFollow.findMany({
        where: {
          followerId,
          host: {
            deletedAt: null,
            blocksMade: { none: { blockedId: followerId } },
            blocksReceived: { none: { blockerId: followerId } },
          },
        },
        orderBy: { createdAt: 'desc' },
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
      return res.status(200).json({
        success: true,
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
      const host = await prisma.user.findUnique({
        where: { id: hostId },
        select: { id: true, deletedAt: true },
      });
      if (!host || host.deletedAt) {
        return res.status(404).json({ success: false, message: 'Member not found' });
      }
      const blocked = await prisma.block.findFirst({
        where: {
          OR: [
            { blockerId: followerId, blockedId: hostId },
            { blockerId: hostId, blockedId: followerId },
          ],
        },
        select: { id: true },
      });
      if (blocked) {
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
