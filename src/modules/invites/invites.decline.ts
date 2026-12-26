import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';

export async function declineInvite(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const currentUserId = req.user!.id;
    const { id } = req.params;

    const updated = await prisma.invite.updateMany({
      where: { id, recipientId: currentUserId, status: 'PENDING' },
      data: { status: 'DECLINED' },
    });

    if (updated.count === 0) {
      const invite = await prisma.invite.findUnique({
        where: { id },
        select: { recipientId: true, status: true },
      });

      if (!invite || invite.recipientId !== currentUserId) {
        return res.status(404).json({ success: false, message: 'Invitation not found' });
      }

      return res.status(409).json({
        success: false,
        message: `Only pending invitations can be declined (current status: ${invite.status})`,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Invitation declined',
    });
  } catch (err) {
    next(err);
  }
}
