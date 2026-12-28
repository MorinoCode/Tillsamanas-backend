import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app, ioMock } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, event } from './support/fixtures';
import { authHeader, loginAs } from './support/http';

const member = { name: 'Member One', avatarUrl: null, deletedAt: null };

function row(overrides: Record<string, unknown> = {}): any {
  return {
    id: 'msg1',
    eventId: 'e1',
    channel: 'CHAT',
    senderId: 'u1',
    text: 'Hello',
    clientMessageId: null,
    systemType: null,
    systemDetail: null,
    hiddenAt: null,
    editedAt: null,
    deletedAt: null,
    createdAt: NOW,
    sender: member,
    replyTo: null,
    ...overrides,
  };
}

const quote = (overrides: Record<string, unknown> = {}) => ({
  id: 'q1',
  senderId: 'u3',
  text: 'Question?',
  hiddenAt: null,
  deletedAt: null,
  sender: { ...member, name: 'Member Three' },
  ...overrides,
});

const auth = (userId = 'u1') => authHeader(loginAs(userId));
const noticed = () =>
  prismaMock.notification.createManyAndReturn.mock.calls.flatMap(([args]: any[]) =>
    args.data.map((notice: any) => [notice.userId, notice.type])
  );

beforeEach(() => {
  const room: any = { emit: ioMock.emit };
  room.except = vi.fn(() => room);
  ioMock.to.mockReturnValue(room);
  prismaMock.event.findUnique.mockResolvedValue(event());
  prismaMock.eventAttendee.findUnique.mockResolvedValue({ status: 'APPROVED' });
  prismaMock.eventAttendee.count.mockResolvedValue(1);
  prismaMock.block.findFirst.mockResolvedValue(null);
  prismaMock.block.count.mockResolvedValue(0);
  prismaMock.block.findMany.mockResolvedValue([]);
  prismaMock.eventMute.findUnique.mockResolvedValue(null);
  prismaMock.eventMute.findMany.mockResolvedValue([]);
  prismaMock.eventChatMessage.findUnique.mockResolvedValue(null);
  prismaMock.eventChatMessage.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.user.findMany.mockImplementation(async ({ where }: any) =>
    where.id.in.map((id: string) => ({ id }))
  );
  prismaMock.notification.createManyAndReturn.mockImplementation(async ({ data }: any) =>
    data.map((notice: any, index: number) => ({ id: `n${index}`, createdAt: NOW, ...notice }))
  );
});

describe('reading event messages', () => {
  it('blanks deleted text and quotes the reader may not see', async () => {
    prismaMock.eventMute.findUnique.mockResolvedValue({ userId: 'u1' });
    prismaMock.block.findMany.mockResolvedValue([
      { blockerId: 'u1', blockedId: 'u8' },
      { blockerId: 'u9', blockedId: 'u1' },
    ]);
    prismaMock.eventChatMessage.findMany.mockResolvedValue([
      row({ id: 'd', replyTo: quote({ senderId: 'u9' }) }),
      row({ id: 'c', replyTo: quote({ sender: { ...member, deletedAt: NOW } }) }),
      row({ id: 'b', deletedAt: NOW, replyTo: quote() }),
      row({ id: 'a', editedAt: NOW }),
    ]);
    const res = await request(app).get('/api/v1/events/e1/chat').set(auth());
    expect(res.status).toBe(200);
    expect(res.body.data.muted).toBe(true);
    const [a, b, c, d] = res.body.data.messages;
    expect(a.editedAt).toBe(NOW.toISOString());
    expect(b).toMatchObject({ deleted: true, text: '', replyTo: null });
    expect(c.replyTo).toMatchObject({ senderName: 'Former member', text: 'Question?' });
    expect(d.replyTo).toMatchObject({ senderName: null, text: '', deleted: true });
    expect(prismaMock.eventChatMessage.findMany.mock.calls[0][0].where.senderId).toEqual({
      notIn: ['u8', 'u9'],
    });
  });

  it('pages back with a cursor and rejects a broken one', async () => {
    prismaMock.eventChatMessage.findMany.mockResolvedValue([row({ id: 'b' }), row({ id: 'a' })]);
    const page = await request(app)
      .get(`/api/v1/events/e1/chat?limit=1&before=${NOW.toISOString()}`)
      .set(auth());
    expect(page.body.data).toMatchObject({ hasMore: true, nextCursor: NOW.toISOString() });
    const odd = await request(app).get('/api/v1/events/e1/chat?limit=x').set(auth());
    expect(odd.status).toBe(200);
    const bad = await request(app).get('/api/v1/events/e1/chat?before=x').set(auth());
    expect(bad.status).toBe(400);
  });

  it('hides comments of hidden events and from blocked members', async () => {
    prismaMock.block.findFirst.mockResolvedValue({ id: 'b1' });
    prismaMock.block.count.mockResolvedValue(1);
    expect((await request(app).get('/api/v1/events/e1/comments').set(auth())).status).toBe(404);
    expect((await request(app).get('/api/v1/events/e1/chat').set(auth())).status).toBe(403);
    prismaMock.event.findUnique.mockResolvedValue(event({ hiddenAt: NOW }));
    expect((await request(app).get('/api/v1/events/e1/comments').set(auth())).status).toBe(404);
  });
});

