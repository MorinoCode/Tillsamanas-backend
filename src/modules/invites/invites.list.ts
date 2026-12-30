import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { redactEventText } from '../../services/eventVisibility';
import { getBlockedIdsForViewer } from '../../services/nearbyCache';
import { SAFE_SENDER_SELECT } from './invites.shared';

const DEFAULT_INVITE_LIMIT = 50;
const MAX_INVITE_LIMIT = 100;

function parseInviteCursor(
  raw: unknown
): { createdAt: Date; id: string } | null | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const [instant, id] = raw.split('|');
  const createdAt = new Date(instant);
  return id && !Number.isNaN(createdAt.getTime()) ? { createdAt, id } : null;
}

export async function listInvites(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const currentUserId = req.user!.id;
    const type = req.query.type as string; // 'received' or 'sent'
    const isReceived = type !== 'sent';

    const parsedLimit = parseInt(req.query.limit as string, 10);
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(MAX_INVITE_LIMIT, Math.max(1, parsedLimit))
      : DEFAULT_INVITE_LIMIT;
    const cursor = parseInviteCursor(req.query.cursor);
    if (cursor === null) {
      return res.status(400).json({ success: false, message: 'Invalid cursor' });
    }

    // Old invitations from a blocked pair should not resurface in either
    // inbox. Read the viewer's mutual block set from Redis when available.
    const blockedIds = [...(await getBlockedIdsForViewer(currentUserId))];
    const cursorFilter = cursor
      ? {
          OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ],
        }
      : undefined;

    const rawInvites = await prisma.invite.findMany({
      where: isReceived
        ? {
            recipientId: currentUserId,
            senderId: { notIn: blockedIds },
            AND: [
              { OR: [{ eventId: null }, { event: { hiddenAt: null } }] },
              ...(cursorFilter ? [cursorFilter] : []),
            ],
          }
        : {
            senderId: currentUserId,
            recipientId: { notIn: blockedIds },
            AND: [
              { OR: [{ eventId: null }, { event: { hiddenAt: null } }] },
              ...(cursorFilter ? [cursorFilter] : []),
            ],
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
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const hasMore = rawInvites.length > limit;
    const invites = hasMore ? rawInvites.slice(0, limit) : rawInvites;
    const last = invites[invites.length - 1];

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
      pagination: {
        limit,
        hasMore,
        nextCursor:
          hasMore && last ? `${last.createdAt.toISOString()}|${last.id}` : null,
      },
      data: formatted,
    });
  } catch (err) {
    next(err);
  }
}
