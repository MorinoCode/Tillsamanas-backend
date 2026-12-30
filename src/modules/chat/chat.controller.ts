import { Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { getSocketIO } from './chat.gateway';
import { messageNotificationFrame } from './chat.frames';

const sendMessageSchema = z.object({
  text: z.string().trim().min(1, 'Message cannot be empty').max(4000),
  // Client-generated id: retries return the same row instead of duplicating.
  clientMessageId: z.string().trim().min(1).max(100).optional()
});

const MESSAGE_SELECT = {
  id: true,
  senderId: true,
  text: true,
  isRead: true,
  hiddenAt: true,
  clientMessageId: true,
  createdAt: true
} as const;

type MessageRow = {
  id: string;
  senderId: string;
  text: string;
  isRead: boolean;
  hiddenAt: Date | null;
  clientMessageId: string | null;
  createdAt: Date;
};

function toMessagePayload(conversationId: string, message: MessageRow, currentUserId: string) {
  return {
    id: message.id,
    conversationId,
    senderId: message.senderId,
    text: message.text,
    isRead: message.isRead,
    clientMessageId: message.clientMessageId,
    // `timestamp` is a convenience field; it must not be rendered in the
    // container's UTC clock (wrong by 1-2 hours for Swedish users).
    timestamp: new Date(message.createdAt).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Stockholm'
    }),
    createdAt: message.createdAt.toISOString(),
    isFromCurrentUser: message.senderId === currentUserId
  };
}

const DEFAULT_MESSAGE_LIMIT = 50;
const MAX_MESSAGE_LIMIT = 100;
const DEFAULT_CONVERSATION_LIMIT = 30;
const MAX_CONVERSATIONS = 100;

function parseConversationCursor(
  raw: unknown
): { updatedAt: Date; id: string } | null | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const [instant, id] = raw.split('|');
  const updatedAt = new Date(instant);
  return id && !Number.isNaN(updatedAt.getTime()) ? { updatedAt, id } : null;
}

const PARTICIPANT_SELECT = {
  id: true,
  name: true,
  age: true,
  city: true,
  avatarUrl: true,
  isVerified: true,
  isDemo: true,
  deletedAt: true,
} as const;

