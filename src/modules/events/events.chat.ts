import type { EventMessageChannel, NotificationType, Prisma } from '@prisma/client';
import { NextFunction, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { emitEventChatChanged } from '../../services/eventSystemMessages';
import { emitNotificationFrame } from '../../services/notificationFrames';
import { getSocketIO } from '../chat/chat.gateway';
import { isBlockedPair, publicCopyLeaks } from './events.shared';

const ARCHIVE_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EVENT_DURATION_MS = 4 * 60 * 60 * 1000;
export const MESSAGE_EDIT_WINDOW_MS = 15 * 60 * 1000;
const QUOTE_PREVIEW_LENGTH = 140;

const messageText = z.string().trim().min(1, 'Message text is required').max(2000);
const sendEventMessageSchema = z.object({
  text: messageText,
  clientMessageId: z.string().trim().min(1).max(100).optional(),
  replyToId: z.string().trim().min(1).max(100).optional(),
});
const editEventMessageSchema = z.object({ text: messageText });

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

type ChannelAccess =
  | {
      allowed: true;
      event: {
        id: string;
        title: string;
        hostId: string;
        startsAt: Date;
        endsAt: Date | null;
        cancelledAt: Date | null;
        hiddenAt: Date | null;
        privateVenue: string | null;
        privateVenueHistory: string[];
      };
      archived: boolean;
      /** Host or approved guest: the people who know the private address. */
      insider: boolean;
    }
  | { allowed: false; status: number; code: string; message: string };

/**
 * CHAT is limited to the host and approved guests. PUBLIC is open to every
 * signed-in member who can see the event. A host block closes both.
 */
export async function authorizeEventChannel(
  eventId: string,
  userId: string,
  channel: EventMessageChannel
): Promise<ChannelAccess> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      title: true,
      hostId: true,
      startsAt: true,
      endsAt: true,
      cancelledAt: true,
      hiddenAt: true,
      privateVenue: true,
      privateVenueHistory: true,
    },
  });
  const notFound = {
    allowed: false,
    status: 404,
    code: 'EVENT_NOT_FOUND',
    message: 'Event not found.',
  } as const;
  if (!event || event.hiddenAt) return notFound;

  let insider = event.hostId === userId;
  if (!insider) {
    const [blocked, attendee] = await Promise.all([
      isBlockedPair(userId, event.hostId),
      prisma.eventAttendee.findUnique({
        where: { eventId_userId: { eventId, userId } },
        select: { status: true },
      }),
    ]);
    insider = attendee?.status === 'APPROVED';
    if (channel === 'PUBLIC') {
      // The event itself answers 404 to a blocked member, so this must too.
      if (blocked) return notFound;
    } else if (blocked || !insider) {
      return {
        allowed: false,
        status: 403,
        code: 'EVENT_CHAT_FORBIDDEN',
        message: 'Only the host and approved attendees can access event chat.',
      };
    }
  }

  return { allowed: true, event, archived: isEventChatArchived(event), insider };
}

const SENDER_SELECT = { select: { name: true, avatarUrl: true, deletedAt: true } } as const;

const MESSAGE_SELECT = {
  id: true,
  eventId: true,
  channel: true,
  senderId: true,
  text: true,
  clientMessageId: true,
  systemType: true,
  systemDetail: true,
  hiddenAt: true,
  editedAt: true,
  deletedAt: true,
  createdAt: true,
  sender: SENDER_SELECT,
  replyTo: {
    select: {
      id: true,
      senderId: true,
      text: true,
      hiddenAt: true,
      deletedAt: true,
      sender: SENDER_SELECT,
    },
  },
} as const satisfies Prisma.EventChatMessageSelect;

type MessageRow = Prisma.EventChatMessageGetPayload<{ select: typeof MESSAGE_SELECT }>;

const memberName = (sender: { name: string; deletedAt: Date | null }) =>
  sender.deletedAt ? 'Former member' : sender.name;

function serializeQuote(quote: MessageRow['replyTo'], blockedIds: string[]) {
  if (!quote) return null;
  const unavailable = Boolean(
    quote.deletedAt || quote.hiddenAt || blockedIds.includes(quote.senderId)
  );
  return {
    id: quote.id,
    senderName: unavailable ? null : memberName(quote.sender),
    text: unavailable ? '' : quote.text.slice(0, QUOTE_PREVIEW_LENGTH),
    deleted: unavailable,
  };
}

