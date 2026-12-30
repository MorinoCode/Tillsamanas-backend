import { NextFunction, Request, Response } from 'express';
import { prisma } from '../../db/prisma';
import { getOrLoadPublicContent } from '../../services/publicContentCache';

export const HomeMembersController = {
  /** GET /api/v1/home-members */
  async list(_req: Request, res: Response, next: NextFunction) {
    try {
      const data = await getOrLoadPublicContent(
        'home-members',
        'active',
        { l1TtlMs: 30_000, redisTtlSec: 120 },
        () =>
          prisma.homeMember.findMany({
            where: { isActive: true },
            orderBy: { createdAt: 'desc' },
            select: { id: true, imageUrl: true, age: true, content: true },
          })
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },
};