describe('sending event messages', () => {
  const send = (path: string, body: object, userId = 'u1') =>
    request(app).post(`/api/v1/events/e1/${path}`).set(auth(userId)).send(body);

  it('rejects empty text and a conversation the sender cannot open', async () => {
    expect((await send('chat', { text: ' ' })).status).toBe(400);
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ cancelledAt: NOW }));
    expect((await send('chat', { text: 'Hi' })).body.code).toBe('EVENT_CHAT_ARCHIVED');
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    expect((await send('chat', { text: 'Hi' })).body.code).toBe('EVENT_CHAT_FORBIDDEN');
  });

  it('refuses the private address in a comment only from people who know it', async () => {
    prismaMock.event.findUnique.mockResolvedValue(event({ privateVenue: 'Storgatan 12' }));
    const insider = await send('comments', { text: 'Come to Storgatan 12' });
    expect(insider.body.code).toBe('COMMENT_PRIVATE_LOCATION');
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.eventChatMessage.create.mockResolvedValue(row({ channel: 'PUBLIC' }));
    expect((await send('comments', { text: 'Is it Storgatan 12?' })).status).toBe(201);
    expect(noticed()).toEqual([['u2', 'EVENT_COMMENT']]);
    expect(ioMock.to).not.toHaveBeenCalledWith('event_chat_e1');
  });

  it('returns the stored message for a repeated send', async () => {
    prismaMock.eventChatMessage.findUnique.mockResolvedValueOnce(row());
    expect((await send('chat', { text: 'Hello', clientMessageId: 'c1' })).status).toBe(200);
    prismaMock.eventChatMessage.findUnique.mockResolvedValueOnce(row({ hiddenAt: NOW }));
    expect((await send('chat', { text: 'Hello', clientMessageId: 'c1' })).status).toBe(410);
    // Two sends raced: the loser answers with the winner's row.
    prismaMock.eventChatMessage.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(row());
    prismaMock.eventChatMessage.create.mockRejectedValueOnce({ code: 'P2002' });
    expect((await send('chat', { text: 'Hello', clientMessageId: 'c1' })).status).toBe(200);
    prismaMock.eventChatMessage.create.mockRejectedValueOnce(new Error('db down'));
    expect((await send('chat', { text: 'Hello' })).status).toBe(500);
  });

  it('quotes only an available message', async () => {
    prismaMock.eventChatMessage.findFirst.mockResolvedValue(null);
    expect((await send('chat', { text: 'Yes', replyToId: 'q1' })).body.code).toBe('REPLY_UNAVAILABLE');
    prismaMock.eventChatMessage.findFirst.mockResolvedValue({ senderId: 'u3' });
    prismaMock.eventChatMessage.create.mockResolvedValue(row({ replyTo: quote() }));
    prismaMock.block.findMany.mockResolvedValue([{ blockerId: 'u1', blockedId: 'u7' }]);
    const sent = await send('chat', { text: 'Yes', replyToId: 'q1' });
    expect(sent.body.data.replyTo).toMatchObject({ senderName: 'Member Three', text: 'Question?' });
    expect(noticed()).toEqual([['u3', 'EVENT_MESSAGE_REPLY']]);
  });

  it('does not notify a quoted guest who left the event', async () => {
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventChatMessage.findFirst.mockResolvedValue({ senderId: 'u3' });
    prismaMock.eventChatMessage.create.mockResolvedValue(row({ replyTo: quote() }));
    expect((await send('chat', { text: 'Yes', replyToId: 'q1' })).status).toBe(201);
    expect(noticed()).toEqual([]);
  });

  it('notifies guests of a host message, except muted, blocked, told and departed ones', async () => {
    prismaMock.eventAttendee.findMany.mockResolvedValue(
      ['g1', 'g2', 'g3', 'g4', 'g5'].map((userId) => ({ userId }))
    );
    prismaMock.eventMute.findMany.mockResolvedValue([{ userId: 'g2' }]);
    prismaMock.block.findMany.mockResolvedValue([{ blockerId: 'g3', blockedId: 'u2' }]);
    prismaMock.notification.findMany.mockResolvedValue([{ userId: 'g4' }]);
    prismaMock.user.findMany.mockResolvedValue(['g1', 'g2', 'g3', 'g4'].map((id) => ({ id })));
    prismaMock.eventChatMessage.create.mockResolvedValue(row({ senderId: 'u2' }));
    expect((await send('chat', { text: 'Hi all' }, 'u2')).status).toBe(201);
    expect(noticed()).toEqual([['g1', 'EVENT_HOST_MESSAGE']]);

    prismaMock.notification.createManyAndReturn.mockClear();
    prismaMock.eventMute.findMany.mockResolvedValue([{ userId: 'g1' }, { userId: 'g2' }]);
    await send('chat', { text: 'Again' }, 'u2');
    expect(noticed()).toEqual([]);
  });

  it('keeps a stored message when the notice fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    prismaMock.eventChatMessage.create.mockResolvedValue(row());
    prismaMock.block.findMany.mockRejectedValue(new Error('down'));
    expect((await send('chat', { text: 'Hello' })).status).toBe(201);
    expect(error).toHaveBeenCalledWith('[events] message notice failed:', 'down');
    error.mockRestore();
  });
});