function serializeMessage(msg: MessageRow, blockedIds: string[] = []) {
  return {
    id: msg.id,
    eventId: msg.eventId,
    channel: msg.channel,
    senderId: msg.senderId,
    senderName: memberName(msg.sender),
    senderAvatar: msg.sender.avatarUrl,
    senderDeleted: msg.sender.deletedAt !== null,
    text: msg.deletedAt ? '' : msg.text,
    clientMessageId: msg.clientMessageId,
    systemType: msg.systemType,
    systemDetail: msg.systemDetail,
    editedAt: msg.editedAt?.toISOString() ?? null,
    deleted: msg.deletedAt !== null,
    replyTo: msg.deletedAt ? null : serializeQuote(msg.replyTo, blockedIds),
    createdAt: msg.createdAt.toISOString(),
  };
}

async function blockedIdsFor(userId: string): Promise<string[]> {
  const blocks = await prisma.block.findMany({
    where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
    select: { blockerId: true, blockedId: true },
  });
  return [...new Set(blocks.map((b) => (b.blockerId === userId ? b.blockedId : b.blockerId)))];
}

/** Clients upsert by id, so one frame serves a new, edited or deleted message. */
async function broadcastMessage(row: MessageRow): Promise<void> {
  // Public comments have no socket room; readers load them with the event.
  if (row.channel !== 'CHAT') return;
  const io = getSocketIO();
  if (!io) return;
  // shortcut: a member blocked with the quoted author misses the live frame
  // and sees the message on the next load, upgrade if replies get per-viewer frames.
  const excluded = await blockedIdsFor(row.senderId);
  if (row.replyTo && row.replyTo.senderId !== row.senderId) {
    excluded.push(...(await blockedIdsFor(row.replyTo.senderId)));
  }
  const room = io.to(`event_chat_${row.eventId}`);
  (excluded.length > 0 ? room.except(excluded) : room).emit(
    'event_chat_message',
    serializeMessage(row)
  );
}

/**
 * Notices for one new message: the quoted author, every guest when the host
 * writes in the chat, and the host for a new public comment. Muted, blocked
 * and departed members get nothing. Host and comment notices collapse into one
 * while an earlier one for the same event is still unread.
 */
async function notifyAboutMessage(
  row: MessageRow,
  event: { id: string; title: string; hostId: string }
): Promise<void> {
  const recipients = new Map<string, NotificationType>();
  if (row.channel === 'CHAT' && row.senderId === event.hostId) {
    const guests = await prisma.eventAttendee.findMany({
      where: { eventId: event.id, status: 'APPROVED', userId: { not: event.hostId } },
      select: { userId: true },
    });
    guests.forEach((guest) => recipients.set(guest.userId, 'EVENT_HOST_MESSAGE'));
  }
  if (row.channel === 'PUBLIC' && row.senderId !== event.hostId) {
    recipients.set(event.hostId, 'EVENT_COMMENT');
  }
  const quotedId = row.replyTo?.senderId;
  if (quotedId && quotedId !== row.senderId) {
    const canStillRead =
      row.channel === 'PUBLIC' ||
      quotedId === event.hostId ||
      (await prisma.eventAttendee.count({
        where: { eventId: event.id, userId: quotedId, status: 'APPROVED' },
      })) > 0;
    if (canStillRead) recipients.set(quotedId, 'EVENT_MESSAGE_REPLY');
  }
  if (recipients.size === 0) return;

  const ids = [...recipients.keys()];
  const [muted, blockedIds, unread, live] = await Promise.all([
    prisma.eventMute.findMany({
      where: { eventId: event.id, userId: { in: ids } },
      select: { userId: true },
    }),
    blockedIdsFor(row.senderId),
    prisma.notification.findMany({
      where: {
        userId: { in: ids },
        type: { in: ['EVENT_HOST_MESSAGE', 'EVENT_COMMENT'] },
        readAt: null,
        data: { contains: `"eventId":${JSON.stringify(event.id)}` },
      },
      select: { userId: true },
    }),
    prisma.user.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true } }),
  ]);
  const silent = new Set([...muted.map((m) => m.userId), ...blockedIds]);
  const alreadyTold = new Set(unread.map((n) => n.userId));
  const liveIds = new Set(live.map((user) => user.id));
  const data = JSON.stringify({
    eventId: event.id,
    eventTitle: event.title,
    senderName: row.sender.name,
  });
  const rows = [...recipients]
    .filter(([userId]) => liveIds.has(userId) && !silent.has(userId))
    .filter(([userId, type]) => type === 'EVENT_MESSAGE_REPLY' || !alreadyTold.has(userId))
    .map(([userId, type]) => ({ userId, type, data }));
  if (rows.length === 0) return;
  const notices = await prisma.notification.createManyAndReturn({
    data: rows,
    select: { id: true, userId: true, type: true, createdAt: true },
  });
  const io = getSocketIO();
  notices.forEach((notice) =>
    emitNotificationFrame(io, notice.userId, 'event_notification', notice)
  );
}

