import { Response, NextFunction } from 'express';
import { ModeratorRequest } from '../../middlewares/moderatorAuth';
import {
  hideEvent,
  hideMessage,
  restoreEvent,
  restoreMessage,
  suspendUser,
  unsuspendUser,
} from '../../services/moderation';
import { razonSchema, suspensionSchema } from './moderation.shared';

/** Direct hide/restore and suspension actions. */
export const enforcementMethods = {
  async hideMessage(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = razonSchema.parse(req.body ?? {});
      const result = await hideMessage({
        moderatorId: req.moderator!.id,
        messageId: req.params.id,
        reason: body.reason,
      });
      if (!result) return res.status(404).json({ success: false, message: 'Message not found' });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },

  async restoreMessage(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const result = await restoreMessage({ moderatorId: req.moderator!.id, messageId: req.params.id });
      if (!result) return res.status(404).json({ success: false, message: 'Message not found' });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },

  async hideEvent(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = razonSchema.parse(req.body ?? {});
      const result = await hideEvent({
        moderatorId: req.moderator!.id,
        eventId: req.params.id,
        reason: body.reason,
      });
      if (!result) return res.status(404).json({ success: false, message: 'Event not found' });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },

  async restoreEvent(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const result = await restoreEvent({ moderatorId: req.moderator!.id, eventId: req.params.id });
      if (!result) return res.status(404).json({ success: false, message: 'Event not found' });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },

  async suspendUser(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const body = suspensionSchema.parse(req.body);
      const result = await suspendUser({
        moderatorId: req.moderator!.id,
        userId: req.params.id,
        days: body.days,
        reason: body.reason,
      });
      if (!result) return res.status(404).json({ success: false, message: 'User not found' });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  },

  async unsuspendUser(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const result = await unsuspendUser({ moderatorId: req.moderator!.id, userId: req.params.id });
      if (!result) return res.status(404).json({ success: false, message: 'User not found' });
      return res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  },
};
