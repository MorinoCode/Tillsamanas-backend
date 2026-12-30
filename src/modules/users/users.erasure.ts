import { Response, NextFunction } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { sendMail } from '../../services/mailer';
import { accountDeletedEmail } from '../../services/emailTemplates';
import { isLanguage } from '../../services/lang';
import { cancelUpcomingEventsForHost } from '../../services/accountDeletion';
import { invalidatePublicCache } from '../../middlewares/publicCache';
import { invalidateNearbyCache } from '../../services/nearbyCache';
import { invalidateUserSessionsCache } from '../../services/sessionCache';
import { deleteLocalUploadByUrl } from '../../services/imageUpload';
import { clearRefreshCookie } from '../../services/refreshCookie';
import { disconnectSessionSockets, getSocketIO } from '../chat/chat.gateway';
import { getAllowedGoogleClientIds, verifyGoogleIdToken } from '../auth/auth.google';
import { getAllowedAppleClientIds, verifyAppleIdToken } from '../auth/auth.apple';

/**
 * Right to erasure, implemented as an anonymous tombstone instead of a hard
 * delete.
 *
 * A hard delete used to cascade into events this member hosted and into every
 * conversation they participated in. One person leaving therefore erased
 * other people's gatherings and chat history. The row now stays with no PII:
 * upcoming hosted events are cancelled and attendees notified, past events
 * keep a "former member" host, and shared threads remain readable by the other
 * participant without this member's messages.
 */