type Handler = (req: AuthenticatedRequest, res: Response, next: NextFunction) => Promise<unknown>;

const fail = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ success: false, code, message });

const PRIVATE_ADDRESS_IN_COMMENT = [
  400,
  'COMMENT_PRIVATE_LOCATION',
  'The exact address must not appear in a public comment.',
] as const;

/**
 * Only people who already know the address are checked. Checking everybody
 * would let an outsider confirm a guessed address from the error.
 */
function leaksPrivateAddress(
  channel: EventMessageChannel,
  access: Extract<ChannelAccess, { allowed: true }>,
  text: string
): boolean {
  return (
    channel === 'PUBLIC' &&
    access.insider &&
    publicCopyLeaks({ description: text }, [
      access.event.privateVenue,
      ...access.event.privateVenueHistory,
    ])
  );
}

function listMessages(channel: EventMessageChannel): Handler {
  return async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const eventId = req.params.id;
      const access = await authorizeEventChannel(eventId, userId, channel);
      if (!access.allowed) return fail(res, access.status, access.code, access.message);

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

      const [blockedIds, mute] = await Promise.all([
        blockedIdsFor(userId),
        prisma.eventMute.findUnique({
          where: { userId_eventId: { userId, eventId } },
          select: { userId: true },
        }),
      ]);
      const rows = await prisma.eventChatMessage.findMany({
        where: {
          eventId,
          channel,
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
          muted: Boolean(mute),
          hasMore,
          nextCursor,
          messages: pageRows.map((row) => serializeMessage(row, blockedIds)),
        },
      });
    } catch (err) {
      next(err);
    }
  };
}

function answerRepeatedSend(res: Response, existing: MessageRow) {
  if (existing.hiddenAt) {
    return fail(res, 410, 'MESSAGE_HIDDEN', 'This message was removed by moderation.');
  }
  return res.status(200).json({ success: true, data: serializeMessage(existing) });
}

function sendMessage(channel: EventMessageChannel): Handler {
  return async (req, res, next) => {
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

      const access = await authorizeEventChannel(eventId, userId, channel);
      if (!access.allowed) return fail(res, access.status, access.code, access.message);
      if (access.archived) {
        return fail(res, 409, 'EVENT_CHAT_ARCHIVED', 'This event chat is archived and read-only.');
      }

      const { text, clientMessageId, replyToId } = parsed.data;
      if (leaksPrivateAddress(channel, access, text)) {
        return fail(res, ...PRIVATE_ADDRESS_IN_COMMENT);
      }
      const findRepeat = () =>
        clientMessageId
          ? prisma.eventChatMessage.findUnique({
              where: {
                eventId_senderId_clientMessageId: { eventId, senderId: userId, clientMessageId },
              },
              select: MESSAGE_SELECT,
            })
          : null;
      const repeated = await findRepeat();
      if (repeated) return answerRepeatedSend(res, repeated);

      if (replyToId) {
        const quoted = await prisma.eventChatMessage.findFirst({
          where: {
            id: replyToId,
            eventId,
            channel,
            hiddenAt: null,
            deletedAt: null,
            systemType: null,
          },
          select: { senderId: true },
        });
        if (!quoted || (await isBlockedPair(userId, quoted.senderId))) {
          return fail(res, 409, 'REPLY_UNAVAILABLE', 'The message you replied to is not available.');
        }
      }

      let created: MessageRow;
      try {
        created = await prisma.eventChatMessage.create({
          data: { eventId, senderId: userId, channel, text, clientMessageId, replyToId },
          select: MESSAGE_SELECT,
        });
      } catch (err: any) {
        const winner = err?.code === 'P2002' ? await findRepeat() : null;
        if (winner) return answerRepeatedSend(res, winner);
        throw err;
      }

      // The message is stored; a failed push or notice must not make the
      // sender retry it.
      try {
        await broadcastMessage(created);
        await notifyAboutMessage(created, access.event);
      } catch (noticeError) {
        console.error('[events] message notice failed:', (noticeError as Error).message);
      }

      return res.status(201).json({ success: true, data: serializeMessage(created) });
    } catch (err) {
      next(err);
    }
  };
}

const MESSAGE_NOT_FOUND = [404, 'MESSAGE_NOT_FOUND', 'Message not found.'] as const;

