import { Server as SocketIOServer, Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { verifyToken } from '../../utils/jwt';
import { prisma } from '../../db/prisma';
import { getRedisClient } from '../../db/redis';
import { batchCheckActiveSessions, hasActiveSession } from '../../middlewares/auth';
import { recordSocketAuthFailure, recordSocketDisconnect } from '../../middlewares/metrics';
import { INSTANCE_ID } from '../../utils/instance';
import { sanitizeString } from '../../middlewares/sanitizeInput';
import { messageNotificationFrame } from './chat.frames';

let ioInstance: SocketIOServer | null = null;

// Per-member ceilings. Keyed by member and event kind, not socket, so
// reconnecting or opening a second socket cannot reset the budget.
const SEND_WINDOW_MS = 60_000;
const SEND_LIMIT = 30;
const JOIN_WINDOW_MS = 60_000;
const JOIN_LIMIT = 60;
const TYPING_WINDOW_MS = 60_000;
const TYPING_LIMIT = 120;
const SESSION_SWEEP_MS = 60_000;
type MemberRateKind = 'message' | 'join' | 'typing';
const MEMBER_RATE_LIMITS: Record<MemberRateKind, { windowMs: number; limit: number }> = {
  message: { windowMs: SEND_WINDOW_MS, limit: SEND_LIMIT },
  join: { windowMs: JOIN_WINDOW_MS, limit: JOIN_LIMIT },
  typing: { windowMs: TYPING_WINDOW_MS, limit: TYPING_LIMIT }
};
const memberRateWindows = new Map<string, { startedAt: number; count: number }>();

/** Counts one event for a member and reports whether it is within budget. */
function allowMemberEvent(userId: string, kind: MemberRateKind, now = Date.now()): boolean {
  const key = `${kind}:${userId}`;
  const { windowMs, limit } = MEMBER_RATE_LIMITS[kind];
  const window = memberRateWindows.get(key);
  if (!window || now - window.startedAt >= windowMs) {
    memberRateWindows.set(key, { startedAt: now, count: 1 });
    return true;
  }
  window.count += 1;
  return window.count <= limit;
}

/**
 * Shared Redis-backed rate limiter for DB-hitting socket events (`join`,
 * `message`) so budgets hold across multiple API replicas; falls back cleanly
 * to the local window map when Redis is absent or unreachable.
 */
async function allowMemberEventDistributed(
  userId: string,
  kind: Exclude<MemberRateKind, 'typing'>
): Promise<boolean> {
  const redis = getRedisClient();
  if (redis) {
    const { windowMs, limit } = MEMBER_RATE_LIMITS[kind];
    const key = `ws:rl:v1:${kind}:${userId}`;
    try {
      const count = await redis.incr(key);
      if (count === 1) {
        await redis.pExpire(key, windowMs);
      }
      return count <= limit;
    } catch {
      // Fall back to local in-process window on Redis error.
    }
  }
  return allowMemberEvent(userId, kind);
}

function pruneMemberRateWindows(now: number): void {
  for (const [key, window] of memberRateWindows) {
    const separator = key.indexOf(':');
    const kind = key.slice(0, separator) as MemberRateKind;
    if (now - window.startedAt >= MEMBER_RATE_LIMITS[kind].windowMs) {
      memberRateWindows.delete(key);
    }
  }
}
// Authenticated sockets tracked so a periodic sweep can close sessions that
// were revoked or expired after the handshake.
const sessionSockets = new Map<Socket, { userId: string; sessionId: string }>();
let sessionSweep: ReturnType<typeof setInterval> | null = null;

type RedisLike = {
  duplicate: () => RedisLike & {
    connect: () => Promise<unknown>;
    on: (event: string, listener: (err: Error) => void) => void;
  };
};

interface SendMessagePayload {
  conversationId: string;
  text: string;
  clientMessageId?: string;
}

/** Optional Socket.IO acknowledgement for `join_conversation`.
 *
 * Native clients may omit it (the handler still works), but a client that
 * wants to send immediately after joining needs to know the room join landed.
 */
type JoinAck = (result: { ok: boolean; error?: string }) => void;

const MESSAGE_SELECT = {
  id: true,
  senderId: true,
  text: true,
  isRead: true,
  hiddenAt: true,
  clientMessageId: true,
  createdAt: true
} as const;

function toPayload(
  conversationId: string,
  message: {
    id: string;
    senderId: string;
    text: string;
    isRead: boolean;
    hiddenAt: Date | null;
    clientMessageId: string | null;
    createdAt: Date;
  }
) {
  return {
    id: message.id,
    conversationId,
    senderId: message.senderId,
    text: message.text,
    isRead: message.isRead,
    clientMessageId: message.clientMessageId,
    timestamp: new Date(message.createdAt).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Stockholm'
    }),
    createdAt: message.createdAt.toISOString()
  };
}

