import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest, isSuspended } from '../../middlewares/auth';
import { getSocketIO } from '../chat/chat.gateway';
import { enqueueEmail } from '../../services/emailOutbox';
import { inviteEmail } from '../../services/emailTemplates';
import { isLanguage } from '../../services/lang';
import { formatLocation } from '../../utils/location';
import { redactEventText } from '../../services/eventVisibility';
import { emitNotificationFrame } from '../../services/notificationFrames';
import { lockUserPair } from '../../services/userLocks';
import {
  MAX_INVITES_PER_PAIR,
  PAIR_WINDOW_MS,
  SAFE_SENDER_SELECT,
  sendInviteSchema,
} from './invites.shared';

export async function sendInvite(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const senderId = req.user!.id;
    const body = sendInviteSchema.parse(req.body);

    if (senderId === body.recipientId) {
      return res.status(400).json({
        success: false,
        code: 'INVITE_SELF',
        message: 'Cannot send an invitation to yourself',
      });
    }

    const recipient = await prisma.user.findUnique({
      where: { id: body.recipientId },
      select: {
        id: true,
        name: true,
        email: true,
        locale: true,
        emailNotifications: true,
        isPrivateMode: true,
        isDemo: true,
        deletedAt: true,
        suspendedAt: true,
        suspendedUntil: true,
      },
    });

    if (!recipient || recipient.deletedAt || isSuspended(recipient)) {
      return res.status(404).json({
        success: false,
        code: 'RECIPIENT_NOT_FOUND',
        message: 'Recipient not found',
      });
    }
    // Private and demo accounts are not open to invitations from strangers.
    if (recipient.isPrivateMode) {
      return res.status(403).json({
        success: false,
        code: 'RECIPIENT_PRIVATE',
        message: 'This member is not accepting invitations',
      });
    }
    if (recipient.isDemo) {
      return res.status(403).json({
        success: false,
        code: 'RECIPIENT_DEMO',
        message: 'Sample profiles cannot receive invitations',
      });
    }

    const blocked = await prisma.block.findFirst({
      where: {
        OR: [
          { blockerId: senderId, blockedId: recipient.id },
          { blockerId: recipient.id, blockedId: senderId },
        ],
      },
      select: { id: true },
    });
    if (blocked) {
      return res.status(403).json({
        success: false,
        code: 'RECIPIENT_BLOCKED',
        message: 'This member is not available',
      });
    }

    const pairInvites = await prisma.invite.count({
      where: {
        createdAt: { gte: new Date(Date.now() - PAIR_WINDOW_MS) },
        OR: [
          { senderId, recipientId: body.recipientId },
          { senderId: body.recipientId, recipientId: senderId },
        ],
      },
    });
    if (pairInvites >= MAX_INVITES_PER_PAIR) {
      return res.status(429).json({
        success: false,
        code: 'INVITE_RATE_LIMITED',
        message: 'Too many invitations between you two today. Please wait before trying again.',
      });
    }

    let eventTitle = '';
    if (body.type === 'EVENT' && body.eventId) {
      const event = await prisma.event.findUnique({
        where: { id: body.eventId },
        select: {
          id: true,
          title: true,
          hostId: true,
          isDemo: true,
          cancelledAt: true,
          hiddenAt: true,
          startsAt: true,
          privateVenue: true,
          privateVenueHistory: true,
          attendees: {
            where: { userId: senderId, status: 'APPROVED' },
            select: { userId: true },
          },
        },
      });
      if (!event) {
        return res.status(404).json({
          success: false,
          code: 'EVENT_NOT_FOUND',
          message: 'Event not found',
        });
      }
      if (event.cancelledAt) {
        return res.status(409).json({
          success: false,
          code: 'EVENT_CANCELLED',
          message: 'This event was cancelled',
        });
      }
      if (event.hiddenAt) {
        return res.status(404).json({
          success: false,
          code: 'EVENT_NOT_FOUND',
          message: 'Event not found',
        });
      }
      if (event.startsAt.getTime() <= Date.now()) {
        return res.status(409).json({
          success: false,
          code: 'EVENT_STARTED',
          message: 'This event has already started',
        });
      }
      // Only someone actually connected to the event may invite for it.
      if (event.hostId !== senderId && event.attendees.length === 0) {
        return res.status(403).json({
          success: false,
          code: 'INVITE_NOT_ATTENDEE',
          message: 'Only the host or an attendee can invite people to this event',
        });
      }
      // A host-blocked recipient must not be invited to the host's event,
      // even when the host's own attendee row is gone.
      const hostBlocked = await prisma.block.findFirst({
        where: {
          OR: [
            { blockerId: recipient.id, blockedId: event.hostId },
            { blockerId: event.hostId, blockedId: recipient.id },
          ],
        },
        select: { id: true },
      });
      if (hostBlocked) {
        return res.status(403).json({
          success: false,
          code: 'RECIPIENT_BLOCKED',
          message: 'This member is not available',
        });
      }
      eventTitle = redactEventText(event.title, event);
    }

    // One pending invitation per pair, in either direction. This keeps a
    // stranger from filling the inbox with repeated requests.
    const pending = await prisma.invite.findFirst({
      where: {
        status: 'PENDING',
        OR: [
          { senderId, recipientId: recipient.id },
          { senderId: recipient.id, recipientId: senderId },
        ],
      },
      select: { id: true },
    });
    if (pending) {
      return res.status(409).json({
        success: false,
        code: 'INVITE_ALREADY_PENDING',
        message: 'There is already a pending invitation between you two',
      });
    }

    let created: { invite: any; notice: any } | null = null;
    let gone = false;
    let hostBlockedDuringCreate = false;
    try {
      created = await prisma.$transaction(async (tx) => {
        // Serialize with a concurrent block in either direction before the
        // event lock. The precheck above is only friendly: the block that
        // wins this lock must stop the invitation and its notification.
        await lockUserPair(tx, senderId, recipient.id);
        const pairBlocked = await tx.block.findFirst({
          where: {
            OR: [
              { blockerId: senderId, blockedId: recipient.id },
              { blockerId: recipient.id, blockedId: senderId },
            ],
          },
          select: { id: true },
        });
        if (pairBlocked) {
          hostBlockedDuringCreate = true;
          return null;
        }
        // Serialize the final visibility check with moderation and with the
        // recipient's own writes. The earlier read is only a friendly
        // precheck; a hide that wins the lock must prevent the notification.
        if (body.type === 'EVENT' && body.eventId) {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${body.eventId})::bigint)::text AS locked`;
          const fresh = await tx.event.findUnique({
            where: { id: body.eventId },
            select: {
              title: true,
              privateVenue: true,
              privateVenueHistory: true,
              hostId: true,
              hiddenAt: true,
              cancelledAt: true,
            },
          });
          if (!fresh || fresh.hiddenAt || fresh.cancelledAt) {
            gone = true;
            return null;
          }
          const hostBlocked = await tx.block.findFirst({
            where: {
              OR: [
                { blockerId: recipient.id, blockedId: fresh.hostId },
                { blockerId: fresh.hostId, blockedId: recipient.id },
              ],
            },
            select: { id: true },
          });
          if (hostBlocked) {
            hostBlockedDuringCreate = true;
            return null;
          }
          eventTitle = redactEventText(fresh.title, fresh);
        }
        const invite = await tx.invite.create({
          data: {
            type: body.type,
            senderId,
            recipientId: body.recipientId,
            eventId: body.type === 'EVENT' ? body.eventId : null,
            planType: body.planType,
            planWhen: body.planWhen,
            planLocation: body.planLocation,
            planNote: body.planNote,
            status: 'PENDING',
          },
          select: {
            id: true,
            type: true,
            status: true,
            senderId: true,
            recipientId: true,
            eventId: true,
            planType: true,
            planWhen: true,
            planLocation: true,
            planNote: true,
            createdAt: true,
            sender: { select: SAFE_SENDER_SELECT },
            event: {
              select: { id: true, title: true, cancelledAt: true, startsAt: true },
            },
          },
        });
        const notice = await tx.notification.create({
          data: {
            userId: recipient.id,
            type: 'INVITE_RECEIVED',
            data: JSON.stringify({
              inviteId: invite.id,
              type: invite.type,
              senderName: invite.sender.name,
              eventId: invite.event?.id ?? null,
              eventTitle: invite.event ? eventTitle : null,
              planType: invite.planType ?? null,
            }),
          },
          select: { id: true, type: true, data: true, createdAt: true },
        });
        return { invite, notice };
      });
    } catch (err: any) {
      // The partial unique index is the real guarantee; the check above is
      // only a friendlier message for the common case.
      if (err?.code === 'P2002') {
        return res.status(409).json({
          success: false,
          code: 'INVITE_ALREADY_PENDING',
          message: 'There is already a pending invitation between you two',
        });
      }
      throw err;
    }

    if (hostBlockedDuringCreate) {
      return res.status(403).json({
        success: false,
        code: 'RECIPIENT_BLOCKED',
        message: 'This member is not available',
      });
    }
    if (gone || !created) {
      return res.status(404).json({
        success: false,
        code: 'EVENT_NOT_FOUND',
        message: 'Event not found',
      });
    }
    const { invite, notice } = created;

    const stillVisible =
      body.type !== 'EVENT' ||
      (await prisma.event.count({
        where: { id: body.eventId!, hiddenAt: null, cancelledAt: null },
      })) > 0;

    if (stillVisible) {
      // Post-commit invalidation signal: no event copy, so a hide cannot be
      // leaked by a frame that was already queued; the client re-fetches.
      getSocketIO()?.to(recipient.id).emit('invite_received', {
        inviteId: invite.id,
        type: invite.type,
        senderName: invite.sender.name,
        eventId: invite.event?.id ?? null,
        planType: invite.planType,
      });
      emitNotificationFrame(getSocketIO(), recipient.id, 'notification', notice);
    }

    if (stillVisible && recipient.email && recipient.emailNotifications) {
      const lang = isLanguage(recipient.locale) ? recipient.locale : 'fa';
      const context =
        invite.type === 'EVENT'
          ? eventTitle
          : [
              invite.planType,
              invite.planWhen,
              formatLocation(undefined, invite.planLocation, lang),
            ]
              .filter(Boolean)
              .join(', ');
      const mail = inviteEmail(lang, invite.sender.name, invite.type, context);
      const dedupeKey = invite.event
        ? `invite-received:${invite.event.id}:${invite.id}`
        : `invite-received:${invite.id}`;
      try {
        await enqueueEmail({
          to: recipient.email,
          subject: mail.subject,
          text: mail.text,
          kind: 'invite_received',
          userId: recipient.id,
          locale: lang,
          dedupeKey,
        });
        if (
          invite.event &&
          (await prisma.event.count({
            where: { id: invite.event.id, hiddenAt: { not: null } },
          })) > 0
        ) {
          await prisma.emailOutbox.deleteMany({
            where: { dedupeKey, status: { in: ['PENDING', 'SENDING', 'FAILED'] } },
          });
        }
      } catch (mailError) {
        // The invitation and its in-app notification are already committed;
        // an outbox outage must not turn success into a retryable 500.
        console.error('[invites] could not queue invitation mail:', (mailError as Error).message);
      }
    }

    return res.status(201).json({
      success: true,
      message: 'Invitation sent successfully',
      data: invite.event ? { ...invite, event: { ...invite.event, title: eventTitle } } : invite,
    });
  } catch (err) {
    next(err);
  }
}
