import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  servers: [] as any[],
  broadcasts: [] as any[],
  verifyToken: vi.fn(),
  hasActiveSession: vi.fn(),
  batchCheckActiveSessions: vi.fn(),
  getRedisClient: vi.fn(),
  recordSocketAuthFailure: vi.fn(),
  recordSocketDisconnect: vi.fn(),
  createAdapter: vi.fn(),
  adapterResult: { name: 'redis-adapter' },
}));

vi.mock('socket.io', () => ({
  Server: class {
    handlers: Record<string, (...args: any[]) => any> = {};
    middleware: ((socket: any, next: () => void) => void) | undefined;
    adapterFn: unknown;
    constructor(
      public server: unknown,
      public options: unknown
    ) {
      boundary.servers.push(this);
    }
    use(fn: (socket: any, next: () => void) => void) {
      this.middleware = fn;
    }
    on(event: string, fn: (...args: any[]) => any) {
      this.handlers[event] = fn;
    }
    adapter(fn: unknown) {
      this.adapterFn = fn;
    }
    to(room: string) {
      return {
        emit: (event: string, payload: unknown) =>
          boundary.broadcasts.push([room, event, payload]),
      };
    }
  },
}));
vi.mock('@socket.io/redis-adapter', () => ({
  createAdapter: boundary.createAdapter,
}));
vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));
vi.mock('../../src/utils/jwt', () => ({ verifyToken: boundary.verifyToken }));
vi.mock('../../src/db/redis', () => ({
  getRedisClient: boundary.getRedisClient,
}));
vi.mock('../../src/middlewares/auth', () => ({
  hasActiveSession: boundary.hasActiveSession,
  batchCheckActiveSessions: boundary.batchCheckActiveSessions,
}));
vi.mock('../../src/middlewares/metrics', () => ({
  recordSocketAuthFailure: boundary.recordSocketAuthFailure,
  recordSocketDisconnect: boundary.recordSocketDisconnect,
}));

import { resetServiceDb, serviceDb } from './support/db';
import {
  disconnectSessionSockets,
  getSocketIO,
  initSocketIO,
} from '../../src/modules/chat/chat.gateway';

function fakeSocket(data: Record<string, unknown> = { userId: 'u1', sessionId: 's1' }) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  const rooms = new Set<string>();
  const socket = {
    data,
    handshake: { auth: {} as Record<string, unknown>, headers: {} as Record<string, unknown> },
    rooms,
    emit: vi.fn(),
    join: vi.fn((room: string) => rooms.add(room)),
    leave: vi.fn((room: string) => rooms.delete(room)),
    on: vi.fn((event: string, handler: (...args: any[]) => any) => {
      handlers[event] = handler;
    }),
    to: vi.fn(() => ({ emit: vi.fn() })),
    disconnect: vi.fn(),
    handlers,
  };
  return socket;
}

async function boot(redisClient?: unknown) {
  const io = await initSocketIO({} as any, ['http://web.test'], redisClient as any);
  const server = boundary.servers[boundary.servers.length - 1];
  return { io, server, connect: (socket: any) => server.handlers.connection(socket) };
}

const conversation = {
  user1Id: 'u1',
  user2Id: 'u2',
  user1: { deletedAt: null },
  user2: { deletedAt: null },
  invite: { status: 'ACCEPTED' },
};

function createdMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    senderId: 'u1',
    text: 'hello',
    isRead: false,
    hiddenAt: null,
    clientMessageId: null,
    createdAt: new Date('2026-12-06T12:00:00Z'),
    ...overrides,
  };
}

