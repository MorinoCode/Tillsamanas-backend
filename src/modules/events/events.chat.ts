import { NextFunction, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { getSocketIO } from '../chat/chat.gateway';
import { isBlockedPair } from './events.shared';

const ARCHIVE_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EVENT_DURATION_MS = 4 * 60 * 60 * 1000;

const sendEventMessageSchema = z.object({
  text: z.string().trim().min(1, 'Message text is required').max(2000),
  clientMessageId: z.string().trim().min(1).max(100).optional(),
});

export function isEventChatArchived(
  event: { startsAt: Date; endsAt: Date | null; cancelledAt: Date | null },
  nowMs = Date.now()
): boolean {
  if (event.cancelledAt) return true;
  const endMs = event.endsAt
    ? event.endsAt.getTime()
    : event.startsAt.getTime() + DEFAULT_EVENT_DURATION_MS;
  return nowMs > endMs + ARCHIVE_GRACE_MS;
}

export async function authorizeEventChatMember(
  eventId: string,
  userId: string
): Promise<
  | {
      allowed: true;
      event: {
        id: string;
        hostId: string;
        startsAt: Date;
        endsAt: Date | null;
        cancelledAt: Date | null;
        hiddenAt: Date | null;
      };
      archived: boolean;
    }
  | { allowed: false; status: number; code: string; message: string }
> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      hostId: true,
      startsAt: true,
      endsAt: true,
      cancelledAt: true,
      hiddenAt: true,
    },
  });

  if (!event || event.hiddenAt) {
    return { allowed: false, status: 404, code: 'EVENT_NOT_FOUND', message: 'Event not found.' };
  }

  const isHost = event.hostId === userId;
  if (!isHost) {
    if (await isBlockedPair(userId, event.hostId)) {
      return {
        allowed: false,
        status: 403,
        code: 'EVENT_CHAT_FORBIDDEN',
        message: 'Only the host and approved attendees can access event chat.',
      };
    }
    const attendee = await prisma.eventAttendee.findUnique({
      where: { eventId_userId: { eventId, userId } },
      select: { status: true },
    });
    if (!attendee || attendee.status !== 'APPROVED') {
      return {
        allowed: false,
        status: 403,
        code: 'EVENT_CHAT_FORBIDDEN',
        message: 'Only the host and approved attendees can access event chat.',
      };
    }
  }

  return {
    allowed: true,
    event,
    archived: isEventChatArchived(event),
  };
}

function serializeMessage(msg: {
  id: string;
  eventId: string;
  senderId: string;
  text: string;
  clientMessageId: string | null;
  createdAt: Date;
  sender: { name: string; avatarUrl: string; deletedAt: Date | null };
}) {
  return {
    id: msg.id,
    eventId: msg.eventId,
    senderId: msg.senderId,
    senderName: msg.sender.deletedAt ? 'Former member' : msg.sender.name,
    senderAvatar: msg.sender.avatarUrl,
    senderDeleted: msg.sender.deletedAt !== null,
    text: msg.text,
    clientMessageId: msg.clientMessageId,
    createdAt: msg.createdAt.toISOString(),
  };
}

const MESSAGE_SELECT = {
  id: true,
  eventId: true,
  senderId: true,
  text: true,
  clientMessageId: true,
  hiddenAt: true,
  createdAt: true,
  sender: { select: { name: true, avatarUrl: true, deletedAt: true } },
} as const;