export const eventChatHandlers = {
  /** GET /api/v1/events/:id/chat */
  listEventChat: listMessages('CHAT'),
  /** POST /api/v1/events/:id/chat */
  sendEventChatMessage: sendMessage('CHAT'),
  /** GET /api/v1/events/:id/comments */
  listEventComments: listMessages('PUBLIC'),
  /** POST /api/v1/events/:id/comments */
  sendEventComment: sendMessage('PUBLIC'),

  /** PATCH /api/v1/events/:id/messages/:messageId — author only, 15 minutes. */
  async editEventMessage(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id: eventId, messageId } = req.params;
      const parsed = editEventMessageSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: parsed.error.issues[0]?.message || 'Invalid message payload.',
        });
      }
      const existing = await prisma.eventChatMessage.findFirst({
        where: { id: messageId, eventId, hiddenAt: null, deletedAt: null, systemType: null },
        select: { senderId: true, channel: true },
      });
      if (!existing) return fail(res, ...MESSAGE_NOT_FOUND);
      const access = await authorizeEventChannel(eventId, userId, existing.channel);
      if (!access.allowed) return fail(res, access.status, access.code, access.message);
      if (existing.senderId !== userId) {
        return fail(res, 403, 'MESSAGE_NOT_YOURS', 'Only the author can edit this message.');
      }
      if (access.archived) {
        return fail(res, 409, 'EVENT_CHAT_ARCHIVED', 'This event chat is archived and read-only.');
      }
      if (leaksPrivateAddress(existing.channel, access, parsed.data.text)) {
        return fail(res, ...PRIVATE_ADDRESS_IN_COMMENT);
      }
      // The conditions repeat here so a delete, a moderator hide or the end of
      // the window that lands after the read above still wins.
      const changed = await prisma.eventChatMessage.updateMany({
        where: {
          id: messageId,
          hiddenAt: null,
          deletedAt: null,
          createdAt: { gte: new Date(Date.now() - MESSAGE_EDIT_WINDOW_MS) },
        },
        data: { text: parsed.data.text, editedAt: new Date() },
      });
      if (changed.count === 0) {
        return fail(res, 409, 'MESSAGE_EDIT_EXPIRED', 'This message can no longer be edited.');
      }
      const updated = await prisma.eventChatMessage.findUniqueOrThrow({
        where: { id: messageId },
        select: MESSAGE_SELECT,
      });
      await broadcastMessage(updated);
      return res.status(200).json({ success: true, data: serializeMessage(updated) });
    } catch (err) {
      next(err);
    }
  },

  /** DELETE /api/v1/events/:id/messages/:messageId — author, or the host. */
  async deleteEventMessage(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id: eventId, messageId } = req.params;
      const existing = await prisma.eventChatMessage.findFirst({
        where: { id: messageId, eventId, hiddenAt: null, systemType: null },
        select: { senderId: true, event: { select: { hostId: true, hiddenAt: true } } },
      });
      // No channel check: authors keep control of their own words after they
      // leave the event, and a stranger gets the same answer as a missing id.
      if (
        !existing ||
        existing.event.hiddenAt ||
        (existing.senderId !== userId && existing.event.hostId !== userId)
      ) {
        return fail(res, ...MESSAGE_NOT_FOUND);
      }
      await prisma.eventChatMessage.updateMany({
        where: { id: messageId, deletedAt: null },
        data: { deletedAt: new Date(), deletedById: userId },
      });
      const updated = await prisma.eventChatMessage.findUniqueOrThrow({
        where: { id: messageId },
        select: MESSAGE_SELECT,
      });
      // Replies quote this text, so open chats re-read instead of patching one row.
      if (updated.channel === 'CHAT') emitEventChatChanged(eventId);
      return res.status(200).json({ success: true, data: serializeMessage(updated) });
    } catch (err) {
      next(err);
    }
  },

  /** PUT /api/v1/events/:id/mute */
  async muteEvent(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const eventId = req.params.id;
      const access = await authorizeEventChannel(eventId, userId, 'PUBLIC');
      if (!access.allowed) return fail(res, access.status, access.code, access.message);
      await prisma.eventMute.upsert({
        where: { userId_eventId: { userId, eventId } },
        create: { userId, eventId },
        update: {},
      });
      return res.status(200).json({ success: true, data: { eventId, muted: true } });
    } catch (err) {
      next(err);
    }
  },

  /** DELETE /api/v1/events/:id/mute */
  async unmuteEvent(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const eventId = req.params.id;
      await prisma.eventMute.deleteMany({ where: { userId, eventId } });
      return res.status(200).json({ success: true, data: { eventId, muted: false } });
    } catch (err) {
      next(err);
    }
  },
};
