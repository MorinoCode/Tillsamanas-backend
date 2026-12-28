import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { recordAttendance } from '../../services/attendanceHistory';
import { emitEventChatChanged } from '../../services/eventSystemMessages';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { getSocketIO } from '../chat/chat.gateway';
import { httpError } from '../../utils/httpError';
import { deliverRsvpNotice } from '../../services/rsvpNotices';
import { enqueueEmail } from '../../services/emailOutbox';
import { inviteAcceptedEmail } from '../../services/emailTemplates';
import { isLanguage } from '../../services/lang';
import { redactEventText } from '../../services/eventVisibility';
import { emitNotificationFrame } from '../../services/notificationFrames';
import { eventFallbackTitle, inviteGreeting } from '../../services/inviteCopy';
import { lockUserPair } from '../../services/userLocks';
import { rejectCancelledEvent, SAFE_SENDER_SELECT } from './invites.shared';

/**
 * Accepting an invite unlocks the chat. There is exactly one conversation per
 * user pair (`pairKey`), so exchanging several invites never duplicates the
 * thread, and accepting the same invite twice is idempotent.
 */
export async function acceptInvite(req: AuthenticatedRequest, res: Response, next: NextFunction) {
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
          },
        },
      },
    });

    if (!invite) throw httpError(404, 'Invitation not found');
    if (invite.recipientId !== currentUserId) {
      throw httpError(403, 'Unauthorized to accept this invitation');
    }
    const blocked = await prisma.block.findFirst({
      where: {
        OR: [
          { blockerId: invite.senderId, blockedId: currentUserId },
          { blockerId: currentUserId, blockedId: invite.senderId },
        ],
      },
      select: { id: true },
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
    let blockedReplay = false;
    let pairBlockedReplay = false;
    let notice:
      | { id: string; type: string; data: string; createdAt: Date }
      | null = null;
    let hostRsvpRequest:
      | { hostId: string; eventId: string; notice: { id: string; type: string; data: string; createdAt: Date } }
      | null = null;

    if (alreadyAccepted) {
      // Idempotent replay: do not create a second attendee or notification.
      // Take the pair lock (before the event lock) and recheck the block
      // inside the transaction so a block that lands after the precheck
      // cannot replay an accepted invitation or recreate its conversation.
      conversation = await prisma.$transaction(async (tx) => {
        await lockUserPair(tx, invite.senderId, currentUserId);
        const pairBlocked = await tx.block.findFirst({
          where: {
            OR: [
              { blockerId: invite.senderId, blockedId: currentUserId },
              { blockerId: currentUserId, blockedId: invite.senderId },
            ],
          },
          select: { id: true },
        });
        if (pairBlocked) {
          if (invite.event) blockedReplay = true;
          else pairBlockedReplay = true;
          return null;
        }
        if (invite.event) {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${invite.event.id})::bigint)::text AS locked`;
          const visible = await tx.event.findUnique({
            where: { id: invite.event.id },
            select: { hiddenAt: true, hostId: true },
          });
          if (!visible || visible.hiddenAt) return null;
          const hostBlocked = await tx.block.findFirst({
            where: {
              OR: [
                { blockerId: currentUserId, blockedId: visible.hostId },
                { blockerId: visible.hostId, blockedId: currentUserId },
              ],
            },
            select: { id: true },
          });
          if (hostBlocked) {
            blockedReplay = true;
            return null;
          }
        }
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
      });
      if (blockedReplay) {
        return res.status(403).json({
          success: false,
          code: 'EVENT_BLOCKED_ATTENDEE',
          message: 'This event is not available because someone attending is blocked',
        });
      }
      if (pairBlockedReplay) {
        return res.status(403).json({
          success: false,
          code: 'INVITATION_BLOCKED',
          message: 'This invitation is not available',
        });
      }
      if (!conversation) return await rejectCancelledEvent();
    } else {
      // The event lock, the fresh visibility/capacity checks, the invite
      // transition, the conversation, the attendee and the notification all
      // happen in this one transaction. A hide, cancellation or capacity
      // change therefore cannot land between the check and the write.
      const outcome = await prisma.$transaction(async (tx) => {
        await lockUserPair(tx, invite.senderId, currentUserId);
        const pairBlocked = await tx.block.findFirst({
          where: {
            OR: [
              { blockerId: invite.senderId, blockedId: currentUserId },
              { blockerId: currentUserId, blockedId: invite.senderId },
            ],
          },
          select: { id: true },
        });
        if (pairBlocked) {
          return invite.event
            ? { kind: 'blocked' as const }
            : { kind: 'pair_blocked' as const };
        }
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
          // The host<->recipient block is checked against the fresh hostId,
          // not the host's attendee row (which the host can delete).
          const hostBlocked = await tx.block.findFirst({
            where: {
              OR: [
                { blockerId: currentUserId, blockedId: fresh.hostId },
                { blockerId: fresh.hostId, blockedId: currentUserId },
              ],
            },
            select: { id: true },
          });
          if (hostBlocked) return { kind: 'blocked' as const };
          // Accepting an invitation must not seat a blocked pair together;
          // the same rule guards direct RSVP joins.
          const blockedAttendee = await tx.eventAttendee.findFirst({
            where: {
              eventId: invite.event.id,
              userId: { not: currentUserId },
              status: 'APPROVED',
              user: {
                OR: [
                  { blocksMade: { some: { blockedId: currentUserId } } },
                  { blocksReceived: { some: { blockerId: currentUserId } } },
                ],
              },
            },
            select: { id: true },
          });
          if (blockedAttendee) return { kind: 'blocked' as const };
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

        let pendingHostNotice:
          | { hostId: string; eventId: string; notice: { id: string; type: string; data: string; createdAt: Date } }
          | null = null;
        if (invite.event) {
          const fresh = await tx.event.findUnique({
            where: { id: invite.event.id },
            select: { hostId: true, joinPolicy: true, title: true },
          });
          if (!fresh) return { kind: 'unavailable' as const };
          const isHostInvite = invite.senderId === fresh.hostId;
          const autoApprove = fresh.joinPolicy === 'OPEN' || isHostInvite;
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
          let becamePending = false;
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
            } else {
              becamePending = true;
            }
          } else if (
            existingAttendee.status === 'PENDING' ||
            (existingAttendee.status === 'REJECTED' && isHostInvite)
          ) {
            await tx.eventAttendee.update({
              where: {
                eventId_userId: { eventId: invite.event.id, userId: currentUserId },
              },
              data: {
                status: nextStatus,
                decidedAt: nextStatus === 'APPROVED' ? new Date() : null,
                ...(existingAttendee.status === 'REJECTED' ? { decisionReason: null } : {}),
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

          if (becamePending) {
            const rsvpNotice = await tx.notification.create({
              data: {
                userId: fresh.hostId,
                type: 'EVENT_RSVP_REQUESTED',
                data: JSON.stringify({
                  eventId: invite.event.id,
                  eventTitle: fresh.title,
                  requesterId: currentUserId,
                  requesterName: invite.recipient.name,
                }),
              },
              select: { id: true, type: true, data: true, createdAt: true },
            });
            pendingHostNotice = {
              hostId: fresh.hostId,
              eventId: invite.event.id,
              notice: rsvpNotice,
            };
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
        return {
          kind: 'accepted' as const,
          conversation: conv,
          notice: acceptedNotice,
          hostRsvpRequest: pendingHostNotice,
        };
      });

      if (outcome.kind === 'pair_blocked') {
        return res.status(403).json({
          success: false,
          code: 'INVITATION_BLOCKED',
          message: 'This invitation is not available',
        });
      }
      if (outcome.kind === 'blocked') {
        return res.status(403).json({
          success: false,
          code: 'EVENT_BLOCKED_ATTENDEE',
          message: 'This event is not available because someone attending is blocked',
        });
      }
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
      hostRsvpRequest = outcome.hostRsvpRequest;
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
        if (invite.event) emitEventChatChanged(invite.event.id);
        emitNotificationFrame(getSocketIO(), invite.senderId, 'notification', notice);
        if (hostRsvpRequest) {
          emitNotificationFrame(
            getSocketIO(),
            hostRsvpRequest.hostId,
            'event_notification',
            hostRsvpRequest.notice
          );
          getSocketIO()?.to(hostRsvpRequest.hostId).emit('event_changed', {
            eventId: hostRsvpRequest.eventId,
            kind: 'EVENT_RSVP_REQUESTED',
          });
          await deliverRsvpNotice(hostRsvpRequest.hostId, hostRsvpRequest.notice);
        }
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

    // Emit real-time notification to the sender only when this request
    // actually accepted the invite; replays must not re-notify.
    const io = getSocketIO();
    if (acceptedNow && io) {
      io.to(invite.senderId).emit('invite_accepted', {
        inviteId: invite.id,
        acceptedByName: invite.recipient.name,
        conversationId: conversation!.id,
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
          status: 'ACCEPTED',
        },
        conversationId: conversation!.id,
        contextTitle,
      },
    });
  } catch (err) {
    next(err);
  }
}