beforeEach(() => {
  resetServiceDb();
  boundary.servers.length = 0;
  boundary.broadcasts.length = 0;
  boundary.verifyToken.mockReset();
  boundary.hasActiveSession.mockReset().mockResolvedValue(true);
  boundary.batchCheckActiveSessions.mockReset().mockImplementation(
    async (sessions: Array<{ sid: string }>) => new Set(sessions.map((s) => s.sid))
  );
  boundary.getRedisClient.mockReset().mockReturnValue(null);
  boundary.recordSocketAuthFailure.mockReset();
  boundary.recordSocketDisconnect.mockReset();
  boundary.createAdapter.mockReset().mockReturnValue(boundary.adapterResult);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('socket authentication', () => {
  it('allows a guest without a token', async () => {
    const { io, server } = await boot();
    const next = vi.fn();
    server.middleware(fakeSocket(), next);
    await vi.waitFor(() => expect(next).toHaveBeenCalled());
    expect(boundary.verifyToken).not.toHaveBeenCalled();
    expect(getSocketIO()).toBe(io);
  });

  it('treats a non-string handshake credential as a guest', async () => {
    const { server } = await boot();
    const next = vi.fn();
    const socket = fakeSocket({});
    socket.handshake.auth.token = 12345;
    server.middleware(socket, next);

    await vi.waitFor(() => expect(next).toHaveBeenCalled());
    expect(boundary.verifyToken).not.toHaveBeenCalled();
    expect(boundary.recordSocketAuthFailure).not.toHaveBeenCalled();
    expect(socket.data.userId).toBeUndefined();
  });

  it('rejects an invalid token as a guest and records the failure', async () => {
    boundary.verifyToken.mockImplementation(() => {
      throw new Error('bad token');
    });
    const { server } = await boot();
    const next = vi.fn();
    const socket = fakeSocket({});
    socket.handshake.auth.token = 'Bearer broken';
    server.middleware(socket, next);

    await vi.waitFor(() => expect(next).toHaveBeenCalled());
    expect(socket.data.userId).toBeUndefined();
    expect(boundary.recordSocketAuthFailure).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith('[Socket Auth Warning]: Invalid token supplied');
  });

  it('rejects a revoked session but accepts a live one', async () => {
    boundary.verifyToken.mockReturnValue({ userId: 'u1', sid: 's1' });
    boundary.hasActiveSession.mockResolvedValueOnce(false);
    const { server } = await boot();
    const revoked = fakeSocket({});
    revoked.handshake.headers.authorization = 'Bearer live-token';
    const revokedNext = vi.fn();
    server.middleware(revoked, revokedNext);
    await vi.waitFor(() => expect(revokedNext).toHaveBeenCalled());
    expect(boundary.recordSocketAuthFailure).toHaveBeenCalledTimes(1);
    expect(revoked.data.userId).toBeUndefined();

    const live = fakeSocket({});
    live.handshake.auth.token = 'live-token';
    const liveNext = vi.fn();
    server.middleware(live, liveNext);
    await vi.waitFor(() => expect(liveNext).toHaveBeenCalled());
    expect(live.data).toEqual({ userId: 'u1', sessionId: 's1' });
  });
});

describe('session socket teardown', () => {
  const remote = (sessionId: string) => ({
    data: { sessionId },
    disconnect: vi.fn(),
  });

  it('disconnects one revoked session without touching the caller', async () => {
    const revoked = remote('s2');
    const caller = remote('s1');
    const io = {
      in: vi.fn(() => ({ fetchSockets: async () => [revoked, caller] })),
    };

    await disconnectSessionSockets(io as any, 'u1', { onlySessionId: 's2' });

    expect(io.in).toHaveBeenCalledWith('u1');
    expect(revoked.disconnect).toHaveBeenCalledWith(true);
    expect(caller.disconnect).not.toHaveBeenCalled();
  });

  it('keeps the current session and contains an adapter failure', async () => {
    const caller = remote('s1');
    const other = remote('s2');
    const io = {
      in: vi.fn(() => ({ fetchSockets: async () => [caller, other] })),
    };
    await disconnectSessionSockets(io as any, 'u1', { keepSessionId: 's1' });
    expect(caller.disconnect).not.toHaveBeenCalled();
    expect(other.disconnect).toHaveBeenCalledWith(true);

    const failing = {
      in: vi.fn(() => ({
        fetchSockets: async () => {
          throw new Error('adapter down');
        },
      })),
    };
    await expect(
      disconnectSessionSockets(failing as any, 'u1', { keepSessionId: 's1' })
    ).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(
      '[socket.io] session disconnect failed:',
      expect.any(Error)
    );
  });
});

describe('connection rooms', () => {
  it('joins the member rooms and sends the instance frame', async () => {
    const { connect } = await boot();
    const socket = fakeSocket();
    connect(socket);

    expect(socket.emit).toHaveBeenCalledWith('server_instance', {
      instance: expect.any(String),
    });
    expect(socket.join).toHaveBeenCalledWith('u1');
    expect(socket.join).toHaveBeenCalledWith('members');
  });

  it('does not join personal rooms for a guest', async () => {
    const { connect } = await boot();
    const socket = fakeSocket({});
    connect(socket);
    expect(socket.join).not.toHaveBeenCalled();
  });
});

describe('join and leave conversation', () => {
  it('requires a conversation id and an authenticated member', async () => {
    const { connect } = await boot();
    const guest = fakeSocket({});
    connect(guest);
    const ack = vi.fn();
    await guest.handlers.join_conversation('', ack);
    expect(ack).toHaveBeenCalledWith({ ok: false, error: 'not_a_member' });

    const member = fakeSocket();
    connect(member);
    const memberAck = vi.fn();
    await member.handlers.join_conversation(null, memberAck);
    expect(memberAck).toHaveBeenCalledWith({ ok: false, error: 'not_a_member' });
  });

  it('disconnects a revoked session and rejects an unknown or foreign conversation', async () => {
    const { connect } = await boot();
    const socket = fakeSocket();
    connect(socket);

    boundary.hasActiveSession.mockResolvedValueOnce(false);
    const revokedAck = vi.fn();
    await socket.handlers.join_conversation('c1', revokedAck);
    expect(revokedAck).toHaveBeenCalledWith({ ok: false, error: 'session_revoked' });
    expect(socket.disconnect).toHaveBeenCalledWith(true);

    serviceDb.chatConversation.findUnique.mockResolvedValueOnce(null);
    const missingAck = vi.fn();
    await socket.handlers.join_conversation('missing', missingAck);
    expect(missingAck).toHaveBeenCalledWith({ ok: false, error: 'not_a_member' });

    serviceDb.chatConversation.findUnique.mockResolvedValueOnce({
      user1Id: 'a',
      user2Id: 'b',
    });
    const foreignAck = vi.fn();
    await socket.handlers.join_conversation('foreign', foreignAck);
    expect(foreignAck).toHaveBeenCalledWith({ ok: false, error: 'not_a_member' });
  });

  it('joins when an acknowledgement is not a function', async () => {
    const { connect } = await boot();
    const socket = fakeSocket();
    connect(socket);

    serviceDb.chatConversation.findUnique.mockResolvedValueOnce({
      user1Id: 'u1',
      user2Id: 'u2',
    });
    await socket.handlers.join_conversation('c1', {});

    expect(socket.join).toHaveBeenCalledWith('conv_c1');
  });

  it('joins a member conversation and reports a store failure', async () => {
    const { connect } = await boot();
    const socket = fakeSocket();
    connect(socket);

    serviceDb.chatConversation.findUnique.mockResolvedValueOnce({
      user1Id: 'u2',
      user2Id: 'u1',
    });
    const okAck = vi.fn();
    await socket.handlers.join_conversation('c1', okAck);
    expect(okAck).toHaveBeenCalledWith({ ok: true });
    expect(socket.join).toHaveBeenCalledWith('conv_c1');

    serviceDb.chatConversation.findUnique.mockRejectedValueOnce(new Error('db down'));
    const failAck = vi.fn();
    await socket.handlers.join_conversation('c2', failAck);
    expect(failAck).toHaveBeenCalledWith({ ok: false, error: 'server_error' });
    expect(console.error).toHaveBeenCalledWith(
      '[Socket.IO join_conversation error]:',
      expect.any(Error)
    );
  });

  it('rate limits join_conversation per member before the database lookups', async () => {
    const { connect } = await boot();
    const socket = fakeSocket();
    connect(socket);
    serviceDb.chatConversation.findUnique.mockResolvedValue({
      user1Id: 'u1',
      user2Id: 'u2',
    });

    for (let index = 0; index < 60; index += 1) {
      const ack = vi.fn();
      await socket.handlers.join_conversation(`c${index}`, ack);
      expect(ack).toHaveBeenCalledWith({ ok: true });
    }
    expect(serviceDb.chatConversation.findUnique).toHaveBeenCalledTimes(60);

    const limitedAck = vi.fn();
    await socket.handlers.join_conversation('c-over', limitedAck);
    expect(limitedAck).toHaveBeenCalledWith({ ok: false, error: 'rate_limited' });
    expect(serviceDb.chatConversation.findUnique).toHaveBeenCalledTimes(60);
    expect(boundary.hasActiveSession).toHaveBeenCalledTimes(60);
  });

  it('leaves only when an id is supplied', async () => {
    const { connect } = await boot();
    const socket = fakeSocket();
    connect(socket);
    socket.handlers.leave_conversation('');
    expect(socket.leave).not.toHaveBeenCalled();
    socket.handlers.leave_conversation('c1');
    expect(socket.leave).toHaveBeenCalledWith('conv_c1');
  });
});

describe('send_message', () => {
  async function sender(userId = 'u1') {
    const { connect } = await boot();
    const socket = fakeSocket({ userId, sessionId: 's1' });
    connect(socket);
    socket.join('conv_c1');
    return socket;
  }

  it('ignores a missing member, conversation or text', async () => {
    const { connect } = await boot();
    const guest = fakeSocket({});
    connect(guest);
    await guest.handlers.send_message({ conversationId: 'c1', text: 'hi' });
    expect(guest.emit).not.toHaveBeenCalledWith('message_error', expect.anything());

    const socket = await sender();
    await socket.handlers.send_message({ text: 'hi' });
    await socket.handlers.send_message({ conversationId: 'c1', text: '   ' });
    expect(serviceDb.chatConversation.findUnique).not.toHaveBeenCalled();
  });

  it('ignores a non-string message body', async () => {
    const socket = await sender();
    await socket.handlers.send_message({ conversationId: 'c1', text: 42 });

    expect(serviceDb.chatConversation.findUnique).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('disconnects a socket whose session was revoked', async () => {
    const socket = await sender();
    boundary.hasActiveSession.mockResolvedValueOnce(false);
    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });

  it('limits one socket to thirty messages per minute', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    try {
      const socket = await sender();
      serviceDb.chatConversation.findUnique.mockResolvedValue(null);
      for (let index = 0; index < 31; index += 1) {
        await socket.handlers.send_message({ conversationId: 'c1', text: `m${index}` });
      }
      expect(socket.emit).toHaveBeenCalledWith('message_error', {
        message: 'You are sending messages too quickly.',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one send budget across every socket of the same member', async () => {
    const { connect } = await boot();
    const first = fakeSocket({ userId: 'u1', sessionId: 's1' });
    const second = fakeSocket({ userId: 'u1', sessionId: 's2' });
    connect(first);
    connect(second);
    first.join('conv_c1');
    second.join('conv_c1');
    serviceDb.chatConversation.findUnique.mockResolvedValue(null);

    for (let index = 0; index < 30; index += 1) {
      await first.handlers.send_message({ conversationId: 'c1', text: `m${index}` });
    }
    expect(first.emit).not.toHaveBeenCalledWith('message_error', expect.anything());

    await second.handlers.send_message({ conversationId: 'c1', text: 'over' });
    expect(second.emit).toHaveBeenCalledWith('message_error', {
      message: 'You are sending messages too quickly.',
    });
  });

  it('requires the socket to have joined the room', async () => {
    const { connect } = await boot();
    const socket = fakeSocket();
    connect(socket);
    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });
    expect(serviceDb.chatConversation.findUnique).not.toHaveBeenCalled();
  });

  it('rejects missing, foreign, unaccepted and deleted-recipient conversations', async () => {
    const socket = await sender();
    serviceDb.chatConversation.findUnique.mockResolvedValueOnce(null);
    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });

    serviceDb.chatConversation.findUnique.mockResolvedValueOnce({
      ...conversation,
      user1Id: 'a',
      user2Id: 'b',
    });
    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });

    serviceDb.chatConversation.findUnique.mockResolvedValueOnce({
      ...conversation,
      invite: { status: 'PENDING' },
    });
    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });

    serviceDb.chatConversation.findUnique.mockResolvedValueOnce({
      ...conversation,
      user2: { deletedAt: new Date() },
    });
    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });
    expect(socket.emit).toHaveBeenCalledWith('message_error', {
      code: 'MEMBER_DELETED',
      message:
        'This member deleted their account. The conversation history is read-only.',
    });
    expect(serviceDb.block.findFirst).not.toHaveBeenCalled();
  });

  it('rejects a blocked pair in either direction', async () => {
    const socket = await sender();
    serviceDb.chatConversation.findUnique.mockResolvedValue(conversation);
    serviceDb.block.findFirst.mockResolvedValue({ id: 'block-1' });

    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });

    expect(serviceDb.block.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { blockerId: 'u1', blockedId: 'u2' },
            { blockerId: 'u2', blockedId: 'u1' },
          ],
        },
      })
    );
    expect(socket.emit).toHaveBeenCalledWith('message_error', {
      code: 'BLOCKED',
      message: 'You cannot send messages in this conversation.',
    });
  });

  it('echoes an existing idempotent message unless it is hidden', async () => {
    const socket = await sender();
    serviceDb.chatConversation.findUnique.mockResolvedValue(conversation);
    serviceDb.block.findFirst.mockResolvedValue(null);

    serviceDb.message.findUnique.mockResolvedValueOnce(createdMessage());
    await socket.handlers.send_message({
      conversationId: 'c1',
      text: 'hi',
      clientMessageId: 'client-1',
    });
    expect(socket.emit).toHaveBeenCalledWith(
      'receive_message',
      expect.objectContaining({ id: 'm1', conversationId: 'c1', clientMessageId: null })
    );

    serviceDb.message.findUnique.mockResolvedValueOnce(
      createdMessage({ hiddenAt: new Date() })
    );
    socket.emit.mockClear();
    await socket.handlers.send_message({
      conversationId: 'c1',
      text: 'hi',
      clientMessageId: 'client-1',
    });
    expect(socket.emit).not.toHaveBeenCalledWith('receive_message', expect.anything());
  });

  it('delivers a message from the second participant to the first', async () => {
    const socket = await sender('u1');
    serviceDb.chatConversation.findUnique.mockResolvedValue({
      ...conversation,
      user1Id: 'u2',
      user2Id: 'u1',
    });
    serviceDb.block.findFirst.mockResolvedValue(null);
    serviceDb.message.create.mockResolvedValue(createdMessage({ senderId: 'u1' }));
    serviceDb.chatConversation.update.mockResolvedValue({});

    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });

    expect(serviceDb.message.create).toHaveBeenCalledTimes(1);
    expect(serviceDb.message.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ senderId: 'u1' }) })
    );
    expect(boundary.broadcasts).toEqual(
      expect.arrayContaining([
        ['conv_c1', 'receive_message', expect.objectContaining({ id: 'm1' })],
        ['u2', 'new_message_notification', expect.objectContaining({ conversationId: 'c1' })],
      ])
    );
  });

  it('rejects a message when the selected recipient deleted their account', async () => {
    const socket = await sender();
    serviceDb.chatConversation.findUnique.mockResolvedValue({
      ...conversation,
      user1Id: 'u2',
      user2Id: 'u1',
      user1: { deletedAt: new Date() },
    });

    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });

    expect(socket.emit).toHaveBeenCalledWith('message_error', {
      code: 'MEMBER_DELETED',
      message:
        'This member deleted their account. The conversation history is read-only.',
    });
    expect(serviceDb.block.findFirst).not.toHaveBeenCalled();
    expect(serviceDb.message.create).not.toHaveBeenCalled();
  });

  it('creates a message without an idempotency key', async () => {
    const socket = await sender();
    serviceDb.chatConversation.findUnique.mockResolvedValue(conversation);
    serviceDb.block.findFirst.mockResolvedValue(null);
    serviceDb.message.create.mockResolvedValue(createdMessage());
    serviceDb.chatConversation.update.mockResolvedValue({});

    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });

    expect(serviceDb.message.create).toHaveBeenCalledTimes(1);
    const [createArgs] = serviceDb.message.create.mock.calls[0];
    expect(Object.hasOwn(createArgs.data, 'clientMessageId')).toBe(true);
    expect(createArgs.data.clientMessageId).toBeUndefined();
  });

  it('logs a non-idempotency transaction failure', async () => {
    const socket = await sender();
    serviceDb.chatConversation.findUnique.mockResolvedValue(conversation);
    serviceDb.block.findFirst.mockResolvedValue(null);
    serviceDb.$transaction.mockRejectedValueOnce(new Error('db down'));

    await socket.handlers.send_message({ conversationId: 'c1', text: 'hi' });

    expect(serviceDb.message.findUnique).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      '[Socket.IO send_message error]:',
      expect.any(Error)
    );
  });

  it('creates a message, bumps the conversation and notifies the recipient', async () => {
    const socket = await sender();
    serviceDb.chatConversation.findUnique.mockResolvedValue(conversation);
    serviceDb.block.findFirst.mockResolvedValue(null);
    serviceDb.message.create.mockResolvedValue(createdMessage());
    serviceDb.chatConversation.update.mockResolvedValue({});
    const io = getSocketIO()!;

    await socket.handlers.send_message({
      conversationId: 'c1',
      text: '  hello  ',
      clientMessageId: ' client-1 ',
    });

    expect(serviceDb.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          text: 'hello',
          clientMessageId: 'client-1',
        }),
      })
    );
    expect(serviceDb.chatConversation.update).toHaveBeenCalled();
    expect(boundary.broadcasts).toEqual(
      expect.arrayContaining([
        [
          'conv_c1',
          'receive_message',
          expect.objectContaining({ id: 'm1', text: 'hello' }),
        ],
        [
          'u2',
          'new_message_notification',
          expect.objectContaining({ conversationId: 'c1' }),
        ],
      ])
    );
    expect(io).toBeDefined();
  });

  it('recovers the existing row after a unique race', async () => {
    const socket = await sender();
    serviceDb.chatConversation.findUnique.mockResolvedValue(conversation);
    serviceDb.block.findFirst.mockResolvedValue(null);
    serviceDb.$transaction.mockRejectedValueOnce(
      Object.assign(new Error('unique'), { code: 'P2002' })
    );
    serviceDb.message.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(createdMessage());

    await socket.handlers.send_message({
      conversationId: 'c1',
      text: 'hi',
      clientMessageId: 'client-1',
    });
    expect(socket.emit).toHaveBeenCalledWith(
      'receive_message',
      expect.objectContaining({ id: 'm1' })
    );
  });

  it('echoes a visible existing client message and suppresses a hidden one before insert', async () => {
    const socket = await sender();
    serviceDb.chatConversation.findUnique.mockResolvedValue(conversation);
    serviceDb.block.findFirst.mockResolvedValue(null);
    serviceDb.message.findUnique.mockResolvedValueOnce(createdMessage());

    await socket.handlers.send_message({
      conversationId: 'c1',
      text: 'hi',
      clientMessageId: 'client-existing',
    });
    expect(socket.emit).toHaveBeenCalledWith(
      'receive_message',
      expect.objectContaining({ id: 'm1' })
    );
    expect(serviceDb.$transaction).not.toHaveBeenCalled();

    const emitted = socket.emit.mock.calls.length;
    serviceDb.message.findUnique.mockResolvedValueOnce(createdMessage({ hiddenAt: new Date() }));
    await socket.handlers.send_message({
      conversationId: 'c1',
      text: 'hi',
      clientMessageId: 'client-hidden',
    });
    expect(socket.emit).toHaveBeenCalledTimes(emitted);
  });

  it('suppresses a hidden row found after a unique race and logs other failures', async () => {
    const socket = await sender();
    serviceDb.chatConversation.findUnique.mockResolvedValue(conversation);
    serviceDb.block.findFirst.mockResolvedValue(null);
    serviceDb.$transaction.mockRejectedValueOnce(
      Object.assign(new Error('unique'), { code: 'P2002' })
    );
    serviceDb.message.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(createdMessage({ hiddenAt: new Date() }));
    await socket.handlers.send_message({
      conversationId: 'c1',
      text: 'hi',
      clientMessageId: 'client-1',
    });
    expect(socket.emit).not.toHaveBeenCalledWith('receive_message', expect.anything());

    serviceDb.$transaction.mockRejectedValueOnce(
      Object.assign(new Error('unique'), { code: 'P2002' })
    );
    serviceDb.message.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    await socket.handlers.send_message({
      conversationId: 'c1',
      text: 'hi',
      clientMessageId: 'client-2',
    });
    expect(console.error).toHaveBeenCalledWith(
      '[Socket.IO send_message error]:',
      expect.any(Error)
    );
  });
});

