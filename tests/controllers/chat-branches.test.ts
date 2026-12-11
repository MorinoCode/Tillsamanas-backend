import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, conversation, message } from './support/fixtures';
import { authHeader, loginAs } from './support/http';

/**
 * Branch cases for the chat controller: the conversation list seen from the
 * second participant with no invite, unread rows, messages or block-by-me, and
 * a message page that reports hasMore with a cursor.
 */
describe('chat branch behaviour', () => {
  it('lists a bare conversation from the second participant side', async () => {
    const token = loginAs('u2');
    prismaMock.chatConversation.findMany.mockResolvedValue([
      conversation({
        user1Id: 'u1',
        user2Id: 'u2',
        invite: null,
        messages: [],
        user1: { id: 'u1', name: 'Member One', isDemo: false, deletedAt: null },
        user2: { id: 'u2', name: 'Member Two', isDemo: false, deletedAt: null },
      }),
    ]);
    prismaMock.message.groupBy.mockResolvedValue([]);
    prismaMock.block.findMany.mockResolvedValue([{ blockerId: 'u1', blockedId: 'u2' }]);

    const res = await request(app)
      .get('/api/v1/chat/conversations')
      .set(authHeader(token));

    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({
      participant: { id: 'u1' },
      eventId: null,
      isDemo: false,
      isBlocked: true,
      blockedByMe: false,
      blockedMe: true,
      unreadCount: 0,
      lastMessage: 'Conversation unlocked',
      lastMessageTime: null,
    });
  });

  it('reports hasMore and a cursor for an older message page', async () => {
    const token = loginAs('u1');
    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.message.findMany.mockResolvedValue([
      message({ id: 'm3', senderId: 'u2', text: 'Three', createdAt: new Date('2026-12-06T12:03:00.000Z') }),
      message({ id: 'm2', senderId: 'u1', text: 'Two', createdAt: new Date('2026-12-06T12:02:00.000Z') }),
      message({ id: 'm1', senderId: 'u2', text: 'One', createdAt: new Date('2026-12-06T12:01:00.000Z') }),
    ]);
    prismaMock.message.updateMany.mockResolvedValue({ count: 2 });
    prismaMock.block.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .get('/api/v1/chat/conversations/c1/messages?limit=2')
      .set(authHeader(token));

    expect(res.status).toBe(200);
    expect(res.body.data.hasMore).toBe(true);
    expect(res.body.data.messages.map((row: any) => row.id)).toEqual(['m2', 'm3']);
    expect(res.body.data.nextCursor).toBe('2026-12-06T12:02:00.000Z');
    expect(res.body.data.messages[0]).toMatchObject({
      isFromCurrentUser: true,
      senderId: 'u1',
    });
  });
});
