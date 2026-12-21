import { Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { serializeUser } from '../../utils/serializeUser';
import { sendMail } from '../../services/mailer';
import { accountDeletedEmail } from '../../services/emailTemplates';
import { isLanguage } from '../../services/lang';
import { findCity } from '../../data/cities';
import { cancelUpcomingEventsForHost } from '../../services/accountDeletion';
import { clearPendingMemberMail } from '../../services/emailOutbox';
import { clearRefreshCookie } from '../../services/refreshCookie';
import { parseJsonArray, splitCsv, updateProfileSchema } from './users.shared';

/** Notification payloads are JSON strings in the database. */
function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

/** The member's own profile, data export and erasure. */
export const profileMethods = {
  async getMe(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: {
          _count: { select: { eventRsvps: true } }
        }
      });

      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      const { password: _password, _count, ...profile } = user;

      return res.status(200).json({
        success: true,
        data: {
          ...profile,
          photos: parseJsonArray(user.photos),
          languages: splitCsv(user.languages),
          interests: splitCsv(user.interests),
          eventsJoinedCount: _count.eventRsvps
        }
      });
    } catch (err) {
      next(err);
    }
  },

  async updateMe(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const parsed = updateProfileSchema.parse(req.body);

      const updateData: Prisma.UserUpdateInput = {};
      if (parsed.name !== undefined) updateData.name = parsed.name;
      if (parsed.city !== undefined) {
        if (!parsed.city) {
          updateData.city = '';
          updateData.latitude = null;
          updateData.longitude = null;
        } else {
          const city = findCity(parsed.city);
          if (!city) {
            return res.status(400).json({
              success: false,
              message: 'Choose a city from the list',
            });
          }
          updateData.city = city.name;
          updateData.latitude = city.latitude;
          updateData.longitude = city.longitude;
        }
      }
      if (parsed.age !== undefined) updateData.age = parsed.age;
      if (parsed.bio !== undefined) updateData.bio = parsed.bio;
      if (parsed.isPrivateMode !== undefined) updateData.isPrivateMode = parsed.isPrivateMode;
      if (parsed.isHosting !== undefined) updateData.isHosting = parsed.isHosting;
      if (parsed.emailNotifications !== undefined) {
        updateData.emailNotifications = parsed.emailNotifications;
      }
      if (parsed.eventReminders !== undefined) updateData.eventReminders = parsed.eventReminders;
      if (parsed.locale !== undefined) updateData.locale = parsed.locale;
      if (parsed.interests !== undefined) {
        updateData.interests = Array.isArray(parsed.interests)
          ? parsed.interests.join(',')
          : parsed.interests;
      }
      if (parsed.languages !== undefined) {
        updateData.languages = Array.isArray(parsed.languages)
          ? parsed.languages.join(',')
          : parsed.languages;
      }
      if (parsed.avatarUrl) {
        updateData.avatarUrl = parsed.avatarUrl;
        updateData.photos = JSON.stringify([parsed.avatarUrl]);
      }

      const updated = await prisma.user.update({
        where: { id: userId },
        data: updateData,
        // The profile screen shows this count. Returning a profile without it
        // made the number fall back to the current feed after every save.
        include: { _count: { select: { eventRsvps: true } } }
      });

      if (updated.email && (parsed.emailNotifications === false || parsed.eventReminders === false)) {
        // Opting out must cancel mail already queued, not only stop future
        // scans. Turning off reminders alone clears reminders; turning off
        // email notifications clears every member-facing kind. Security mail
        // and team alerts are never governed by these preferences.
        await clearPendingMemberMail(
          updated.email,
          // Use the persisted preference, not just this request's body: a
          // member whose notifications were already off must not keep queued
          // lifecycle mail when they later disable reminders.
          updated.emailNotifications !== false
        );
      }

      const { password: _password, _count, ...profile } = updated;

      return res.status(200).json({
        success: true,
        message: 'Profile updated successfully',
        data: {
          ...profile,
          photos: parseJsonArray(updated.photos),
          languages: splitCsv(updated.languages),
          interests: splitCsv(updated.interests),
          eventsJoinedCount: _count.eventRsvps
        }
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * GDPR data export: the member's profile, activity, reports, notifications
   * and session metadata as JSON. It never includes token hashes, another
   * member's private data, or moderator-only report fields.
   */
  async exportMe(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      const [
        hostedEvents,
        rsvps,
        attendanceRecords,
        invitesSent,
        invitesReceived,
        conversations,
        reports,
        rawNotifications,
        sessions,
      ] = await Promise.all([
        prisma.event.findMany({
          where: { hostId: userId, hiddenAt: null },
          orderBy: { startsAt: 'desc' },
          select: { id: true, title: true, startsAt: true, endsAt: true, city: true, venue: true, isDemo: true }
        }),
        prisma.eventAttendee.findMany({
          where: { userId, event: { hiddenAt: null } },
          orderBy: { joinedAt: 'desc' },
          select: {
            joinedAt: true,
            event: { select: { id: true, title: true, startsAt: true, city: true } }
          }
        }),
        prisma.attendanceRecord.findMany({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          select: {
            kind: true,
            actor: true,
            leadMinutes: true,
            createdAt: true,
            event: { select: { id: true, title: true, startsAt: true } },
          },
        }),
        prisma.invite.findMany({
          where: { senderId: userId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, type: true, status: true, createdAt: true, planType: true, planWhen: true, planLocation: true, planNote: true }
        }),
        prisma.invite.findMany({
          where: { recipientId: userId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, type: true, status: true, createdAt: true, planType: true, planWhen: true, planLocation: true, planNote: true }
        }),
        prisma.chatConversation.findMany({
          where: { OR: [{ user1Id: userId }, { user2Id: userId }] },
          orderBy: { updatedAt: 'desc' },
          select: {
            id: true,
            contextType: true,
            contextTitle: true,
            createdAt: true,
            messages: {
              where: { hiddenAt: null },
              orderBy: { createdAt: 'asc' },
              select: { id: true, senderId: true, text: true, createdAt: true, isRead: true }
            }
          }
        }),
        prisma.report.findMany({
          where: { reporterId: userId },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            targetType: true,
            targetId: true,
            reason: true,
            details: true,
            status: true,
            createdAt: true,
            resolvedAt: true
          }
        }),
        prisma.notification.findMany({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, type: true, data: true, readAt: true, createdAt: true }
        }),
        prisma.session.findMany({
          where: { userId },
          orderBy: [{ lastUsedAt: 'desc' }, { createdAt: 'desc' }],
          select: {
            id: true,
            userAgent: true,
            createdAt: true,
            lastUsedAt: true,
            expiresAt: true,
            revokedAt: true
          }
        })
      ]);
      const notifications = rawNotifications.map((notification) => ({
        ...notification,
        data: parseJson(notification.data),
      }));

      const payload = {
        exportedAt: new Date().toISOString(),
        note: 'This file contains the data Tillsamanas stores about your account.',
        account: serializeUser(user),
        hostedEvents,
        rsvps,
        attendanceRecords,
        invitesSent,
        invitesReceived,
        conversations,
        reports,
        notifications,
        sessions
      };

      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="tillsamanas-export-${new Date().toISOString().slice(0, 10)}.json"`
      );
      return res.status(200).send(JSON.stringify(payload, null, 2));
    } catch (err) {
      next(err);
    }
  },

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
  async deleteMe(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { password, lang } = z
        .object({
          password: z.string().min(1, 'Password is required'),
          lang: z.string().optional()
        })
        .parse(req.body);
      const userId = req.user!.id;

      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, password: true, email: true, deletedAt: true }
      });
      if (!user || user.deletedAt) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      const valid = await bcrypt.compare(password, user.password ?? '');
      if (!valid) {
        return res.status(403).json({ success: false, message: 'Password is incorrect' });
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
        const [sentInvites, receivedInvites] = await Promise.all([
          tx.invite.findMany({ where: { senderId: userId }, select: { id: true, type: true } }),
          tx.invite.findMany({ where: { recipientId: userId }, select: { id: true } }),
        ]);
        const sentInviteIds = sentInvites.map((invite) => invite.id);
        const receivedInviteIds = receivedInvites.map((invite) => invite.id);
        const planInviteIds = sentInvites
          .filter((invite) => invite.type === 'PLAN')
          .map((invite) => invite.id);
        const [hostReviews, authoredReports, appeals] = await Promise.all([
          tx.hostReviewRequest.findMany({ where: { userId }, select: { id: true } }),
          tx.report.findMany({ where: { reporterId: userId }, select: { id: true } }),
          tx.moderationAppeal.findMany({ where: { userId }, select: { id: true } }),
        ]);
        const hostReviewIds = hostReviews.map((request) => request.id);
        const authoredReportIds = authoredReports.map((report) => report.id);
        const appealIds = appeals.map((appeal) => appeal.id);

        // Notifications live in other members' inboxes. Keep the notice but
        // replace the departing member's display name in the JSON payload.
        const inviteNotices = await tx.notification.findMany({
          where: {
            userId: { not: userId },
            type: { in: ['INVITE_RECEIVED', 'INVITE_ACCEPTED'] },
          },
          select: { id: true, data: true },
        });
        for (const notice of inviteNotices) {
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(notice.data);
          } catch {
            continue;
          }
          const inviteId = typeof data.inviteId === 'string' ? data.inviteId : null;
          if (!inviteId) continue;
          let changed = false;
          if (sentInviteIds.includes(inviteId) && typeof data.senderName === 'string') {
            data.senderName = 'Deleted member';
            changed = true;
          }
          if (receivedInviteIds.includes(inviteId) && typeof data.acceptedByName === 'string') {
            data.acceptedByName = 'Deleted member';
            changed = true;
          }
          if (changed) {
            await tx.notification.update({
              where: { id: notice.id },
              data: { data: JSON.stringify(data) },
            });
          }
        }

        // The member's own content goes; the other participant's history stays.
        await tx.message.deleteMany({ where: { senderId: userId } });
        await tx.eventAttendee.deleteMany({ where: { userId } });
        await tx.session.deleteMany({ where: { userId } });
        await tx.authToken.deleteMany({ where: { userId } });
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
          where: { OR: [{ blockerId: userId }, { blockedId: userId }] }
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
        if (user.email) {
          await tx.emailOutbox.deleteMany({ where: { to: user.email.toLowerCase() } });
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
        const accountMailKeys = [
          ...hostReviewIds.map((id) => 'host-review:' + id),
          ...authoredReportIds.map((id) => 'report:' + id),
          ...appealIds.map((id) => 'appeal:' + id),
          ...appealIds.map((id) => 'appeal-outcome:' + id),
          ...sentInviteIds.map((id) => 'invite-received:' + id),
          ...receivedInviteIds.map((id) => 'invite-accepted:' + id),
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
            deletedAt: new Date()
          }
        });
      });

      if (user.email) {
        try {
          const mail = accountDeletedEmail(isLanguage(lang) ? lang : 'en');
          await sendMail({ to: user.email, ...mail });
        } catch (mailError) {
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
  },
};
