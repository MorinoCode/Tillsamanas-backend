import { Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { ModeratorRequest } from '../../middlewares/moderatorAuth';
import {
  decodeCursor,
  encodeCursor,
  memberSearchQuerySchema,
} from './moderation.shared';

/**
 * Read-only member lookup for the enforcement screen. This is deliberately not
 * an enforcement action: it returns only the identity and suspension summary
 * needed to pick the right member. It is not step-up gated and writes no
 * ModerationAction row; suspend/unsuspend continue to require a fresh second
 * factor and are audited.
 */
export const memberMethods = {
  async searchMembers(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const query = memberSearchQuerySchema.parse(req.query);
      const cursor = decodeCursor(query.cursor);
      if (query.cursor && !cursor) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }

      const search: Prisma.UserWhereInput = {
        OR: [
          { name: { contains: query.q, mode: 'insensitive' } },
          { email: { contains: query.q, mode: 'insensitive' } },
          { id: query.q },
        ],
      };
      const where: Prisma.UserWhereInput = cursor
        ? {
            AND: [
              search,
              {
                OR: [
                  { createdAt: { lt: cursor.createdAt } },
                  { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                ],
              },
            ],
          }
        : search;

      // Keep this select explicit. New private columns (password, photos, bio,
      // precise location) must never become search results by accident.
      const rows = await prisma.user.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
        select: {
          id: true,
          name: true,
          email: true,
          city: true,
          isVerified: true,
          isDemo: true,
          deletedAt: true,
          suspendedAt: true,
          suspendedUntil: true,
          createdAt: true,
        },
      });

      const hasMore = rows.length > query.limit;
      const members = hasMore ? rows.slice(0, query.limit) : rows;
      const last = members[members.length - 1];
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({
        success: true,
        count: members.length,
        hasMore,
        nextCursor: hasMore && last ? encodeCursor(last) : null,
        data: members,
      });
    } catch (err) {
      next(err);
    }
  },
};