describe('editing and deleting', () => {
  const path = '/api/v1/events/e1/messages/msg1';
  const edit = (text = 'New', userId = 'u1') =>
    request(app).patch(path).set(auth(userId)).send({ text });

  it('lets only the author edit, inside the window', async () => {
    expect((await edit(' ')).status).toBe(400);
    prismaMock.eventChatMessage.findFirst.mockResolvedValue(null);
    expect((await edit()).status).toBe(404);
    prismaMock.eventChatMessage.findFirst.mockResolvedValue({ senderId: 'u1', channel: 'CHAT' });
    prismaMock.eventChatMessage.findUniqueOrThrow.mockResolvedValue(
      row({ text: 'New', editedAt: NOW })
    );
    expect((await edit()).body.data).toMatchObject({ text: 'New', editedAt: NOW.toISOString() });
    expect(ioMock.emit).toHaveBeenCalledWith(
      'event_chat_message',
      expect.objectContaining({ id: 'msg1', text: 'New' })
    );
    expect((await edit('New', 'u2')).body.code).toBe('MESSAGE_NOT_YOURS');
    prismaMock.eventChatMessage.updateMany.mockResolvedValue({ count: 0 });
    expect((await edit()).body.code).toBe('MESSAGE_EDIT_EXPIRED');
  });

  it('refuses an edit without access, after the archive or with the private address', async () => {
    prismaMock.eventChatMessage.findFirst.mockResolvedValue({ senderId: 'u1', channel: 'PUBLIC' });
    prismaMock.event.findUnique.mockResolvedValue(event({ privateVenue: 'Storgatan 12' }));
    expect((await edit('At Storgatan 12')).body.code).toBe('COMMENT_PRIVATE_LOCATION');
    prismaMock.event.findUnique.mockResolvedValue(event({ cancelledAt: NOW }));
    expect((await edit()).body.code).toBe('EVENT_CHAT_ARCHIVED');
    prismaMock.event.findUnique.mockResolvedValue(null);
    expect((await edit()).status).toBe(404);
    prismaMock.eventChatMessage.findFirst.mockRejectedValue(new Error('down'));
    expect((await edit()).status).toBe(500);
  });

  it('lets the author or the host delete, and nobody else', async () => {
    const remove = (userId: string) => request(app).delete(path).set(auth(userId));
    const hosted = { senderId: 'u1', event: { hostId: 'u2', hiddenAt: null } };
    prismaMock.eventChatMessage.findFirst.mockResolvedValue(hosted);
    prismaMock.eventChatMessage.findUniqueOrThrow.mockResolvedValueOnce(row({ deletedAt: NOW }));
    expect((await remove('u1')).body.data).toMatchObject({ deleted: true, text: '' });
    expect(ioMock.emit).toHaveBeenCalledWith('event_chat_changed', { eventId: 'e1' });
    ioMock.emit.mockClear();
    prismaMock.eventChatMessage.findUniqueOrThrow.mockResolvedValueOnce(
      row({ deletedAt: NOW, channel: 'PUBLIC' })
    );
    expect((await remove('u2')).status).toBe(200);
    expect(ioMock.emit).not.toHaveBeenCalled();
    expect((await remove('u3')).status).toBe(404);
    prismaMock.eventChatMessage.findFirst.mockRejectedValue(new Error('down'));
    expect((await remove('u1')).status).toBe(500);
  });
});

