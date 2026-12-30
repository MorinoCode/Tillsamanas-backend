import { Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { serializeUser } from '../../utils/serializeUser';
import { isOfficialHostEmail } from '../../utils/officialHost';
import { getMissingProfileFields } from '../../services/profileCompleteness';
import { findCity } from '../../data/cities';
import { lockLiveUser } from '../../services/userLocks';
import { clearPendingDigest, clearPendingMemberMail } from '../../services/emailOutbox';
import { invalidateNearbyCache } from '../../services/nearbyCache';
import { invalidateUserSessionsCache } from '../../services/sessionCache';
import { parseJsonArray, splitCsv, updateProfileSchema } from './users.shared';
import { deleteMe } from './users.erasure';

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
          _count: { select: { eventRsvps: true } },
        },
      });

      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      const hasPassword = typeof user.password === 'string' && user.password.length > 0;
      const { password: _password, _count, ...profile } = user;
      const interests = splitCsv(user.interests);
      const missingProfileFields = getMissingProfileFields({
        name: user.name,
        age: user.age,
        city: user.city,
        interests,
      });

      return res.status(200).json({
        success: true,
        data: {
          ...profile,
          hasPassword,
          photos: parseJsonArray(user.photos),
          languages: splitCsv(user.languages),
          interests,
          canHostExclusive: isOfficialHostEmail(user.email),
          eventsJoinedCount: _count.eventRsvps,
          missingProfileFields,
          profileComplete: missingProfileFields.length === 0,
        },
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
      if (parsed.weeklyDigest !== undefined) updateData.weeklyDigest = parsed.weeklyDigest;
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

      const updated = await prisma.$transaction(async (tx) => {
        if (!(await lockLiveUser(tx, userId))) return null;
        if (parsed.onboardingCompleted === true) {
          const current =
            typeof tx.user.findUnique === 'function'
              ? await tx.user.findUnique({
                  where: { id: userId },
                  select: { name: true, age: true, city: true, interests: true },
                })
              : null;
          const resulting = {
            name: parsed.name !== undefined ? parsed.name : current?.name,
            age: parsed.age !== undefined ? parsed.age : current?.age,
            city:
              parsed.city !== undefined
                ? (updateData.city as string)
                : current?.city,
            interests:
              parsed.interests !== undefined
                ? parsed.interests
                : current?.interests,
          };
          // Never mark onboarding complete if any required profile field is still missing.
          if (!current || getMissingProfileFields(resulting).length === 0) {
            updateData.onboardingCompletedAt = new Date();
          }
        }
        return tx.user.update({
          where: { id: userId },
          data: updateData,
          // The profile screen shows this count. Returning a profile without it
          // made the number fall back to the current feed after every save.
          include: { _count: { select: { eventRsvps: true } } },
        });
      });
      if (!updated) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }
      await invalidateNearbyCache();
      await invalidateUserSessionsCache(userId);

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

      if (parsed.weeklyDigest === false) await clearPendingDigest(updated.id);

      const hasPassword = typeof updated.password === 'string' && updated.password.length > 0;
      const { password: _password, _count, ...profile } = updated;
      const updatedInterests = splitCsv(updated.interests);
      const missingProfileFields = getMissingProfileFields({
        name: updated.name,
        age: updated.age,
        city: updated.city,
        interests: updatedInterests,
      });

      return res.status(200).json({
        success: true,
        message: 'Profile updated successfully',
        data: {
          ...profile,
          hasPassword,
          photos: parseJsonArray(updated.photos),
          languages: splitCsv(updated.languages),
          interests: updatedInterests,
          canHostExclusive: isOfficialHostEmail(updated.email),
          eventsJoinedCount: _count.eventRsvps,
          missingProfileFields,
          profileComplete: missingProfileFields.length === 0,
        },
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
        eventMessages,
      ] = await Promise.all([
        prisma.event.findMany({
          where: { hostId: userId, hiddenAt: null },
          orderBy: { startsAt: 'desc' },
          select: { id: true, title: true, startsAt: true, endsAt: true, city: true, venue: true, isDemo: true },
        }),
        prisma.eventAttendee.findMany({
          where: { userId, event: { hiddenAt: null } },
          orderBy: { joinedAt: 'desc' },
          select: {
            joinedAt: true,
            event: { select: { id: true, title: true, startsAt: true, city: true } },
          },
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
          select: { id: true, type: true, status: true, createdAt: true, planType: true, planWhen: true, planLocation: true, planNote: true },
        }),
        prisma.invite.findMany({
          where: { recipientId: userId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, type: true, status: true, createdAt: true, planType: true, planWhen: true, planLocation: true, planNote: true },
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
              select: { id: true, senderId: true, text: true, createdAt: true, isRead: true },
            },
          },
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
            resolvedAt: true,
          },
        }),
        prisma.notification.findMany({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, type: true, data: true, readAt: true, createdAt: true },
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
            revokedAt: true,
          },
        }),
        prisma.eventChatMessage.findMany({
          where: { senderId: userId, systemType: null, deletedAt: null },
          orderBy: { createdAt: 'desc' },
          select: { id: true, eventId: true, channel: true, text: true, createdAt: true, editedAt: true },
        }),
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
        eventMessages,
        reports,
        notifications,
        sessions,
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

  deleteMe,
};