export async function deleteMe(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const { password, googleIdToken, appleIdToken, confirmPhrase, lang } = z
      .object({
        password: z.string().min(1).optional(),
        googleIdToken: z.string().min(20).max(4096).optional(),
        appleIdToken: z.string().min(20).max(8192).optional(),
        confirmPhrase: z.string().trim().optional(),
        lang: z.string().optional(),
      })
      .refine((v) => Boolean(v.password || v.googleIdToken || v.appleIdToken || v.confirmPhrase), {
        message: 'Password or confirmation is required',
      })
      .parse(req.body);
    const userId = req.user!.id;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        password: true,
        googleId: true,
        appleId: true,
        email: true,
        avatarUrl: true,
        deletedAt: true,
      },
    });
    if (!user || user.deletedAt) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    if (user.password) {
      const valid = password ? await bcrypt.compare(password, user.password) : false;
      if (!valid) {
        return res.status(403).json({ success: false, message: 'Password is incorrect' });
      }
    } else if (user.googleId && googleIdToken && getAllowedGoogleClientIds().length > 0) {
      const verified = await verifyGoogleIdToken(googleIdToken, getAllowedGoogleClientIds());
      if (!verified || verified.sub !== user.googleId) {
        return res.status(403).json({ success: false, message: 'Re-authentication failed' });
      }
    } else if (user.appleId && appleIdToken && getAllowedAppleClientIds().length > 0) {
      const verified = await verifyAppleIdToken(appleIdToken, getAllowedAppleClientIds());
      if (!verified || verified.sub !== user.appleId) {
        return res.status(403).json({ success: false, message: 'Re-authentication failed' });
      }
    } else if ((user.googleId || user.appleId) && confirmPhrase?.toUpperCase() === 'DELETE') {
      // Apple App Store Guideline 5.1.1(v) & Google Play Account Deletion Policy:
      // Passwordless OAuth accounts must be able to delete their account in-app
      // over their authenticated session without being blocked by a password prompt.
    } else {
      return res.status(403).json({ success: false, message: 'Confirmation is incorrect' });
    }

    // Cancel upcoming hosted events first: this needs the member's row and
    // the attendee list, and it is the part that prevents people arriving at
    // an event whose host has disappeared.
    try {
      await cancelUpcomingEventsForHost(userId);
    } catch (cancelError) {
      console.error('[account] could not cancel hosted events:', (cancelError as Error).message);
      return res.status(503).json({
        success: false,
        message: 'Account deletion could not finish. Please try again.',
      });
    }

    await prisma.$transaction(async (tx) => {
      // Serialize erasure with in-flight sign-in, reset-token issuance and
      // email-change requests. They take this per-user advisory lock and/or
      // lock this row before writing rows that erasure must not leave behind.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))::text AS locked`;
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
      const [sentInvites, receivedInvites] = await Promise.all([
        tx.invite.findMany({
          where: { senderId: userId },
          select: { id: true, type: true, eventId: true },
        }),
        tx.invite.findMany({
          where: { recipientId: userId },
          select: { id: true, eventId: true },
        }),
      ]);
      const sentInviteIds = sentInvites.map((invite) => invite.id);
      const receivedInviteIds = receivedInvites.map((invite) => invite.id);
      const planInviteIds = sentInvites
        .filter((invite) => invite.type === 'PLAN')
        .map((invite) => invite.id);
      const [hostReviews, authoredReports, appeals, hostedEvents] = await Promise.all([
        tx.hostReviewRequest.findMany({ where: { userId }, select: { id: true } }),
        tx.report.findMany({ where: { reporterId: userId }, select: { id: true } }),
        tx.moderationAppeal.findMany({ where: { userId }, select: { id: true } }),
        tx.event.findMany({ where: { hostId: userId }, select: { id: true } }),
      ]);
      const hostReviewIds = hostReviews.map((request) => request.id);
      const hostedEventIds = new Set(hostedEvents.map((hosted) => hosted.id));
      const authoredReportIds = authoredReports.map((report) => report.id);
      const appealIds = appeals.map((appeal) => appeal.id);

      // Notifications live in other members' inboxes. Keep the notice but
      // replace the departing member's display name in the JSON payload.
      const notices = await tx.notification.findMany({
        where: {
          userId: { not: userId },
          type: {
            in: [
              'INVITE_RECEIVED',
              'INVITE_ACCEPTED',
              'EVENT_RSVP_REQUESTED',
              'EVENT_RSVP_APPROVED',
              'EVENT_RSVP_REJECTED',
            ],
          },
        },
        select: { id: true, type: true, data: true },
      });
      for (const notice of notices) {
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(notice.data);
        } catch {
          continue;
        }
        let changed = false;
        if (notice.type === 'EVENT_RSVP_REQUESTED') {
          if (data.requesterId === userId && typeof data.requesterName === 'string') {
            data.requesterName = 'Deleted member';
            changed = true;
          }
        } else if (
          notice.type === 'EVENT_RSVP_APPROVED' ||
          notice.type === 'EVENT_RSVP_REJECTED'
        ) {
          // The host's decision reason is their free text. It must not stay
          // in an attendee's inbox once the host is erased.
          if (
            typeof data.eventId === 'string' &&
            hostedEventIds.has(data.eventId) &&
            typeof data.reason === 'string'
          ) {
            data.reason = null;
            changed = true;
          }
        } else {
          const inviteId = typeof data.inviteId === 'string' ? data.inviteId : null;
          if (inviteId) {
            if (sentInviteIds.includes(inviteId) && typeof data.senderName === 'string') {
              data.senderName = 'Deleted member';
              changed = true;
            }
            if (receivedInviteIds.includes(inviteId) && typeof data.acceptedByName === 'string') {
              data.acceptedByName = 'Deleted member';
              changed = true;
            }
          }
        }
        if (changed) {
          await tx.notification.update({
            where: { id: notice.id },
            data: { data: JSON.stringify(data) },
          });
        }
      }

      // An event created while erasure waited for its lock is cancelled in
      // the same transaction. The pre-scan above already notified guests of
      // older events; this closes the window without relying on a second
      // best-effort pass after commit.
      await tx.event.updateMany({
        where: { hostId: userId, cancelledAt: null, startsAt: { gt: new Date() } },
        data: { cancelledAt: new Date() },
      });
      // The member's own content goes; the other participant's history stays.
      await tx.message.deleteMany({ where: { senderId: userId } });
      await tx.eventAttendee.deleteMany({ where: { userId } });
      if (hostedEventIds.size > 0) {
        await tx.eventAttendee.updateMany({
          where: {
            eventId: { in: [...hostedEventIds] },
            decisionReason: { not: null },
          },
          data: { decisionReason: null },
        });
      }
      await tx.session.deleteMany({ where: { userId } });
      await tx.authToken.deleteMany({ where: { userId } });
      // Erasure removes pending email-change addresses, device history,
      // push subscriptions, bookmarks, follows and event chat messages.
      await tx.emailChangeRequest.deleteMany({ where: { userId } });
      await tx.knownDevice.deleteMany({ where: { userId } });
      await tx.pushSubscription.deleteMany({ where: { userId } });
      await tx.eventBookmark.deleteMany({ where: { userId } });
      await tx.hostFollow.deleteMany({
        where: { OR: [{ followerId: userId }, { hostId: userId }] },
      });
      await tx.eventChatMessage.deleteMany({ where: { senderId: userId } });
      await tx.eventMute.deleteMany({ where: { userId } });
      await tx.notification.deleteMany({ where: { userId } });
      // A pending invitation must not outlive the account: accepting it would
      // open a conversation with somebody who can no longer answer. Accepted
      // invites stay because the shared conversation is anchored to them.
      await tx.invite.deleteMany({
        where: {
          status: { not: 'ACCEPTED' },
          OR: [{ senderId: userId }, { recipientId: userId }],
        },
      });
      await tx.block.deleteMany({
        where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
      });
      // A review note is member-authored free text and can contain contact
      // details. Delete the queue row entirely rather than retaining it.
      await tx.hostReviewRequest.deleteMany({ where: { userId } });
      // An appeal message is member-authored free text too, and the row also
      // snapshots the suspension reason. Erasure must not leave either behind.
      await tx.moderationAppeal.deleteMany({ where: { userId } });

      // A report's `details` field is free text authored by the reporter.
      // Reports about the departing member remain as third-party evidence.
      await tx.report.updateMany({
        where: { reporterId: userId },
        data: { details: null },
      });

      // Accepted invitations stay for the shared conversation invariant, but
      // the plan fields and plan-derived conversation title are their text.
      if (sentInviteIds.length > 0) {
        await tx.invite.updateMany({
          where: { id: { in: sentInviteIds } },
          data: { planType: null, planWhen: null, planLocation: null, planNote: null },
        });
      }
      if (planInviteIds.length > 0) {
        await tx.chatConversation.updateMany({
          where: { inviteId: { in: planInviteIds } },
          data: { contextTitle: 'Conversation' },
        });
      }

      // Emails already queued to the member, or emails about their invitation
      // that contain their name and plan text, must not outlive the account.
      // Match queued recipients case-insensitively (legacy rows can store a
      // mixed-case address) and by owner so a row without the address is
      // still removed.
      await tx.emailOutbox.deleteMany({
        where: {
          OR: [
            ...(user.email
              ? [{ to: { equals: user.email, mode: 'insensitive' as const } }]
              : []),
            { userId },
          ],
        },
      });
      if (user.email) {
        await tx.emailSuppression.deleteMany({
          where: { email: { equals: user.email, mode: 'insensitive' } },
        });
        // The complaint and bounce event logs are address history too; they
        // must not outlive the erased account just because they are
        // append-only for their rate windows.
        await tx.emailComplaint.deleteMany({
          where: { email: { equals: user.email, mode: 'insensitive' } },
        });
        await tx.emailBounce.deleteMany({
          where: { email: { equals: user.email, mode: 'insensitive' } },
        });
      }
      // RSVP mail to a host names the requester, and an answer can carry the
      // host's own words.
      await tx.emailOutbox.deleteMany({
        where: {
          kind: 'event_rsvp',
          OR: [
            { dedupeKey: { contains: `:${userId}:` } },
            ...[...hostedEventIds].map((id) => ({
              dedupeKey: { startsWith: `event-rsvp:${id}:` },
            })),
          ],
        },
      });
      const accountMailKeys = [
        ...hostReviewIds.map((id) => 'host-review:' + id),
        ...authoredReportIds.map((id) => 'report:' + id),
        ...appealIds.map((id) => 'appeal:' + id),
        ...appealIds.map((id) => 'appeal-outcome:' + id),
        // Event invitations use an event-scoped dedupe key; plan invitations
        // use the bare form. Remove both so a queued invitation naming the
        // erased member cannot be delivered after erasure.
        ...sentInvites.flatMap((invite) => [
          'invite-received:' + invite.id,
          ...(invite.eventId ? ['invite-received:' + invite.eventId + ':' + invite.id] : []),
        ]),
        ...receivedInvites.flatMap((invite) => [
          'invite-accepted:' + invite.id,
          ...(invite.eventId ? ['invite-accepted:' + invite.eventId + ':' + invite.id] : []),
        ]),
      ];
      if (accountMailKeys.length > 0) {
        await tx.emailOutbox.deleteMany({ where: { dedupeKey: { in: accountMailKeys } } });
      }

      await tx.user.update({
        where: { id: userId },
        data: {
          email: null,
          phone: null,
          password: null,
          googleId: null,
          appleId: null,
          name: 'Deleted member',
          age: null,
          avatarUrl: '/assets/images/avatar-placeholder.png',
          photos: '[]',
          city: '',
          latitude: null,
          longitude: null,
          languages: '',
          bio: '',
          interests: '',
          isPrivateMode: true,
          isVerified: false,
          isHosting: false,
          isDemo: false,
          canHostOverride: false,
          emailNotifications: false,
          eventReminders: false,
          weeklyDigest: false,
          suspendedAt: null,
          suspendedUntil: null,
          suspensionReason: null,
          suspendedBy: null,
          deletedAt: new Date(),
        },
      });
    });

    // A raced cancellation in the transaction must also evict any feed entry
    // cached between event creation and the tombstone commit.
    await invalidatePublicCache();
    await invalidateNearbyCache();
    await invalidateUserSessionsCache(userId);
    await deleteLocalUploadByUrl(user.avatarUrl);

    // Erasure deleted every session row; close already-open sockets at once
    // so the erased account cannot keep receiving room events until the
    // gateway's periodic sweep runs.
    const io = getSocketIO();
    if (io) {
      await disconnectSessionSockets(io, userId, {});
    }

    if (user.email) {
      try {
        const mail = accountDeletedEmail(isLanguage(lang) ? lang : 'en');
        await sendMail({ to: user.email, ...mail });
      } catch {
        // Deletion is complete. A receipt failure must not invite a retry.
        console.error('[mail] account deletion receipt failed');
      }
    }

    clearRefreshCookie(res);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, message: 'Account deleted' });
  } catch (err) {
    next(err);
  }
}
