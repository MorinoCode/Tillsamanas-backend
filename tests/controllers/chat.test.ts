import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, ioMock } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, participant, message, conversation } from './support/fixtures';
import { authHeader, loginAs } from './support/http';

describe('chat', () => {
  it('lists conversations with unread, block and demo context', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findMany.mockResolvedValue([
      conversation({
        invite: { eventId: 'e1', event: { isDemo: true }, status: 'ACCEPTED' },
        messages: [{ text: 'Latest', createdAt: NOW }],
      }),
    ]);
    prismaMock.message.groupBy.mockResolvedValue([
      { conversationId: 'c1', _count: { _all: 3 } },
    ]);
    prismaMock.block.findMany.mockResolvedValue([{ blockerId: 'u1', blockedId: 'u2' }]);

    const res = await request(app).get('/api/v1/chat/conversations').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.data[0]).toMatchObject({
      unreadCount: 3,
      isBlocked: true,
      blockedByMe: true,
      blockedMe: false,
      isDemo: true,
      lastMessage: 'Latest',
      eventId: 'e1',
    });
  });

  it('handles an empty conversation list without groupBy or blocks', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findMany.mockResolvedValue([]);
    prismaMock.block.findMany.mockResolvedValue([]);
    const res = await request(app).get('/api/v1/chat/conversations').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      count: 0,
      pagination: { limit: 30, hasMore: false, nextCursor: null },
      data: [],
    });
    expect(prismaMock.message.groupBy).not.toHaveBeenCalled();
  });

  it('rejects an invalid message cursor', async () => {
    const token = loginAs();
    const res = await request(app)
      .get('/api/v1/chat/conversations/c1/messages?before=not-a-date')
      .set(authHeader(token));
    expect(res.status).toBe(400);
  });

  it('returns 404 for an unknown conversation and 403 for a non-participant', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValueOnce(null);
    const missing = await request(app)
      .get('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token));
    expect(missing.status).toBe(404);

    prismaMock.chatConversation.findUnique.mockResolvedValueOnce(
      conversation({ user1Id: 'u2', user2Id: 'u3', user1: participant({ id: 'u2' }), user2: participant({ id: 'u3' }) })
    );
    const forbidden = await request(app)
      .get('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token));
    expect(forbidden.status).toBe(403);
  });

  it('returns a paginated chronological page and marks incoming messages read', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation({ invite: null }));
    prismaMock.message.findMany.mockResolvedValue([
      message({ id: 'm2', text: 'Second', createdAt: NOW }),
      message({ id: 'm1', text: 'First', createdAt: new Date(NOW.getTime() - 1000) }),
    ]);
    prismaMock.block.findMany.mockResolvedValue([{ blockerId: 'u2' }]);

    const res = await request(app)
      .get('/api/v1/chat/conversations/c1/messages?limit=1&before=2026-12-07T00:00:00.000Z')
      .set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.hasMore).toBe(true);
    expect(res.body.data.messages).toHaveLength(1);
    expect(res.body.data.messages[0].text).toBe('Second');
    expect(res.body.data.blockedMe).toBe(true);
    expect(res.body.data.nextCursor).toBe(NOW.toISOString());
    // Scrolling older pages (`?before=...`) is read-only and skips mark-read writes.
    expect(prismaMock.message.updateMany).not.toHaveBeenCalled();

    // Opening page 1 (without `before`) marks incoming messages read.
    const latest = await request(app)
      .get('/api/v1/chat/conversations/c1/messages?limit=1')
      .set(authHeader(token));
    expect(latest.status).toBe(200);
    expect(prismaMock.message.updateMany).toHaveBeenCalled();
  });

  it('validates an empty message and rejects a non-participant', async () => {
    const token = loginAs();
    const empty = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: '   ' });
    expect(empty.status).toBe(400);

    prismaMock.chatConversation.findUnique.mockResolvedValue(
      conversation({ user1Id: 'u2', user2Id: 'u3' })
    );
    const forbidden = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hi' });
    expect(forbidden.status).toBe(403);
  });

  it('locks chat until the invite is accepted and blocks deleted recipients', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValue(
      conversation({ invite: { status: 'PENDING' } })
    );
    const locked = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hi' });
    expect(locked.status).toBe(403);
    expect(locked.body.message).toMatch(/locked/i);

    prismaMock.chatConversation.findUnique.mockResolvedValue(
      conversation({ user2: participant({ deletedAt: NOW }) })
    );
    const deleted = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hi' });
    expect(deleted.status).toBe(410);
  });

  it('stops new messages when either participant blocked the other', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.block.findFirst.mockResolvedValue({ id: 'b1' });
    const res = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hi' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('BLOCKED');
  });

  it('replays a committed client message id instead of duplicating it', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.message.findUnique.mockResolvedValue(
      message({ id: 'm9', senderId: 'u1', text: 'hello', clientMessageId: 'client-1' })
    );
    const res = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hello', clientMessageId: 'client-1' });
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe('m9');
    expect(prismaMock.message.create).not.toHaveBeenCalled();
  });

  it('marks a replayed hidden message as gone', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.message.findUnique.mockResolvedValue(
      message({ id: 'm9', senderId: 'u1', hiddenAt: NOW, clientMessageId: 'client-1' })
    );
    const res = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hello', clientMessageId: 'client-1' });
    expect(res.status).toBe(410);
  });

  it('creates a message, updates the conversation and emits both frames', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.message.findUnique.mockResolvedValue(null);
    prismaMock.message.create.mockResolvedValue(
      message({ id: 'm1', senderId: 'u1', text: 'hello', clientMessageId: 'client-1' })
    );
    prismaMock.chatConversation.update.mockResolvedValue({});

    const res = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hello', clientMessageId: 'client-1' });
    expect(res.status).toBe(201);
    expect(res.body.data.text).toBe('hello');
    expect(prismaMock.message.create).toHaveBeenCalled();
    expect(ioMock.to).toHaveBeenCalledWith('conv_c1');
    expect(ioMock.to).toHaveBeenCalledWith('u2');
    expect(ioMock.emit).toHaveBeenCalledWith('receive_message', expect.any(Object));
  });

  it('lists an unblocked thread and returns a bare page from the second participant', async () => {
    const token = loginAs('u2');
    prismaMock.chatConversation.findMany.mockResolvedValue([conversation()]);
    prismaMock.message.groupBy.mockResolvedValue([]);
    prismaMock.block.findMany.mockResolvedValue([]);

    const list = await request(app)
      .get('/api/v1/chat/conversations')
      .set(authHeader(token));
    expect(list.status).toBe(200);
    expect(list.body.data[0]).toMatchObject({
      participant: { id: 'u1' },
      isBlocked: false,
      blockedByMe: false,
      blockedMe: false,
      unreadCount: 0,
    });

    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.message.findMany.mockResolvedValue([]);
    prismaMock.block.findFirst.mockResolvedValue(null);
    const page = await request(app)
      .get('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token));
    expect(page.status).toBe(200);
    expect(page.body.data).toMatchObject({
      participant: { id: 'u1' },
      messages: [],
      hasMore: false,
      nextCursor: null,
    });
  });

  it('sends from the second participant without a client id when no socket server is attached', async () => {
    const token = loginAs('u2');
    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.message.create.mockResolvedValue(
      message({ id: 'm5', senderId: 'u2', text: 'hey', clientMessageId: null })
    );
    prismaMock.chatConversation.update.mockResolvedValue({});

    const original = (ioMock as any).io;
    (ioMock as any).io = undefined;
    try {
      const res = await request(app)
        .post('/api/v1/chat/conversations/c1/messages')
        .set(authHeader(token))
        .send({ text: 'hey' });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ id: 'm5', isFromCurrentUser: true });
    } finally {
      (ioMock as any).io = original;
    }

    expect(prismaMock.message.findUnique).not.toHaveBeenCalled();
    expect(ioMock.to).not.toHaveBeenCalled();
    expect(ioMock.emit).not.toHaveBeenCalled();
  });

  it('rethrows a non-unique transaction failure', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.message.create.mockRejectedValue({ code: 'P2026' });

    const res = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hello' });
    expect(res.status).toBe(500);
    expect(prismaMock.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientMessageId: undefined }),
      })
    );
  });

  it('recovers a unique-race retry that lost to another request', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.message.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(message({ id: 'm8', senderId: 'u1', text: 'hello', clientMessageId: 'client-1' }));
    prismaMock.message.create.mockRejectedValueOnce({ code: 'P2002' });

    const res = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hello', clientMessageId: 'client-1' });
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe('m8');
  });
});
