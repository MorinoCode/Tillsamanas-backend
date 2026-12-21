import { Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../../db/prisma';
import { recordAttendance } from '../../services/attendanceHistory';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { getSocketIO } from '../chat/chat.gateway';
import { httpError } from '../../utils/httpError';
import { enqueueEmail } from '../../services/emailOutbox';
import { inviteAcceptedEmail, inviteEmail } from '../../services/emailTemplates';
import { isLanguage } from '../../services/lang';
import { formatLocation } from '../../utils/location';
import { redactEventText } from '../../services/eventVisibility';
import { emitNotificationFrame } from '../../services/notificationFrames';
import { eventFallbackTitle, inviteGreeting } from '../../services/inviteCopy';

const sendInviteSchema = z
  .object({
    recipientId: z.string().min(1),
    type: z.enum(['EVENT', 'PLAN']),
    eventId: z.string().min(1).optional(),
    planType: z.string().max(80).optional(),
    planWhen: z.string().max(80).optional(),
    planLocation: z.string().max(160).optional(),
    planNote: z.string().max(1000).optional()
  })
  .superRefine((value, ctx) => {
    // An EVENT invite without an event produced a dead invitation and a
    // nonsense chat title ("☕ undefined, Next week").
    if (value.type === 'EVENT' && !value.eventId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['eventId'],
        message: 'eventId is required for EVENT invitations'
      });
    }
  });

const SAFE_SENDER_SELECT = {
  id: true,
  name: true,
  age: true,
  city: true,
  avatarUrl: true,
  isVerified: true
} as const;

// A pending-invite rule stops inbox spam, but a pair could still churn
// decline/resend forever. Cap the whole pair, in either direction, per day.
const PAIR_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_INVITES_PER_PAIR = 5;

async function rejectCancelledEvent(): Promise<never> {
  throw httpError(409, 'The event for this invitation was cancelled');
}