export async function initSocketIO(
  server: any,
  corsOrigin: string[],
  redisClient?: RedisLike | null
): Promise<SocketIOServer> {
  // A new server instance starts from clean in-memory state; the previous
  // sweep interval (if any) must not keep running.
  if (sessionSweep) clearInterval(sessionSweep);
  memberRateWindows.clear();
  sessionSockets.clear();

  const io = new SocketIOServer(server, {
    cors: {
      origin: corsOrigin,
      methods: ['GET', 'POST']
    },
    // Bounded frames and no per-message deflate: cheaper for many small chat
    // frames and avoids the known compression memory overhead.
    maxHttpBufferSize: 1e6,
    perMessageDeflate: false,
    pingInterval: 25_000,
    pingTimeout: 20_000
  });

  // With more than one backend replica, rooms live in different processes;
  // the Redis adapter fans broadcasts out across all of them.
  if (redisClient) {
    try {
      const pubClient = redisClient.duplicate();
      const subClient = redisClient.duplicate();
      pubClient.on('error', (err: Error) => console.error('[socket.io redis pub]', err.message));
      subClient.on('error', (err: Error) => console.error('[socket.io redis sub]', err.message));
      await Promise.all([pubClient.connect(), subClient.connect()]);
      io.adapter(createAdapter(pubClient as any, subClient as any));
      console.log('[socket.io] Redis adapter enabled (horizontal scaling)');
    } catch (err) {
      console.error('[socket.io] Redis adapter unavailable, running single-instance:', err);
    }
  } else {
    // Loud on purpose: with two replicas this is a broken deployment, not a
    // harmless default. The two-replica gate asserts delivery fails here.
    console.warn(
      '[socket.io] No Redis adapter: broadcasts stay on this replica and cross-replica delivery will fail'
    );
  }

  // Socket Authentication Middleware
  io.use((socket: Socket, next) => {
    void (async () => {
      const rawToken =
        socket.handshake.auth?.token || (socket.handshake.headers?.authorization as string) || '';
      const token = typeof rawToken === 'string' ? rawToken.replace(/^Bearer\s+/i, '').trim() : '';

      if (!token) {
        return next();
      }

      try {
        const decoded = verifyToken(token);
        // Same revocation rule as the REST middleware: a logged-out or reset
        // session connects as a guest, never as the revoked member.
        if (!(await hasActiveSession(decoded))) {
          recordSocketAuthFailure();
          return next();
        }
        socket.data.userId = decoded.userId;
        socket.data.sessionId = decoded.sid;
        next();
      } catch (err) {
        recordSocketAuthFailure();
        console.warn('[Socket Auth Warning]: Invalid token supplied');
        next();
      }
    })();
  });

  io.on('connection', (socket: Socket) => {
    const userId = socket.data.userId;
    // Additive diagnostic frame: lets a client (and the two-replica gate) see
    // which process actually owns the connection. Older clients ignore it.
    socket.emit('server_instance', { instance: INSTANCE_ID });
    if (userId) {
      // Personal room for real-time alerts (invites, notifications).
      socket.join(userId);
      // Authenticated members also receive visibility-only moderation signals.
      // Anonymous sockets never join this room and therefore receive no event
      // id, title or payload from a hide/restore broadcast.
      socket.join('members');
      // The middleware sets a session id for every authenticated socket.
      sessionSockets.set(socket, {
        userId,
        sessionId: socket.data.sessionId as string,
      });
    }

    // Join a conversation room only if the socket's user is a participant.
    socket.on('join_conversation', async (conversationId: string, ack?: JoinAck) => {
      const reply = typeof ack === 'function' ? ack : undefined;
      if (
        typeof conversationId !== 'string' ||
        !conversationId.trim() ||
        conversationId.length > 100 ||
        !userId
      ) {
        reply?.({ ok: false, error: 'not_a_member' });
        return;
      }

      // Bound join fan-out before the two database reads below. A member can
      // join many conversations, but not unlimited times per minute.
      if (!(await allowMemberEventDistributed(userId, 'join'))) {
        reply?.({ ok: false, error: 'rate_limited' });
        return;
      }

      try {
        if (!(await hasActiveSession({ userId, sid: socket.data.sessionId }))) {
          recordSocketAuthFailure();
          reply?.({ ok: false, error: 'session_revoked' });
          socket.disconnect(true);
          return;
        }
        const conversation = await prisma.chatConversation.findUnique({
          where: { id: conversationId },
          select: { user1Id: true, user2Id: true }
        });

        if (
          !conversation ||
          (conversation.user1Id !== userId && conversation.user2Id !== userId)
        ) {
          reply?.({ ok: false, error: 'not_a_member' });
          return;
        }

        socket.join(`conv_${conversationId}`);
        reply?.({ ok: true });
      } catch (err) {
        console.error('[Socket.IO join_conversation error]:', err);
        reply?.({ ok: false, error: 'server_error' });
      }
    });

    socket.on('leave_conversation', (conversationId: string) => {
      if (!conversationId) return;
      socket.leave(`conv_${conversationId}`);
    });

    // Event group chat room join: host or approved non-blocked attendee only.
    socket.on('join_event_chat', async (eventId: string, ack?: JoinAck) => {
      const reply = typeof ack === 'function' ? ack : undefined;
      if (
        typeof eventId !== 'string' ||
        !eventId.trim() ||
        eventId.length > 100 ||
        !userId
      ) {
        reply?.({ ok: false, error: 'not_a_member' });
        return;
      }
      if (!(await allowMemberEventDistributed(userId, 'join'))) {
        reply?.({ ok: false, error: 'rate_limited' });
        return;
      }
      try {
        if (!(await hasActiveSession({ userId, sid: socket.data.sessionId }))) {
          recordSocketAuthFailure();
          reply?.({ ok: false, error: 'session_revoked' });
          socket.disconnect(true);
          return;
        }
        const event = await prisma.event.findUnique({
          where: { id: eventId },
          select: { hostId: true, hiddenAt: true },
        });
        if (!event || event.hiddenAt) {
          reply?.({ ok: false, error: 'not_found' });
          return;
        }
        if (event.hostId !== userId) {
          const blocked = await prisma.block.findFirst({
            where: {
              OR: [
                { blockerId: userId, blockedId: event.hostId },
                { blockerId: event.hostId, blockedId: userId },
              ],
            },
            select: { id: true },
          });
          if (blocked) {
            reply?.({ ok: false, error: 'not_a_member' });
            return;
          }
          const attendee = await prisma.eventAttendee.findUnique({
            where: { eventId_userId: { eventId, userId } },
            select: { status: true },
          });
          if (!attendee || attendee.status !== 'APPROVED') {
            reply?.({ ok: false, error: 'not_a_member' });
            return;
          }
        }
        socket.join(`event_chat_${eventId}`);
        reply?.({ ok: true });
      } catch (err) {
        console.error('[Socket.IO join_event_chat error]:', err);
        reply?.({ ok: false, error: 'server_error' });
      }
    });

    socket.on('leave_event_chat', (eventId: string) => {
      if (!eventId) return;
      socket.leave(`event_chat_${eventId}`);
    });

    // Message over WebSocket (kept for native clients). Re-sending the same
    // clientMessageId is idempotent, exactly like the REST endpoint.
    socket.on('send_message', async (data: SendMessagePayload) => {
      try {
        const senderId = socket.data.userId;
        // Same 4000-char ceiling as the REST endpoint; also strip NUL/control/BiDi
        // characters since WebSocket frames bypass Express HTTP middlewares.
        const text =
          typeof data?.text === 'string'
            ? sanitizeString(data.text).trim().slice(0, 4000)
            : '';
        if (!senderId || !data?.conversationId || !text) return;

        // A socket opened before logout/reset must not keep writing.
        if (
          !(await hasActiveSession({ userId: senderId, sid: socket.data.sessionId }))
        ) {
          recordSocketAuthFailure();
          socket.disconnect(true);
          return;
        }

        if (!(await allowMemberEventDistributed(senderId, 'message'))) {
          socket.emit('message_error', {
            message: 'You are sending messages too quickly.'
          });
          return;
        }

        if (!socket.rooms.has(`conv_${data.conversationId}`)) return;

        const conversation = await prisma.chatConversation.findUnique({
          where: { id: data.conversationId },
          select: {
            user1Id: true,
            user2Id: true,
            user1: { select: { deletedAt: true } },
            user2: { select: { deletedAt: true } },
            invite: { select: { status: true } }
          }
        });

        if (!conversation) return;
        if (conversation.user1Id !== senderId && conversation.user2Id !== senderId) return;
        if (conversation.invite.status !== 'ACCEPTED') return;

        const recipientId =
          conversation.user1Id === senderId ? conversation.user2Id : conversation.user1Id;
        const recipient =
          conversation.user1Id === senderId ? conversation.user2 : conversation.user1;
        if (recipient.deletedAt) {
          socket.emit('message_error', {
            code: 'MEMBER_DELETED',
            message: 'This member deleted their account. The conversation history is read-only.'
          });
          return;
        }

        const blocked = await prisma.block.findFirst({
          where: {
            OR: [
              { blockerId: senderId, blockedId: recipientId },
              { blockerId: recipientId, blockedId: senderId }
            ]
          },
          select: { id: true }
        });
        if (blocked) {
          socket.emit('message_error', {
            code: 'BLOCKED',
            message: 'You cannot send messages in this conversation.'
          });
          return;
        }

        const clientMessageId =
          typeof data.clientMessageId === 'string' && data.clientMessageId.trim()
            ? data.clientMessageId.trim().slice(0, 100)
            : undefined;

        if (clientMessageId) {
          const existing = await prisma.message.findUnique({
            where: {
              conversationId_senderId_clientMessageId: {
                conversationId: data.conversationId,
                senderId,
                clientMessageId
              }
            },
            select: MESSAGE_SELECT
          });
          if (existing) {
            if (existing.hiddenAt) return;
            socket.emit('receive_message', toPayload(data.conversationId, existing));
            return;
          }
        }

        let message;
        try {
          message = await prisma.$transaction(async (tx) => {
            const created = await tx.message.create({
              data: {
                conversationId: data.conversationId,
                senderId,
                text,
                isRead: false,
                clientMessageId
              },
              select: MESSAGE_SELECT
            });

            await tx.chatConversation.update({
              where: { id: data.conversationId },
              data: { updatedAt: new Date() }
            });

            return created;
          });
        } catch (err: any) {
          if (err?.code === 'P2002' && clientMessageId) {
            const existing = await prisma.message.findUnique({
              where: {
                conversationId_senderId_clientMessageId: {
                  conversationId: data.conversationId,
                  senderId,
                  clientMessageId
                }
              },
              select: MESSAGE_SELECT
            });
            if (existing) {
            if (existing.hiddenAt) return;
              socket.emit('receive_message', toPayload(data.conversationId, existing));
              return;
            }
          }
          throw err;
        }

        const messagePayload = toPayload(data.conversationId, message);

        // `receive_message` is the authorized delivery of the sender's text.
        // User-authored chat is outside the hidden-title scrub guarantee; see
        // README "Hidden-event visibility guarantee".
        io.to(`conv_${data.conversationId}`).emit('receive_message', messagePayload);
        // Invalidation signal only: no text in the recipient's personal room.
        io.to(recipientId).emit(
          'new_message_notification',
          messageNotificationFrame(data.conversationId, senderId, message.id)
        );
      } catch (err) {
        console.error('[Socket.IO send_message error]:', err);
      }
    });

    // Typing indicators (only inside a conversation the user actually joined)
    socket.on('typing', (data: { conversationId: string; isTyping: boolean }) => {
      const senderId = socket.data.userId;
      if (!senderId || !data?.conversationId) return;
      if (!socket.rooms.has(`conv_${data.conversationId}`)) return;
      if (!allowMemberEvent(senderId, 'typing')) return;

      socket.to(`conv_${data.conversationId}`).emit('user_typing', {
        userId: senderId,
        conversationId: data.conversationId,
        isTyping: data.isTyping
      });
    });

    socket.on('disconnect', () => {
      // Socket.IO cleans up its rooms automatically.
      sessionSockets.delete(socket);
      if (socket.data.userId) recordSocketDisconnect();
    });
  });

  // Close sockets whose session expired or was revoked without an immediate
  // disconnect (for example refresh-token reuse, password reset or a session
  // deleted during account erasure). Room broadcasts never re-check the
  // session, so this sweep bounds how long a dead session can keep receiving
  // private events.
  sessionSweep = setInterval(() => {
    void (async () => {
      const now = Date.now();
      pruneMemberRateWindows(now);
      const liveEntries = [...sessionSockets];
      if (liveEntries.length === 0) return;
      let activeSids: Set<string>;
      try {
        activeSids = await batchCheckActiveSessions(
          liveEntries.map(([, session]) => ({
            userId: session.userId,
            sid: session.sessionId,
          }))
        );
      } catch (error) {
        console.error('[socket.io] session sweep failed:', error);
        return;
      }
      for (const [socket, session] of liveEntries) {
        if (!activeSids.has(session.sessionId)) {
          sessionSockets.delete(socket);
          socket.disconnect(true);
        }
      }
    })();
  }, SESSION_SWEEP_MS);
  sessionSweep.unref();

  ioInstance = io;
  return io;
}

export function getSocketIO(): SocketIOServer | null {
  return ioInstance;
}

/**
 * Ends the live sockets owned by one session, or by every session except the
 * caller's. HTTP revocation already rejects the next request; this closes the
 * already-open stream so a revoked device cannot keep receiving room events.
 */
export async function disconnectSessionSockets(
  io: SocketIOServer,
  userId: string,
  options: { onlySessionId?: string; keepSessionId?: string }
): Promise<void> {
  try {
    const sockets = await io.in(userId).fetchSockets();
    for (const socket of sockets) {
      const sessionId = socket.data.sessionId as string | undefined;
      if (options.onlySessionId && sessionId !== options.onlySessionId) continue;
      if (options.keepSessionId && sessionId === options.keepSessionId) continue;
      socket.disconnect(true);
    }
  } catch (error) {
    console.error('[socket.io] session disconnect failed:', error);
  }
}
