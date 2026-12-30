import { NextFunction, Request, Response } from 'express';
import { prisma } from '../../db/prisma';
import { getOrLoadPublicContent } from '../../services/publicContentCache';

export const HomeCardsController = {
  /** GET /api/v1/home-cards */
  async list(_req: Request, res: Response, next: NextFunction) {
    try {
      const data = await getOrLoadPublicContent(
        'home-cards',
        'active',
        { l1TtlMs: 30_000, redisTtlSec: 120 },
        () =>
          prisma.homeCard.findMany({
            where: { isActive: true },
            orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
            select: { id: true, imageUrl: true, linkUrl: true, content: true },
          })
      );
      return res.status(200).json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },
};