export const InvitesController = {
  async listInvites(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const currentUserId = req.user!.id;
      const type = req.query.type as string; // 'received' or 'sent'

      const isReceived = type !== 'sent';

      // Old invitations from a blocked pair should not resurface in either
      // inbox. The relation is one-way in the table but mutual in the product.
      const blocks = await prisma.block.findMany({
        where: { OR: [{ blockerId: currentUserId }, { blockedId: currentUserId }] },
        select: { blockerId: true, blockedId: true }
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
              isDemo: true
            }
          }
        },
        orderBy: { createdAt: 'desc' },
        take: 100
      });

      const formatted = invites.map(inv => ({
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
              cancelledReason: redactEventText(inv.event.cancelledReason, inv.event)
            }
          : null,
        plan: inv.planType
          ? {
              type: inv.planType,
              when: inv.planWhen,
              location: inv.planLocation,
              note: inv.planNote
            }
          : null,
        status: inv.status,
        // Real creation time, so clients can format it for the viewer. The
        // legacy `timestamp` field used to be the literal word "Recently".
        createdAt: inv.createdAt.toISOString(),
        timestamp: inv.createdAt.toLocaleDateString('en-GB', {
          month: 'short',
          day: 'numeric',
          timeZone: 'Europe/Stockholm'
        })
      }));

      return res.status(200).json({
        success: true,
        count: formatted.length,
        data: formatted
      });
    } catch (err) {
      next(err);
    }
  },

  async sendInvite(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const senderId = req.user!.id;
      const body = sendInviteSchema.parse(req.body);

      if (senderId === body.recipientId) {
        return res.status(400).json({
          success: false,
          code: 'INVITE_SELF',
          message: 'Cannot send an invitation to yourself'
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
          deletedAt: true
        }
      });

      if (!recipient || recipient.deletedAt) {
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
            { blockerId: recipient.id, blockedId: senderId }
          ]
        },
        select: { id: true }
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
            }
          }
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
            message: 'Only the host or an attendee can invite people to this event'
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
            { senderId: recipient.id, recipientId: senderId }
          ]
        },
        select: { id: true }
      });
      if (pending) {
        return res.status(409).json({
          success: false,
          code: 'INVITE_ALREADY_PENDING',
          message: 'There is already a pending invitation between you two'
        });
      }

      let created: { invite: any; notice: any } | null = null;
      let gone = false;
      try {
        created = await prisma.$transaction(async (tx) => {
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
                hiddenAt: true,
                cancelledAt: true,
              },
            });
            if (!fresh || fresh.hiddenAt || fresh.cancelledAt) {
              gone = true;
              return null;
            }
            eventTitle = redactEventText(fresh.title, fresh);
          }
          const invite = await tx.invite.create({
            data: {
              type: body.type,
              senderId,
              recipientId: body.recipientId,
              eventId: body.eventId,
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
            dedupeKey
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
        data: invite.event
          ? { ...invite, event: { ...invite.event, title: eventTitle } }
          : invite
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Accepting an invite unlocks the chat. There is exactly one conversation per
   * user pair (`pairKey`), so exchanging several invites never duplicates the
   * thread, and accepting the same invite twice is idempotent.
   */
  async acceptInvite(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const currentUserId = req.user!.id;
      const { id } = req.params;

      const invite = await prisma.invite.findUnique({
        where: { id },
        include: {
          // The greeting below is written as the sender, so this read needs the
          // sender's locale; other invitation reads keep the smaller payload.
          sender: { select: { ...SAFE_SENDER_SELECT, locale: true } },
          recipient: { select: SAFE_SENDER_SELECT },
          event: {
            select: {
              id: true,
              title: true,
              cancelledAt: true,
              startsAt: true,
              hiddenAt: true,
              privateVenue: true,
              privateVenueHistory: true,
            joinPolicy: true,
              hostId: true,
              spotsLeft: true,
            }
          }
        }
      });

      if (!invite) throw httpError(404, 'Invitation not found');
      if (invite.recipientId !== currentUserId) {
        throw httpError(403, 'Unauthorized to accept this invitation');
      }
      const blocked = await prisma.block.findFirst({
        where: {
          OR: [
            { blockerId: invite.senderId, blockedId: currentUserId },
            { blockerId: currentUserId, blockedId: invite.senderId }
          ]
        },
        select: { id: true }
      });
      if (blocked) {
        throw httpError(403, 'This invitation is not available');
      }
      // Even an already-accepted invitation must not keep exposing a hidden
      // event's title. Cancellation stays idempotent: the cancelled event is
      // still a visible record with a public title.
      if (invite.event?.hiddenAt) {
        throw httpError(409, 'The event for this invitation was cancelled');
      }
      if (invite.status !== 'ACCEPTED' && invite.event?.cancelledAt) {
        throw httpError(409, 'The event for this invitation was cancelled');
      }
      if (
        invite.status !== 'ACCEPTED' &&
        invite.event &&
        invite.event.startsAt.getTime() <= Date.now()
      ) {
        throw httpError(409, 'The event for this invitation has already started');
      }
      if (invite.status === 'DECLINED') {
        throw httpError(409, 'This invitation was declined and cannot be accepted');
      }

      // The title is shared by both participants, so it must not inject a
      // language of its own: user text stays as written, and a missing part is
      // omitted. The old English "Location not specified" fallback leaked into
      // Swedish threads (and into the gated intro that quotes the title).
      const contextTitle =
        invite.type === 'EVENT'
          ? `🎉 ${redactEventText(
              invite.event?.title ?? eventFallbackTitle(invite.sender.locale),
              invite.event ?? { title: eventFallbackTitle(invite.sender.locale) }
            )}`
          : `☕ ${[invite.planType || 'Fika', invite.planWhen, invite.planLocation?.trim()]
              .filter(Boolean)
              .join(' · ')}`;

      // Canonical pair key: one chat per two people, regardless of who invited
      // whom or how many invites were exchanged.
      const pairKey = [invite.senderId, invite.recipientId].sort().join(':');
      const alreadyAccepted = invite.status === 'ACCEPTED';
      const greetingText =
        invite.planNote ||
        inviteGreeting(invite.sender.locale, invite.type === 'EVENT' ? 'EVENT' : 'PLAN');

      let conversation: { id: string } | null = null;
      let acceptedNow = false;
      let notice:
        | { id: string; type: string; data: string; createdAt: Date }
        | null = null;

      if (alreadyAccepted) {
        // Idempotent replay: do not create a second attendee or notification.
        // Still take the event lock for the visibility read, so a hide cannot
        // land between the check and the conversation lookup/creation.
        conversation = invite.event
          ? await prisma.$transaction(async (tx) => {
              await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${invite.event!.id})::bigint)::text AS locked`;
              const visible = await tx.event.findUnique({
                where: { id: invite.event!.id },
                select: { hiddenAt: true },
              });
              if (!visible || visible.hiddenAt) return null;
              const existing = await tx.chatConversation.findUnique({
                where: { pairKey },
                select: { id: true },
              });
              if (existing) return existing;
              return tx.chatConversation.create({
                data: {
                  pairKey,
                  user1Id: invite.senderId,
                  user2Id: invite.recipientId,
                  inviteId: invite.id,
                  contextType: invite.type,
                  contextTitle,
                },
                select: { id: true },
              });
            })
          : await prisma.chatConversation.findUnique({
              where: { pairKey },
              select: { id: true },
            });
        // Create the missing conversation unless its event has since been
        // cancelled; both paths are expressions so the branch is explicit.
        conversation ??= invite.event
          ? await rejectCancelledEvent()
          : await prisma.chatConversation.create({
              data: {
                pairKey,
                user1Id: invite.senderId,
                user2Id: invite.recipientId,
                inviteId: invite.id,
                contextType: invite.type,
                contextTitle,
              },
              select: { id: true },
            });
      } else {
        // The event lock, the fresh visibility/capacity checks, the invite
        // transition, the conversation, the attendee and the notification all
        // happen in this one transaction. A hide, cancellation or capacity
        // change therefore cannot land between the check and the write.
        const outcome = await prisma.$transaction(async (tx) => {
          if (invite.event) {
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${invite.event.id})::bigint)::text AS locked`;
            const fresh = await tx.event.findUnique({
              where: { id: invite.event.id },
              select: {
                hostId: true,
                hiddenAt: true,
                cancelledAt: true,
                startsAt: true,
                joinPolicy: true,
                spotsLeft: true,
              },
            });
            if (
              !fresh ||
              fresh.hiddenAt ||
              fresh.cancelledAt ||
              fresh.startsAt.getTime() <= Date.now()
            ) {
              return { kind: 'unavailable' as const };
            }
            const approvedCount = await tx.eventAttendee.count({
              where: { eventId: invite.event.id, status: 'APPROVED' },
            });
            if (fresh.spotsLeft != null && approvedCount >= fresh.spotsLeft) {
              // An already-approved attendee accepting the same invitation again
              // is idempotent; a full event must not block that replay or create
              // a second row. A new/pending guest is still rejected.
              const alreadyApproved = await tx.eventAttendee.findUnique({
                where: {
                  eventId_userId: { eventId: invite.event.id, userId: currentUserId },
                },
                select: { status: true },
              });
              if (alreadyApproved?.status !== 'APPROVED') {
                return { kind: 'full' as const };
              }
            }
            // Keep the capacity result attached to this branch; the attendee
            // write happens only after the invite claim below succeeds.
          }

          const updated = await tx.invite.updateMany({
            where: { id: invite.id, recipientId: currentUserId, status: 'PENDING' },
            data: { status: 'ACCEPTED' },
          });
          if (updated.count === 0) return { kind: 'decided' as const };

          if (invite.event) {
            const fresh = await tx.event.findUnique({
              where: { id: invite.event.id },
              select: { hostId: true, joinPolicy: true },
            });
            if (!fresh) return { kind: 'unavailable' as const };
            const autoApprove =
              fresh.joinPolicy === 'OPEN' || invite.senderId === fresh.hostId;
            // INVITE_ONLY is not a bypass for an attendee-originated invite:
            // only the host's own invitation is self-approving; every other
            // invitation still waits in the host approval queue.
            const nextStatus = autoApprove ? 'APPROVED' : 'PENDING';
            const existingAttendee = await tx.eventAttendee.findUnique({
              where: {
                eventId_userId: { eventId: invite.event.id, userId: currentUserId },
              },
              select: { status: true },
            });
            if (!existingAttendee) {
              await tx.eventAttendee.create({
                data: {
                  eventId: invite.event.id,
                  userId: currentUserId,
                  status: nextStatus,
                  decidedAt: nextStatus === 'APPROVED' ? new Date() : null,
                },
              });
              if (nextStatus === 'APPROVED') {
                await recordAttendance(tx, {
                  eventId: invite.event.id,
                  userId: currentUserId,
                  kind: 'JOINED',
                  actor: 'MEMBER',
                });
              }
            } else if (existingAttendee.status === 'PENDING') {
              await tx.eventAttendee.update({
                where: {
                  eventId_userId: { eventId: invite.event.id, userId: currentUserId },
                },
                data: {
                  status: nextStatus,
                  decidedAt: nextStatus === 'APPROVED' ? new Date() : null,
                },
              });
              if (nextStatus === 'APPROVED') {
                await recordAttendance(tx, {
                  eventId: invite.event.id,
                  userId: currentUserId,
                  kind: 'JOINED',
                  actor: 'MEMBER',
                });
              }
            }
          }

          const conv = await tx.chatConversation.upsert({
            where: { pairKey },
            update: {},
            create: {
              pairKey,
              user1Id: invite.senderId,
              user2Id: invite.recipientId,
              inviteId: invite.id,
              contextType: invite.type,
              contextTitle,
            },
            select: { id: true },
          });

          const existingMessages = await tx.message.count({
            where: { conversationId: conv.id },
          });
          if (existingMessages === 0) {
            await tx.message.createMany({
              data: [
                {
                  conversationId: conv.id,
                  senderId: invite.senderId,
                  text: greetingText,
                  isRead: false,
                  isSystem: true,
                  clientMessageId: `greeting:${invite.id}`,
                },
              ],
              skipDuplicates: true,
            });
          }

          const acceptedNotice = await tx.notification.create({
            data: {
              userId: invite.senderId,
              type: 'INVITE_ACCEPTED',
              data: JSON.stringify({
                inviteId: invite.id,
                eventId: invite.event?.id ?? null,
                acceptedByName: invite.recipient.name,
                conversationId: conv.id,
                contextTitle,
              }),
            },
            select: { id: true, type: true, data: true, createdAt: true },
          });
          return { kind: 'accepted' as const, conversation: conv, notice: acceptedNotice };
        });

        if (outcome.kind === 'full') {
          return res.status(409).json({
            success: false,
            code: 'EVENT_FULL',
            message: 'This event is full',
          });
        }
        if (outcome.kind !== 'accepted') {
          throw httpError(
            409,
            outcome.kind === 'unavailable'
              ? 'The event for this invitation was cancelled'
              : 'This invitation could not be accepted'
          );
        }
        conversation = outcome.conversation;
        notice = outcome.notice;
        acceptedNow = true;
      }

      // The durable notification is committed before this block. Emit only a
      // title-free invalidation signal and check visibility once more before
      // queuing the acceptance email.
      if (acceptedNow && notice && conversation) {
        const stillVisible = invite.event
          ? (await prisma.event.count({
              where: { id: invite.event.id, hiddenAt: null, cancelledAt: null },
            })) > 0
          : true;
        if (stillVisible) {
          emitNotificationFrame(getSocketIO(), invite.senderId, 'notification', notice);
          const sender = await prisma.user.findUnique({
            where: { id: invite.senderId },
            select: { id: true, email: true, locale: true, emailNotifications: true, deletedAt: true },
          });
          if (sender?.email && sender.emailNotifications && !sender.deletedAt) {
            const lang = isLanguage(sender.locale) ? sender.locale : 'fa';
            const mail = inviteAcceptedEmail(lang, invite.recipient.name, contextTitle);
            const dedupeKey = invite.event
              ? `invite-accepted:${invite.event.id}:${invite.id}`
              : `invite-accepted:${invite.id}`;
            try {
              await enqueueEmail({
                to: sender.email,
                subject: mail.subject,
                text: mail.text,
                kind: 'invite_accepted',
                userId: sender.id,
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
              console.error('[invites] could not queue acceptance mail:', (mailError as Error).message);
            }
          }
        }
      }

      // Emit real-time notification to the sender that their invite was accepted
      const io = getSocketIO();
      if (io) {
        io.to(invite.senderId).emit('invite_accepted', {
          inviteId: invite.id,
          acceptedByName: invite.recipient.name,
          conversationId: conversation!.id
        });
      }

      return res.status(200).json({
        success: true,
        message: alreadyAccepted
          ? 'Invitation already accepted. Chat is open.'
          : 'Invitation accepted! Chat unlocked.',
        data: {
          invite: {
            id: invite.id,
            status: 'ACCEPTED'
          },
          conversationId: conversation!.id,
          contextTitle
        }
      });
    } catch (err) {
      next(err);
    }
  },

  async declineInvite(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const currentUserId = req.user!.id;
      const { id } = req.params;

      const updated = await prisma.invite.updateMany({
        where: { id, recipientId: currentUserId, status: 'PENDING' },
        data: { status: 'DECLINED' }
      });

      if (updated.count === 0) {
        const invite = await prisma.invite.findUnique({
          where: { id },
          select: { recipientId: true, status: true }
        });

        if (!invite || invite.recipientId !== currentUserId) {
          return res.status(404).json({ success: false, message: 'Invitation not found' });
        }

        return res.status(409).json({
          success: false,
          message: `Only pending invitations can be declined (current status: ${invite.status})`
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Invitation declined'
      });
    } catch (err) {
      next(err);
    }
  }
};
