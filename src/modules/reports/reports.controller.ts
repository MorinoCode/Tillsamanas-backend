import { Response, NextFunction } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { authorizeEventChannel } from '../events/events.chat';
import { REPORT_REASONS, type ReportReason } from '../../services/guidelines';
import { config } from '../../config';
import { enqueueEmail, kickEmailOutbox } from '../../services/emailOutbox';
import { reportAlertEmail } from '../../services/emailTemplates';
import { recordAuthUnauthorized } from '../../services/authMetrics';
import { lockLiveUser } from '../../services/userLocks';
import { redactEventText } from '../../services/eventVisibility';

const createReportSchema = z.object({
  targetType: z.enum(['PROFILE', 'MESSAGE', 'EVENT']),
  targetId: z.string().trim().min(1).max(80),
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(2000).optional(),
});

const MAX_REPORTS_PER_DAY = 10;

/**
 * An event chat message or public comment the reporter can see. A stranger to
 * a private chat gets the same answer as for an id that does not exist.
 */
async function reportedEventMessage(messageId: string, reporterId: string) {
  const row = await prisma.eventChatMessage.findFirst({
    where: { id: messageId, hiddenAt: null, deletedAt: null, systemType: null },
    select: {
      id: true,
      eventId: true,
      channel: true,
      senderId: true,
      text: true,
      createdAt: true,
      editedAt: true,
      sender: { select: { id: true, name: true, email: true } },
      event: { select: { title: true } },
    },
  });
  if (!row) return null;
  const access = await authorizeEventChannel(row.eventId, reporterId, row.channel);
  return access.allowed ? row : null;
}

/**
 * A minimal, durable moderation queue.
 *
 * The first version deliberately has no admin UI: the report is stored with
 * enough context for a human to act, and the team gets one email. The endpoint
 * is rate limited in the database as well as at the edge, because "report every
 * message you dislike" is itself a harassment vector.
 */