describe('typing and disconnect', () => {
  it('broadcasts typing only inside a joined conversation', async () => {
    const { connect } = await boot();
    const socket = fakeSocket();
    connect(socket);

    socket.handlers.typing({ conversationId: 'c1', isTyping: true });
    expect(socket.to).not.toHaveBeenCalled();

    socket.join('conv_c1');
    socket.handlers.typing({ conversationId: 'c1', isTyping: true });
    expect(socket.to).toHaveBeenCalledWith('conv_c1');
    expect(socket.to.mock.results[0].value.emit).toHaveBeenCalledWith('user_typing', {
      userId: 'u1',
      conversationId: 'c1',
      isTyping: true,
    });
  });

  it('rate limits typing per member before fan-out', async () => {
    const { connect } = await boot();
    const socket = fakeSocket();
    connect(socket);
    socket.join('conv_c1');

    for (let index = 0; index < 120; index += 1) {
      socket.handlers.typing({ conversationId: 'c1', isTyping: true });
    }
    expect(socket.to).toHaveBeenCalledTimes(120);

    socket.handlers.typing({ conversationId: 'c1', isTyping: false });
    expect(socket.to).toHaveBeenCalledTimes(120);
  });

  it('ignores typing from a guest or without a conversation id', async () => {
    const { connect } = await boot();
    const guest = fakeSocket({});
    connect(guest);
    guest.join('conv_c1');
    guest.handlers.typing({ conversationId: 'c1', isTyping: true });
    expect(guest.to).not.toHaveBeenCalled();

    const member = fakeSocket();
    connect(member);
    member.join('conv_undefined');
    member.handlers.typing({ isTyping: true });
    expect(member.to).not.toHaveBeenCalled();
  });

  it('records authenticated disconnects but not guest disconnects', async () => {
    const { connect } = await boot();
    const member = fakeSocket();
    connect(member);
    member.handlers.disconnect();
    expect(boundary.recordSocketDisconnect).toHaveBeenCalledTimes(1);

    const guest = fakeSocket({});
    connect(guest);
    guest.handlers.disconnect();
    expect(boundary.recordSocketDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe('redis adapter', () => {
  it('enables the adapter when both duplicated clients connect', async () => {
    const pub = { on: vi.fn(), connect: vi.fn().mockResolvedValue(undefined) };
    const sub = { on: vi.fn(), connect: vi.fn().mockResolvedValue(undefined) };
    const client = { duplicate: vi.fn().mockReturnValueOnce(pub).mockReturnValueOnce(sub) };

    const { server } = await boot(client);

    expect(client.duplicate).toHaveBeenCalledTimes(2);
    expect(boundary.createAdapter).toHaveBeenCalledWith(pub, sub);
    expect(server.adapterFn).toBe(boundary.adapterResult);
    expect(pub.on).toHaveBeenCalledWith('error', expect.any(Function));
    expect(sub.on).toHaveBeenCalledWith('error', expect.any(Function));

    const pubError = pub.on.mock.calls.find(([event]) => event === 'error')![1];
    const subError = sub.on.mock.calls.find(([event]) => event === 'error')![1];
    pubError(new Error('pub down'));
    subError(new Error('sub down'));
    expect(console.error).toHaveBeenCalledWith('[socket.io redis pub]', 'pub down');
    expect(console.error).toHaveBeenCalledWith('[socket.io redis sub]', 'sub down');
  });

  it('falls back to single-instance mode when adapter setup fails', async () => {
    const pub = { on: vi.fn(), connect: vi.fn().mockRejectedValue(new Error('down')) };
    const sub = { on: vi.fn(), connect: vi.fn().mockResolvedValue(undefined) };
    const client = { duplicate: vi.fn().mockReturnValueOnce(pub).mockReturnValueOnce(sub) };

    const { server } = await boot(client);

    expect(server.adapterFn).toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(
      '[socket.io] Redis adapter unavailable, running single-instance:',
      expect.any(Error)
    );
  });
});

describe('session sweep', () => {
  it('closes sockets whose session became inactive in one batched lookup and contains errors', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    const { connect } = await boot();

    // Sweep with no authenticated sockets skips the DB entirely.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(boundary.batchCheckActiveSessions).not.toHaveBeenCalled();

    const active = fakeSocket({ userId: 'u1', sessionId: 's1' });
    const revoked = fakeSocket({ userId: 'u2', sessionId: 's2' });
    const guest = fakeSocket({});
    connect(active);
    connect(revoked);
    connect(guest);

    boundary.batchCheckActiveSessions.mockResolvedValueOnce(new Set(['s1']));

    await vi.advanceTimersByTimeAsync(60_000);

    expect(boundary.batchCheckActiveSessions).toHaveBeenCalledTimes(1);
    expect(boundary.batchCheckActiveSessions).toHaveBeenCalledWith([
      { userId: 'u1', sid: 's1' },
      { userId: 'u2', sid: 's2' },
    ]);
    expect(active.disconnect).not.toHaveBeenCalled();
    expect(revoked.disconnect).toHaveBeenCalledWith(true);

    // Transient sweep store errors keep active sockets connected.
    boundary.batchCheckActiveSessions.mockRejectedValueOnce(new Error('session store down'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(active.disconnect).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      '[socket.io] session sweep failed:',
      expect.objectContaining({ message: 'session store down' })
    );

    // A socket that disconnected itself is no longer checked.
    active.handlers.disconnect();
    boundary.batchCheckActiveSessions.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(boundary.batchCheckActiveSessions).not.toHaveBeenCalled();
  });

  it('enforces shared Redis rate limits for DB-hitting socket events with local fallback', async () => {
    const { connect } = await boot();
    const socket = fakeSocket({ userId: 'u-rl', sessionId: 's-rl' });
    connect(socket);
    socket.join('conv_c1');
    serviceDb.chatConversation.findUnique.mockResolvedValue(null);

    const incr = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(31);
    const pExpire = vi.fn().mockResolvedValue(1);
    boundary.getRedisClient.mockReturnValue({ incr, pExpire });

    await socket.handlers.send_message({ conversationId: 'c1', text: 'first' });
    expect(incr).toHaveBeenCalledWith('ws:rl:v1:message:u-rl');
    expect(pExpire).toHaveBeenCalledWith('ws:rl:v1:message:u-rl', 60_000);
    expect(socket.emit).not.toHaveBeenCalledWith('message_error', expect.anything());

    await socket.handlers.send_message({ conversationId: 'c1', text: 'over-limit' });
    expect(socket.emit).toHaveBeenCalledWith('message_error', {
      message: 'You are sending messages too quickly.',
    });

    // Redis error falls back cleanly to local in-process window.
    socket.emit.mockClear();
    boundary.getRedisClient.mockReturnValue({
      incr: vi.fn().mockRejectedValue(new Error('redis down')),
      pExpire,
    });
    await socket.handlers.send_message({ conversationId: 'c1', text: 'fallback' });
    expect(socket.emit).not.toHaveBeenCalledWith('message_error', expect.anything());
  });

  it('prunes expired member send windows and keeps fresh ones', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    const { connect } = await boot();
    const socket = fakeSocket({ userId: 'u1', sessionId: 's1' });
    connect(socket);
    socket.join('conv_c1');
    serviceDb.chatConversation.findUnique.mockResolvedValue(null);

    // Start a send window at t=59s so the t=60s sweep keeps it (age 1s) and
    // the t=180s sweep removes it (age 61s).
    await vi.advanceTimersByTimeAsync(59_000);
    for (let index = 0; index < 30; index += 1) {
      await socket.handlers.send_message({ conversationId: 'c1', text: `m${index}` });
    }
    await vi.advanceTimersByTimeAsync(1_000);
    await socket.handlers.send_message({ conversationId: 'c1', text: 'blocked' });
    expect(socket.emit).toHaveBeenCalledWith('message_error', {
      message: 'You are sending messages too quickly.',
    });
    socket.emit.mockClear();

    // At t=119s the existing window is 60s old, so this send resets it.
    await vi.advanceTimersByTimeAsync(59_000);
    await socket.handlers.send_message({ conversationId: 'c1', text: 'fresh' });
    expect(socket.emit).not.toHaveBeenCalledWith('message_error', expect.anything());

    // Sweeps at t=120s (age 1s, kept) and t=180s (age 61s, pruned).
    await vi.advanceTimersByTimeAsync(61_000);
    await socket.handlers.send_message({ conversationId: 'c1', text: 'allowed' });
    expect(socket.emit).not.toHaveBeenCalledWith('message_error', expect.anything());
  });
});
