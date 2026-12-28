import { NextFunction, Response } from 'express';
import { prisma } from '../../db/prisma';
import { ModeratorRequest } from '../../middlewares/moderatorAuth';
import { invalidatePublicCache } from '../../middlewares/publicCache';
import { recordModerationAction } from '../../services/moderation';
import { homeMemberSchema } from '../homeMembers/homeMembers.schemas';

const notFound = (res: Response) =>
  res.status(404).json({ success: false, message: 'Member card not found' });

/** Home page member cards. Every write is audited and visible to visitors at once. */
export const homeMemberMethods = {
  async listHomeMembers(_req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const data = await prisma.homeMember.findMany({ orderBy: { createdAt: 'desc' } });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },

  async createHomeMember(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = homeMemberSchema.parse(req.body);
      const member = await prisma.$transaction(async (tx) => {
        const created = await tx.homeMember.create({ data: body });
        await recordModerationAction(
          {
            moderatorId: req.moderator!.id,
            action: 'HOME_MEMBER_CREATED',
            targetType: 'HOME_MEMBER',
            targetId: created.id,
          },
          tx
        );
        return created;
      });
      await invalidatePublicCache();
      return res.status(201).json({ success: true, data: member });
    } catch (err) {
      next(err);
    }
  },

  async updateHomeMember(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = homeMemberSchema.parse(req.body);
      const { id } = req.params;
      const member = await prisma.$transaction(async (tx) => {
        const { count } = await tx.homeMember.updateMany({ where: { id }, data: body });
        if (count === 0) return null;
        await recordModerationAction(
          {
            moderatorId: req.moderator!.id,
            action: 'HOME_MEMBER_UPDATED',
            targetType: 'HOME_MEMBER',
            targetId: id,
          },
          tx
        );
        return tx.homeMember.findUnique({ where: { id } });
      });
      if (!member) return notFound(res);
      await invalidatePublicCache();
      return res.status(200).json({ success: true, data: member });
    } catch (err) {
      next(err);
    }
  },

  async deleteHomeMember(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const isDeleted = await prisma.$transaction(async (tx) => {
        const { count } = await tx.homeMember.deleteMany({ where: { id } });
        if (count === 0) return false;
        await recordModerationAction(
          {
            moderatorId: req.moderator!.id,
            action: 'HOME_MEMBER_DELETED',
            targetType: 'HOME_MEMBER',
            targetId: id,
          },
          tx
        );
        return true;
      });
      if (!isDeleted) return notFound(res);
      await invalidatePublicCache();
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },
};
