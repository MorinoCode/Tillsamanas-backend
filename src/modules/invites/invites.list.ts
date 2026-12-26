import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { redactEventText } from '../../services/eventVisibility';
import { SAFE_SENDER_SELECT } from './invites.shared';

export async function listInvites(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const currentUserId = req.user!.id;
    const type = req.query.type as string; // 'received' or 'sent'

    const isReceived = type !== 'sent';

    // Old invitations from a blocked pair should not resurface in either
    // inbox. The relation is one-way in the table but mutual in the product.
    const blocks = await prisma.block.findMany({
      where: { OR: [{ blockerId: currentUserId }, { blockedId: currentUserId }] },
      select: { blockerId: true, blockedId: true },
    });
    const blockedIds = blocks.map((block) =>
      block.blockerId === currentUserId ? block.blockedId : block.blockerId
    );

    const invites = await prisma.invite.findMany({
      where: isReceived
        ? {
            recipientId: currentUserId,
            senderId: { notIn: blockedIds },
            OR: [{ eventId: null }, { event: { hiddenAt: null } }],
          }
        : {
            senderId: currentUserId,
            recipientId: { notIn: blockedIds },
            OR: [{ eventId: null }, { event: { hiddenAt: null } }],
          },
      include: {
        sender: { select: SAFE_SENDER_SELECT },
        // The sent tab renders the recipient's name/avatar; without it every
        // outgoing invitation showed "User" with a broken image.
        recipient: { select: SAFE_SENDER_SELECT },
        event: {
          select: {
            id: true,
            title: true,
            startsAt: true,
            city: true,
            isFree: true,
            priceSEK: true,
            privateVenue: true,
            privateVenueHistory: true,
            // A cancelled event must be visible as cancelled before the
            // recipient presses Accept and gets a 409.
            cancelledAt: true,
            cancelledReason: true,
            // An invitation that points at a seeded sample must stay labelled.
            isDemo: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const formatted = invites.map((inv) => ({
      id: inv.id,
      type: inv.type,
      sender: inv.sender,
      recipient: inv.recipient,
      recipientId: inv.recipientId,
      event: inv.event
        ? {
            id: inv.event.id,
            title: redactEventText(inv.event.title, inv.event),
            startsAt: inv.event.startsAt.toISOString(),
            city: inv.event.city,
            formattedPrice: inv.event.isFree ? 'Free' : `${inv.event.priceSEK} kr`,
            isDemo: inv.event.isDemo,
            cancelledAt: inv.event.cancelledAt?.toISOString() ?? null,
            cancelledReason: redactEventText(inv.event.cancelledReason, inv.event),
          }
        : null,
      plan: inv.planType
        ? {
            type: inv.planType,
            when: inv.planWhen,
            location: inv.planLocation,
            note: inv.planNote,
          }
        : null,
      status: inv.status,
      // Real creation time, so clients can format it for the viewer. The
      // legacy `timestamp` field used to be the literal word "Recently".
      createdAt: inv.createdAt.toISOString(),
      timestamp: inv.createdAt.toLocaleDateString('en-GB', {
        month: 'short',
        day: 'numeric',
        timeZone: 'Europe/Stockholm',
      }),
    }));

    return res.status(200).json({
      success: true,
      count: formatted.length,
      data: formatted,
    });
  } catch (err) {
    next(err);
  }
}