export const ChatController = {
  async listConversations(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const currentUserId = req.user!.id;
      const parsedLimit = parseInt(req.query.limit as string, 10);
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(MAX_CONVERSATIONS, Math.max(1, parsedLimit))
        : DEFAULT_CONVERSATION_LIMIT;
      const cursor = parseConversationCursor(req.query.cursor);
      if (cursor === null) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }

      const rawConversations = await prisma.chatConversation.findMany({
        where: {
          AND: [
            { OR: [{ user1Id: currentUserId }, { user2Id: currentUserId }] },
            ...(cursor
              ? [
                  {
                    OR: [
                      { updatedAt: { lt: cursor.updatedAt } },
                      { updatedAt: cursor.updatedAt, id: { lt: cursor.id } },
                    ],
                  },
                ]
              : []),
          ],
        },
        select: {
          id: true,
          user1Id: true,
          updatedAt: true,
          contextType: true,
          contextTitle: true,
          // A thread opened from a seeded sample event has to stay labelled.
          invite: { select: { eventId: true, event: { select: { isDemo: true } } } },
          user1: { select: PARTICIPANT_SELECT },
          user2: { select: PARTICIPANT_SELECT },
          messages: {
            where: { hiddenAt: null },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { text: true, createdAt: true }
          }
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: limit + 1
      });

      const hasMore = rawConversations.length > limit;
      const conversations = hasMore ? rawConversations.slice(0, limit) : rawConversations;
      const lastConv = conversations[conversations.length - 1];

      const conversationIds = conversations.map((conv) => conv.id);
      const [unreadRows, blocks] = conversationIds.length
        ? await Promise.all([
            prisma.message.groupBy({
              by: ['conversationId'],
              where: {
                conversationId: { in: conversationIds },
                isRead: false,
                hiddenAt: null,
                senderId: { not: currentUserId }
              },
              _count: { _all: true }
            }),
            prisma.block.findMany({
              where: {
                OR: [{ blockerId: currentUserId }, { blockedId: currentUserId }]
              },
              select: { blockerId: true, blockedId: true }
            })
          ])
        : [[], []];
      const unreadByConversation = new Map(
        unreadRows.map((row) => [row.conversationId, row._count._all])
      );
      const blockByOther = new Map<string, { blockedByMe: boolean; blockedMe: boolean }>();
      for (const block of blocks) {
        const otherId = block.blockerId === currentUserId ? block.blockedId : block.blockerId;
        const prev = blockByOther.get(otherId) ?? { blockedByMe: false, blockedMe: false };
        blockByOther.set(otherId, {
          blockedByMe: prev.blockedByMe || block.blockerId === currentUserId,
          blockedMe: prev.blockedMe || block.blockedId === currentUserId
        });
      }

      const formatted = conversations.map((conv) => {
        const participant = conv.user1Id === currentUserId ? conv.user2 : conv.user1;
        const { deletedAt, ...publicParticipant } = participant;
        const lastMsg = conv.messages[0];
        const blockState = blockByOther.get(participant.id);

        return {
          id: conv.id,
          participant: { ...publicParticipant, deleted: deletedAt !== null },
          participantDeleted: deletedAt !== null,
          contextType: conv.contextType,
          contextTitle: conv.contextTitle,
          eventId: conv.invite?.eventId ?? null,
          isDemo:
            conv.invite?.event?.isDemo === true || conv.user1.isDemo || conv.user2.isDemo,
          isBlocked: Boolean(blockState),
          blockedByMe: blockState?.blockedByMe ?? false,
          blockedMe: blockState?.blockedMe ?? false,
          unreadCount: unreadByConversation.get(conv.id) || 0,
          lastMessage: lastMsg?.text || 'Conversation unlocked',
          lastMessageTime: lastMsg
            ? lastMsg.createdAt.toISOString()
            : null
        };
      });

      return res.status(200).json({
        success: true,
        count: formatted.length,
        pagination: {
          limit,
          hasMore,
          nextCursor:
            hasMore && lastConv?.updatedAt
              ? `${lastConv.updatedAt.toISOString()}|${lastConv.id}`
              : null,
        },
        data: formatted
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Messages are returned newest-page-first: the API fetches the latest N
   * (default 50) and returns them in chronological order, with `before` as the
   * cursor for loading older history. Opening a conversation also marks the
   * other participant's messages as read, which drives unread badges.
   */
  async getMessages(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const currentUserId = req.user!.id;
      const { id } = req.params;

      const parsedLimit = parseInt(req.query.limit as string, 10);
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(MAX_MESSAGE_LIMIT, Math.max(1, parsedLimit))
        : DEFAULT_MESSAGE_LIMIT;

      const beforeParam = req.query.before as string | undefined;
      const before = beforeParam ? new Date(beforeParam) : null;
      if (before && Number.isNaN(before.getTime())) {
        return res.status(400).json({
          success: false,
          message: '`before` must be an ISO-8601 timestamp'
        });
      }

      const conversation = await prisma.chatConversation.findUnique({
        where: { id },
        select: {
          id: true,
          user1Id: true,
          user2Id: true,
          contextType: true,
          contextTitle: true,
          invite: { select: { eventId: true, event: { select: { isDemo: true } } } },
          user1: { select: PARTICIPANT_SELECT },
          user2: { select: PARTICIPANT_SELECT }
        }
      });

      if (!conversation) {
        return res.status(404).json({ success: false, message: 'Conversation not found' });
      }

      if (conversation.user1Id !== currentUserId && conversation.user2Id !== currentUserId) {
        return res.status(403).json({ success: false, message: 'Unauthorized access to conversation' });
      }

      const participant =
        conversation.user1Id === currentUserId ? conversation.user2 : conversation.user1;
      const { deletedAt, ...publicParticipant } = participant;

      const [messages, , blocks] = await Promise.all([
        prisma.message.findMany({
          where: {
            conversationId: id,
            hiddenAt: null,
            ...(before ? { createdAt: { lt: before } } : {})
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit + 1,
          select: MESSAGE_SELECT
        }),
        // Scrolling back into older history (`?before=...`) is strictly
        // read-only; only opening the latest page marks incoming rows read.
        before
          ? Promise.resolve(null)
          : prisma.message.updateMany({
              where: {
                conversationId: id,
                senderId: { not: currentUserId },
                hiddenAt: null,
                isRead: false
              },
              data: { isRead: true }
            }),
        prisma.block.findMany({
          where: {
            OR: [
              { blockerId: currentUserId, blockedId: participant.id },
              { blockerId: participant.id, blockedId: currentUserId }
            ]
          },
          select: { blockerId: true }
        })
      ]);

      const hasMore = messages.length > limit;
      const page = (hasMore ? messages.slice(0, limit) : messages).reverse();
      const blockedByMe = blocks.some((b) => b.blockerId === currentUserId);
      const blockedMe = blocks.some((b) => b.blockerId === participant.id);

      const formattedMessages = page.map((msg) => ({
        id: msg.id,
        senderId: msg.senderId,
        text: msg.text,
        isRead: true,
        clientMessageId: msg.clientMessageId,
        timestamp: msg.createdAt.toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          timeZone: 'Europe/Stockholm'
        }),
        createdAt: msg.createdAt.toISOString(),
        isFromCurrentUser: msg.senderId === currentUserId
      }));

      return res.status(200).json({
        success: true,
        data: {
          id: conversation.id,
          participant: { ...publicParticipant, deleted: deletedAt !== null },
          participantDeleted: deletedAt !== null,
          contextType: conversation.contextType,
          contextTitle: conversation.contextTitle,
          eventId: conversation.invite?.eventId ?? null,
          isDemo:
            conversation.invite?.event?.isDemo === true ||
            conversation.user1.isDemo ||
            conversation.user2.isDemo,
          isBlocked: blockedByMe || blockedMe,
          blockedByMe,
          blockedMe,
          messages: formattedMessages,
          hasMore,
          nextCursor: page.length > 0 ? page[0].createdAt.toISOString() : null
        }
      });
    } catch (err) {
      next(err);
    }
  },

  async sendMessage(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const currentUserId = req.user!.id;
      const { id } = req.params;
      const { text, clientMessageId } = sendMessageSchema.parse(req.body);

      const conversation = await prisma.chatConversation.findUnique({
        where: { id },
        select: {
          id: true,
          user1Id: true,
          user2Id: true,
          user1: { select: { deletedAt: true } },
          user2: { select: { deletedAt: true } },
          invite: { select: { status: true } }
        }
      });

      if (!conversation) {
        return res.status(404).json({ success: false, message: 'Conversation not found' });
      }

      if (conversation.user1Id !== currentUserId && conversation.user2Id !== currentUserId) {
        return res.status(403).json({ success: false, message: 'Unauthorized' });
      }

      // CRITICAL SECURITY GATING: the chat stays locked unless the invite is accepted
      if (conversation.invite.status !== 'ACCEPTED') {
        return res.status(403).json({
          success: false,
          message: 'Direct messaging is locked until the invitation is accepted.'
        });
      }

      const recipientId =
        conversation.user1Id === currentUserId ? conversation.user2Id : conversation.user1Id;

      const recipient = conversation.user1Id === currentUserId ? conversation.user2 : conversation.user1;
      if (recipient.deletedAt) {
        return res.status(410).json({
          success: false,
          code: 'MEMBER_DELETED',
          message: 'This member deleted their account. The conversation history is read-only.'
        });
      }

      // Blocking must stop new messages in both directions, including on an
      // already-accepted chat. The old history stays readable.
      const blocked = await prisma.block.findFirst({
        where: {
          OR: [
            { blockerId: currentUserId, blockedId: recipientId },
            { blockerId: recipientId, blockedId: currentUserId }
          ]
        },
        select: { id: true }
      });
      if (blocked) {
        return res.status(403).json({
          success: false,
          code: 'BLOCKED',
          message: 'You cannot send messages in this conversation.'
        });
      }

      // Idempotent retry: the same clientMessageId never creates a second row.
      if (clientMessageId) {
        const existing = await prisma.message.findUnique({
          where: {
            conversationId_senderId_clientMessageId: {
              conversationId: id,
              senderId: currentUserId,
              clientMessageId
            }
          },
          select: MESSAGE_SELECT
        });
        if (existing) {
          if (existing.hiddenAt) {
            return res.status(410).json({ success: false, message: 'This message was removed' });
          }
          return res.status(200).json({
            success: true,
            data: toMessagePayload(id, existing, currentUserId)
          });
        }
      }

      let message;
      try {
        message = await prisma.$transaction(async (tx) => {
          const created = await tx.message.create({
            data: {
              conversationId: id,
              senderId: currentUserId,
              text,
              isRead: false,
              clientMessageId
            },
            select: MESSAGE_SELECT
          });

          await tx.chatConversation.update({
            where: { id },
            data: { updatedAt: new Date() }
          });

          return created;
        });
      } catch (err: any) {
        if (err?.code === 'P2002' && clientMessageId) {
          const existing = await prisma.message.findUnique({
            where: {
              conversationId_senderId_clientMessageId: {
                conversationId: id,
                senderId: currentUserId,
                clientMessageId
              }
            },
            select: MESSAGE_SELECT
          });
          if (existing) {
            if (existing.hiddenAt) {
              return res.status(410).json({ success: false, message: 'This message was removed' });
            }
            return res.status(200).json({
              success: true,
              data: toMessagePayload(id, existing, currentUserId)
            });
          }
        }
        throw err;
      }

      const messagePayload = toMessagePayload(id, message, currentUserId);

      // `receive_message` carries the sender's text to the conversation room;
      // user-authored chat is outside the hidden-title scrub guarantee. The
      // notification frame is only a text-free invalidation signal.
      const io = getSocketIO();
      if (io) {
        io.to(`conv_${id}`).emit('receive_message', messagePayload);
        io.to(recipientId).emit(
          'new_message_notification',
          messageNotificationFrame(id, currentUserId, message.id)
        );
      }

      return res.status(201).json({
        success: true,
        data: {
          ...messagePayload,
          isFromCurrentUser: true
        }
      });
    } catch (err) {
      next(err);
    }
  }
};