describe('muting', () => {
  it('stores and clears the caller mute', async () => {
    const path = '/api/v1/events/e1/mute';
    expect((await request(app).put(path).set(auth())).body.data.muted).toBe(true);
    expect((await request(app).delete(path).set(auth())).body.data.muted).toBe(false);
    prismaMock.event.findUnique.mockResolvedValue(null);
    expect((await request(app).put(path).set(auth())).status).toBe(404);
    prismaMock.event.findUnique.mockRejectedValue(new Error('down'));
    expect((await request(app).put(path).set(auth())).status).toBe(500);
    prismaMock.eventMute.deleteMany.mockRejectedValue(new Error('down'));
    expect((await request(app).delete(path).set(auth())).status).toBe(500);
  });
});

describe('reporting and moderating an event message', () => {
  const report = (userId = 'u1') =>
    request(app)
      .post('/api/v1/reports')
      .set(auth(userId))
      .send({ targetType: 'MESSAGE', targetId: 'msg1', reason: 'HARASSMENT' });

  it('stores evidence, but not for strangers or the author', async () => {
    prismaMock.message.findUnique.mockResolvedValue(null);
    prismaMock.eventChatMessage.findFirst.mockResolvedValue(null);
    expect((await report()).status).toBe(404);

    const stored = row({ senderId: 'u3', editedAt: NOW, event: { title: 'Fika' } });
    prismaMock.eventChatMessage.findFirst.mockResolvedValue(stored);
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.report.create.mockResolvedValue({ id: 'r1', createdAt: NOW, status: 'OPEN' });
    expect((await report()).status).toBe(201);
    expect(prismaMock.report.create.mock.calls[0][0].data.evidence.message).toMatchObject({
      text: 'Hello',
      channel: 'CHAT',
      eventId: 'e1',
      eventTitle: 'Fika',
      editedAt: NOW.toISOString(),
    });
    prismaMock.eventChatMessage.findFirst.mockResolvedValue({ ...stored, editedAt: null });
    expect((await report('u3')).status).toBe(400);
    expect((await report()).status).toBe(201);
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    expect((await report()).status).toBe(404);
  });

  it('hides and restores it like a private message', async () => {
    const { hideMessage, restoreMessage } = await import('../../src/services/moderation');
    const input = { moderatorId: 'mod1', messageId: 'msg1' };
    prismaMock.message.findUnique.mockResolvedValue(null);
    prismaMock.eventChatMessage.findUnique.mockResolvedValue({
      id: 'msg1',
      eventId: 'e1',
      hiddenAt: null,
    });
    await hideMessage(input);
    expect(prismaMock.eventChatMessage.update.mock.calls[0][0].data.hiddenAt).toBeInstanceOf(Date);
    expect(await restoreMessage(input)).toEqual({ id: 'msg1' });
    expect(prismaMock.eventChatMessage.update.mock.calls[1][0].data.hiddenAt).toBeNull();
    expect(ioMock.emit).toHaveBeenCalledTimes(2);
    expect(ioMock.emit).toHaveBeenCalledWith('event_chat_changed', { eventId: 'e1' });
    expect(prismaMock.message.update).not.toHaveBeenCalled();
  });
});
