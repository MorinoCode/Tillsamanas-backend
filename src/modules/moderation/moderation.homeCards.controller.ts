import { NextFunction, Response } from 'express';
import { prisma } from '../../db/prisma';
import { ModeratorRequest } from '../../middlewares/moderatorAuth';
import { invalidatePublicCache } from '../../middlewares/publicCache';
import { recordModerationAction } from '../../services/moderation';
import { homeCardOrderSchema, homeCardSchema } from '../homeCards/homeCards.schemas';
import { storeUploadedImage } from '../uploads/uploads.controller';

const notFound = (res: Response) =>
  res.status(404).json({ success: false, message: 'Card not found' });

/** Home page carousel cards. Every write is audited and visible to visitors at once. */
export const homeCardMethods = {
  async listHomeCards(_req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const data = await prisma.homeCard.findMany({
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },

  async createHomeCard(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = homeCardSchema.parse(req.body);
      const card = await prisma.$transaction(async (tx) => {
        const last = await tx.homeCard.aggregate({ _max: { position: true } });
        const created = await tx.homeCard.create({
          data: { ...body, position: (last._max.position ?? -1) + 1 },
        });
        await recordModerationAction(
          {
            moderatorId: req.moderator!.id,
            action: 'HOME_CARD_CREATED',
            targetType: 'HOME_CARD',
            targetId: created.id,
          },
          tx
        );
        return created;
      });
      await invalidatePublicCache();
      return res.status(201).json({ success: true, data: card });
    } catch (err) {
      next(err);
    }
  },

  async updateHomeCard(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = homeCardSchema.parse(req.body);
      const { id } = req.params;
      const card = await prisma.$transaction(async (tx) => {
        const { count } = await tx.homeCard.updateMany({ where: { id }, data: body });
        if (count === 0) return null;
        await recordModerationAction(
          {
            moderatorId: req.moderator!.id,
            action: 'HOME_CARD_UPDATED',
            targetType: 'HOME_CARD',
            targetId: id,
          },
          tx
        );
        return tx.homeCard.findUnique({ where: { id } });
      });
      if (!card) return notFound(res);
      await invalidatePublicCache();
      return res.status(200).json({ success: true, data: card });
    } catch (err) {
      next(err);
    }
  },

  async deleteHomeCard(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const isDeleted = await prisma.$transaction(async (tx) => {
        const { count } = await tx.homeCard.deleteMany({ where: { id } });
        if (count === 0) return false;
        await recordModerationAction(
          {
            moderatorId: req.moderator!.id,
            action: 'HOME_CARD_DELETED',
            targetType: 'HOME_CARD',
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

  async reorderHomeCards(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const { ids } = homeCardOrderSchema.parse(req.body);
      const isSaved = await prisma.$transaction(async (tx) => {
        const rows = await tx.homeCard.findMany({ select: { id: true } });
        const wanted = new Set(ids);
        // A card added or deleted in another tab makes this order stale.
        if (wanted.size !== ids.length || rows.length !== ids.length) return false;
        if (rows.some((row) => !wanted.has(row.id))) return false;
        for (const [position, id] of ids.entries()) {
          await tx.homeCard.update({ where: { id }, data: { position } });
        }
        await recordModerationAction(
          {
            moderatorId: req.moderator!.id,
            action: 'HOME_CARD_UPDATED',
            targetType: 'HOME_CARD',
            targetId: 'order',
            metadata: { ids },
          },
          tx
        );
        return true;
      });
      if (!isSaved) {
        return res
          .status(409)
          .json({ success: false, code: 'HOME_CARDS_CHANGED', message: 'The card list changed. Reload it.' });
      }
      await invalidatePublicCache();
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },

  uploadHomeCardImage(req: ModeratorRequest, res: Response) {
    return storeUploadedImage(req, res, 'home');
  },
};