export const ReportsController = {
  async createReport(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const reporterId = req.user!.id;
      const body = createReportSchema.parse(req.body);

      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const recent = await prisma.report.count({
        where: { reporterId, createdAt: { gte: since } },
      });
      if (recent >= MAX_REPORTS_PER_DAY) {
        return res.status(429).json({
          success: false,
          message: 'Too many reports today. Contact support if this is urgent.',
        });
      }

      let targetUserId: string | null = null;
      let evidence: Record<string, unknown> | undefined = undefined;

      if (body.targetType === 'PROFILE') {
        if (body.targetId === reporterId) {
          return res.status(400).json({ success: false, message: 'You cannot report yourself' });
        }
        const target = await prisma.user.findUnique({
          where: { id: body.targetId },
          select: {
            id: true,
            name: true,
            email: true,
            age: true,
            city: true,
            bio: true,
            avatarUrl: true,
            isVerified: true,
            isPrivateMode: true,
            createdAt: true,
            deletedAt: true,
          },
        });
        if (!target || target.deletedAt) {
          return res.status(404).json({ success: false, message: 'Profile not found' });
        }
        // Prevent blocked/private-profile existence oracle via POST /reports.
        const blockedByTarget = await prisma.block.findFirst({
          where: { blockerId: target.id, blockedId: reporterId },
          select: { id: true },
        });
        if (blockedByTarget) {
          return res.status(404).json({ success: false, message: 'Profile not found' });
        }
        if (target.isPrivateMode) {
          const sharedConv = await prisma.chatConversation.findFirst({
            where: {
              OR: [
                { user1Id: reporterId, user2Id: target.id },
                { user1Id: target.id, user2Id: reporterId },
              ],
            },
            select: { id: true },
          });
          if (!sharedConv) {
            return res.status(404).json({ success: false, message: 'Profile not found' });
          }
        }
        const { isPrivateMode: _privateMode, ...publicTarget } = target;
        targetUserId = target.id;
        evidence = {
          snapshotAt: new Date().toISOString(),
          profile: {
            ...publicTarget,
            createdAt: target.createdAt.toISOString(),
            // The 404 above guarantees a live profile at snapshot time.
            deletedAt: null,
          },
        };
      }

      if (body.targetType === 'MESSAGE') {
        const message = await prisma.message.findUnique({
          where: { id: body.targetId },
          select: {
            id: true,
            senderId: true,
            text: true,
            createdAt: true,
            sender: { select: { id: true, name: true, email: true } },
            conversation: {
              select: {
                id: true,
                user1Id: true,
                user2Id: true,
                contextType: true,
                contextTitle: true,
                user1: { select: { id: true, name: true } },
                user2: { select: { id: true, name: true } },
              },
            },
          },
        });
        if (!message) {
          const eventMessage = await reportedEventMessage(body.targetId, reporterId);
          if (!eventMessage) {
            return res.status(404).json({ success: false, message: 'Message not found' });
          }
          if (eventMessage.senderId === reporterId) {
            return res.status(400).json({ success: false, message: 'You cannot report your own message' });
          }
          targetUserId = eventMessage.senderId;
          evidence = {
            snapshotAt: new Date().toISOString(),
            message: {
              id: eventMessage.id,
              text: eventMessage.text,
              createdAt: eventMessage.createdAt.toISOString(),
              editedAt: eventMessage.editedAt?.toISOString() ?? null,
              sender: eventMessage.sender,
              channel: eventMessage.channel,
              eventId: eventMessage.eventId,
              eventTitle: eventMessage.event.title,
            },
          };
        } else {
          const participant =
            message.conversation.user1Id === reporterId ||
            message.conversation.user2Id === reporterId;
          if (!participant) {
            return res.status(404).json({ success: false, message: 'Message not found' });
          }
          if (message.senderId === reporterId) {
            return res.status(400).json({ success: false, message: 'You cannot report your own message' });
          }
          targetUserId = message.senderId;
          evidence = {
            snapshotAt: new Date().toISOString(),
            message: {
              id: message.id,
              text: message.text,
              createdAt: message.createdAt.toISOString(),
              sender: message.sender,
              conversation: {
                id: message.conversation.id,
                contextType: message.conversation.contextType,
                contextTitle: message.conversation.contextTitle,
                participants: [message.conversation.user1, message.conversation.user2],
              },
            },
          };
        }
      }

      if (body.targetType === 'EVENT') {
        const event = await prisma.event.findUnique({
          where: { id: body.targetId },
          select: {
            id: true,
            hostId: true,
            title: true,
            persianTitle: true,
            category: true,
            startsAt: true,
            endsAt: true,
            city: true,
            venue: true,
            publicArea: true,
            privateVenue: true,
            privateVenueHistory: true,
            description: true,
            privateDetails: true,
            priceSEK: true,
            isFree: true,
            spotsLeft: true,
            joinPolicy: true,
            cancelledReason: true,
            isDemo: true,
            cancelledAt: true,
            hiddenAt: true,
            createdAt: true,
            updatedAt: true,
            host: { select: { id: true, name: true, email: true } },
          },
        });
        if (!event || event.hiddenAt) {
          return res.status(404).json({ success: false, message: 'Event not found' });
        }
        if (event.hostId === reporterId) {
          return res.status(400).json({ success: false, message: 'You cannot report your own event' });
        }
        const hostBlocked = await prisma.block.findFirst({
          where: {
            OR: [
              { blockerId: event.hostId, blockedId: reporterId },
              { blockerId: reporterId, blockedId: event.hostId },
            ],
          },
          select: { id: true },
        });
        if (hostBlocked) {
          return res.status(404).json({ success: false, message: 'Event not found' });
        }
        targetUserId = event.hostId;
        // Evidence must show what the reporter could actually see. A member who
        // is not an approved guest never received the private venue or details,
        // so storing them here would widen the report's data beyond its view.
        const attendee = await prisma.eventAttendee.findUnique({
          where: { eventId_userId: { eventId: event.id, userId: reporterId } },
          select: { status: true },
        });
        const canSeePrivate = attendee?.status === 'APPROVED';
        const visibleEvent = canSeePrivate
          ? event
          : {
              ...event,
              title: redactEventText(event.title, event),
              persianTitle: redactEventText(event.persianTitle, event),
              venue: redactEventText(event.venue, event),
              publicArea: redactEventText(event.publicArea, event),
              description: redactEventText(event.description, event),
              cancelledReason: redactEventText(event.cancelledReason, event),
              privateVenue: null,
              privateVenueHistory: [],
              privateDetails: null,
            };
        evidence = {
          snapshotAt: new Date().toISOString(),
          event: {
            ...visibleEvent,
            startsAt: event.startsAt.toISOString(),
            endsAt: event.endsAt?.toISOString() ?? null,
            cancelledAt: event.cancelledAt?.toISOString() ?? null,
            // The 404 guard above guarantees a visible event at snapshot time.
            hiddenAt: null,
            createdAt: event.createdAt.toISOString(),
            updatedAt: event.updatedAt.toISOString(),
          },
        };
      }

      // Re-check the quota and insert under a per-reporter advisory lock. The
      // early count above is only a fast path; concurrent requests all pass it
      // and must be serialized here so the daily cap cannot be exceeded.
      const outcome = await prisma.$transaction(async (tx) => {
        // Same per-user advisory lock as account erasure, so a report cannot be
        // inserted (and its alert queued) after erasure has deleted the account.
        if (!(await lockLiveUser(tx, reporterId))) return { kind: 'unavailable' as const };
        const recentInLock = await tx.report.count({
          where: { reporterId, createdAt: { gte: since } },
        });
        if (recentInLock >= MAX_REPORTS_PER_DAY) return { kind: 'quota' as const };
        const report = await tx.report.create({
          data: {
            reporterId,
            targetType: body.targetType,
            targetId: body.targetId,
            targetUserId,
            reason: body.reason as ReportReason,
            details: body.details || null,
            evidence: evidence as Prisma.InputJsonValue | undefined,
          },
          select: { id: true, status: true, createdAt: true },
        });
        if (config.reportEmail) {
          const mail = reportAlertEmail({
            reporterId,
            reportId: report.id,
            targetType: body.targetType,
            targetId: body.targetId,
            targetUserId,
            reason: body.reason,
            details: body.details,
            consoleUrl: config.moderationConsoleUrl,
          });
          // The alert commits with the report and rolls back with it: a queue
          // failure must not leave a stored report that nobody was told about.
          await enqueueEmail(
            {
              to: config.reportEmail,
              subject: mail.subject,
              text: mail.text,
              kind: 'safety_report',
              dedupeKey: `report:${report.id}`,
              userId: reporterId,
            },
            { client: tx }
          );
        }
        return { kind: 'created' as const, report };
      });
      if (outcome.kind === 'unavailable') {
        recordAuthUnauthorized();
        return res.status(401).json({ success: false, message: 'Account not available' });
      }
      if (outcome.kind === 'quota') {
        return res.status(429).json({
          success: false,
          message: 'Too many reports today. Contact support if this is urgent.',
        });
      }
      const { report } = outcome;

      if (config.reportEmail) {
        kickEmailOutbox();
      } else {
        console.warn(`[safety] report ${report.id} stored without a report email recipient`);
      }

      return res.status(201).json({
        success: true,
        message: 'Report received. Our safety team will review it.',
        data: { id: report.id, status: report.status },
      });
    } catch (err) {
      next(err);
    }
  },
};