export const eventChatHandlers = {
  /** GET /api/v1/events/:id/chat */
  async listEventChat(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const eventId = req.params.id;
      const access = await authorizeEventChatMember(eventId, userId);
      if (!access.allowed) {
        return res.status(access.status).json({
          success: false,
          code: access.code,
          message: access.message,
        });
      }

      const rawLimit = Number(req.query.limit ?? 50);
      const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 50;
      const beforeParam = typeof req.query.before === 'string' ? req.query.before.trim() : '';
      let beforeDate: Date | undefined;
      if (beforeParam) {
        const parsed = new Date(beforeParam);
        if (Number.isNaN(parsed.getTime())) {
          return res.status(400).json({ success: false, message: 'Invalid cursor.' });
        }
        beforeDate = parsed;
      }

      const blocks = await prisma.block.findMany({
        where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
        select: { blockerId: true, blockedId: true },
      });
      const blockedIds = Array.from(
        new Set(blocks.map((b) => (b.blockerId === userId ? b.blockedId : b.blockerId)))
      );

      const rows = await prisma.eventChatMessage.findMany({
        where: {
          eventId,
          hiddenAt: null,
          ...(blockedIds.length > 0 ? { senderId: { notIn: blockedIds } } : {}),
          ...(beforeDate ? { createdAt: { lt: beforeDate } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: limit + 1,
        select: MESSAGE_SELECT,
      });

      const hasMore = rows.length > limit;
      const pageRows = (hasMore ? rows.slice(0, limit) : rows).reverse();
      const nextCursor = hasMore && pageRows.length > 0 ? pageRows[0].createdAt.toISOString() : null;

      return res.json({
        success: true,
        data: {
          eventId,
          archived: access.archived,
          hasMore,
          nextCursor,
          messages: pageRows.map(serializeMessage),
        },
      });
    } catch (err) {
      next(err);
    }
  },

  /** POST /api/v1/events/:id/chat */
  async sendEventChatMessage(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const eventId = req.params.id;
      const parsed = sendEventMessageSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: parsed.error.issues[0]?.message || 'Invalid message payload.',
        });
      }

      const access = await authorizeEventChatMember(eventId, userId);
      if (!access.allowed) {
        return res.status(access.status).json({
          success: false,
          code: access.code,
          message: access.message,
        });
      }

      if (access.archived) {
        return res.status(409).json({
          success: false,
          code: 'EVENT_CHAT_ARCHIVED',
          message: 'This event chat is archived and read-only.',
        });
      }

      const { text, clientMessageId } = parsed.data;
      if (clientMessageId) {
        const existing = await prisma.eventChatMessage.findUnique({
          where: {
            eventId_senderId_clientMessageId: { eventId, senderId: userId, clientMessageId },
          },
          select: MESSAGE_SELECT,
        });
        if (existing) {
          if (existing.hiddenAt) {
            return res.status(410).json({
              success: false,
              code: 'MESSAGE_HIDDEN',
              message: 'This message was removed by moderation.',
            });
          }
          return res.status(200).json({
            success: true,
            data: serializeMessage(existing),
          });
        }
      }

      let created;
      try {
        created = await prisma.eventChatMessage.create({
          data: { eventId, senderId: userId, text, clientMessageId },
          select: MESSAGE_SELECT,
        });
      } catch (err: any) {
        if (err?.code === 'P2002' && clientMessageId) {
          const existing = await prisma.eventChatMessage.findUnique({
            where: {
              eventId_senderId_clientMessageId: { eventId, senderId: userId, clientMessageId },
            },
            select: MESSAGE_SELECT,
          });
          if (existing) {
            if (existing.hiddenAt) {
              return res.status(410).json({
                success: false,
                code: 'MESSAGE_HIDDEN',
                message: 'This message was removed by moderation.',
              });
            }
            return res.status(200).json({ success: true, data: serializeMessage(existing) });
          }
        }
        throw err;
      }

      const payload = serializeMessage(created);
      const io = getSocketIO();
      if (io) {
        const blocks = await prisma.block.findMany({
          where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
          select: { blockerId: true, blockedId: true },
        });
        const blockedIds = Array.from(
          new Set(blocks.map((b) => (b.blockerId === userId ? b.blockedId : b.blockerId)))
        );
        const target = io.to(`event_chat_${eventId}`);
        if (blockedIds.length > 0 && typeof (target as any).except === 'function') {
          (target as any).except(blockedIds).emit('event_chat_message', payload);
        } else {
          target.emit('event_chat_message', payload);
        }
      }

      return res.status(201).json({
        success: true,
        data: payload,
      });
    } catch (err) {
      next(err);
    }
  },
};
