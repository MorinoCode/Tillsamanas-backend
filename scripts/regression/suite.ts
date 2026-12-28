import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Server as SocketIOServer } from 'socket.io';
import type { PrismaClient } from '@prisma/client';
import { deleteTestUsers } from '../cleanup-test-users';

// The suite exercises the same client code the browser ships.
import {
  MessageDeduper,
  activeThreadToReopen,
  applyIncomingConversation,
  applyOptimisticSend,
  restoreConversation,
  rsvpOptimisticUpdate,
  snapshotConversation,
} from '../../../frontend/lib/chatState';
import { api, formatMessageTime } from '../../../frontend/lib/api';
import {
  ChatSession,
  wireChatSession,
  type ChatPageInfo,
  type ChatSessionApi,
} from '../../../frontend/lib/chatSession';
import type { ChatConversation, ChatMessage, InviteItem } from '../../../frontend/lib/types';
import { socketService } from '../../../frontend/lib/socket';

export interface SuiteOptions {
  /** http://127.0.0.1:<port>/api/v1 */
  baseUrl: string;
  io: SocketIOServer;
  prisma: PrismaClient;
}

type Json = any;

interface ApiResult {
  status: number;
  json: Json;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function callApi(
  baseUrl: string,
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {}
): Promise<ApiResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  const text = await response.text();
  let json: Json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }
  return { status: response.status, json };
}

async function waitFor<T>(
  label: string,
  probe: () => T | Promise<T>,
  timeoutMs = 12_000,
  intervalMs = 50
): Promise<T> {
  const startedAt = Date.now();
  let lastError: unknown = null;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const value = await probe();
      if (value) return value as T;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }

  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}${
      lastError ? ` (last error: ${(lastError as Error).message})` : ''
    }`
  );
}

/**
 * Two-user chat regression suite.
 *
 * It talks to the real Express + Socket.IO app (started by run.ts) and a real
 * Postgres, and imports the website's client helpers so the state transitions
 * are the ones users actually get.
 */
export async function runSuite({ baseUrl, io, prisma }: SuiteOptions): Promise<string[]> {
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const password = 'regression-pass-123';
  const createdEmails: string[] = [];
  const passed: string[] = [];

  const check = (name: string) => {
    passed.push(name);
    console.log(`  ✓ ${name}`);
  };

  const register = async (label: string) => {
    const email = `regression+${runId}.${label}@example.com`;
    const res = await callApi(baseUrl, 'POST', '/auth/register', {
      body: {
        email,
        password,
        name: `Regression ${label}`,
        age: 29,
        city: 'Stockholm',
        interests: ['Coffee / Fika'],
        acceptGuidelines: true,
      },
    });

    assert.equal(
      res.status,
      201,
      `register ${label} failed: ${res.status} ${JSON.stringify(res.json)}`
    );
    createdEmails.push(email);

    return {
      id: res.json.data.user.id as string,
      token: res.json.data.token as string,
      name: res.json.data.user.name as string,
      email,
    };
  };

  const sendMessage = (
    token: string,
    conversationId: string,
    text: string,
    clientMessageId: string
  ) =>
    callApi(baseUrl, 'POST', `/chat/conversations/${conversationId}/messages`, {
      token,
      body: { text, clientMessageId },
    });

  const listConversations = async (token: string) => {
    const res = await callApi(baseUrl, 'GET', '/chat/conversations', { token });
    assert.equal(res.status, 200, `conversations failed: ${JSON.stringify(res.json)}`);
    return res.json.data as Json[];
  };

  try {
    // ---------------------------------------------------------------- setup
    const alice = await register('alice');
    const bob = await register('bob');

    const notifications: Json[] = [];
    const received: Json[] = [];
    const unsubscribeNotifications = socketService.onNewNotification((notification) =>
      notifications.push(notification)
    );
    const unsubscribeFirst = socketService.onReceiveMessage((message) => received.push(message));

    // Handler registered BEFORE connect: this is the ordering the browser uses
    // and the bug that made realtime chat silently dead.
    socketService.connect(alice.token);

    await waitFor('alice socket to join her personal room', async () =>
      (await io.in(alice.id).fetchSockets()).some((socket) => socket.data.userId === alice.id)
    );
    check('handler registered before connect is attached to the live socket');

    // ------------------------------------------------- invite + live accept
    const inviteRes = await callApi(baseUrl, 'POST', '/invites', {
      token: alice.token,
      body: {
        recipientId: bob.id,
        type: 'PLAN',
        planType: 'Coffee',
        planWhen: 'This weekend',
        planLocation: 'Södermalm',
      },
    });
    assert.equal(inviteRes.status, 201, `invite failed: ${JSON.stringify(inviteRes.json)}`);
    const inviteId = inviteRes.json.data.id as string;

    assert.equal(
      (await listConversations(alice.token)).length,
      0,
      'a fresh account must not start with conversations'
    );

    const acceptRes = await callApi(baseUrl, 'PATCH', `/invites/${inviteId}/accept`, {
      token: bob.token,
    });
    assert.equal(acceptRes.status, 200, `accept failed: ${JSON.stringify(acceptRes.json)}`);
    const conversationId = acceptRes.json.data.conversationId as string;
    assert.ok(conversationId, 'accept must return the server conversation id');

    const acceptedNotification = await waitFor('invite_accepted notification on the inviter', () =>
      notifications.find(
        (notification) =>
          notification.kind === 'invite_accepted' &&
          notification.conversationId === conversationId
      )
    );
    assert.equal(acceptedNotification.inviteId, inviteId);
    check('inviter receives invite_accepted over the socket');

    const aliceConversationsAfterAccept = await listConversations(alice.token);
    assert.equal(aliceConversationsAfterAccept.length, 1);
    assert.equal(aliceConversationsAfterAccept[0].id, conversationId);
    check("inviter's conversation list returns the new thread");

    socketService.joinConversation(conversationId);
    await waitFor('alice socket to join the conversation room', async () =>
      (await io.in(`conv_${conversationId}`).fetchSockets()).some(
        (socket) => socket.data.userId === alice.id
      )
    );

    // --------------------------------------------- greeting + unread counts
    const bobBefore = await listConversations(bob.token);
    assert.equal(bobBefore.length, 1);
    assert.equal(bobBefore[0].unreadCount, 1, 'the greeting is one unread message');

    const bobHistory = await callApi(
      baseUrl,
      'GET',
      `/chat/conversations/${conversationId}/messages`,
      { token: bob.token }
    );
    assert.equal(bobHistory.status, 200);
    const greetings = (bobHistory.json.data.messages as Json[]).filter(
      (message) => message.clientMessageId === `greeting:${inviteId}`
    );
    assert.equal(greetings.length, 1, 'accepting twice must not duplicate the greeting');
    check('accepting creates exactly one unlocked conversation with one greeting');

    // ------------------------------------------------- realtime + idempotency
    const firstSend = await sendMessage(bob.token, conversationId, 'Hej Alice!', 'cm-regression-1');
    assert.equal(firstSend.status, 201, `send failed: ${JSON.stringify(firstSend.json)}`);
    const firstMessageId = firstSend.json.data.id as string;

    const delivered = await waitFor('socket delivery to alice', () =>
      received.find((message) => message.id === firstMessageId)
    );
    assert.equal(delivered.text, 'Hej Alice!');
    assert.equal(
      received.filter((message) => message.id === firstMessageId).length,
      1,
      'a single send must be delivered exactly once'
    );
    check('message sent over REST reaches the joined socket exactly once');

    // Same clientMessageId again: the retry returns the same row and must not
    // be broadcast (or counted) a second time.
    const retry = await sendMessage(bob.token, conversationId, 'Hej Alice!', 'cm-regression-1');
    assert.equal(retry.status, 200);
    assert.equal(retry.json.data.id, firstMessageId);

    await sleep(400);
    assert.equal(
      received.filter((message) => message.id === firstMessageId).length,
      1,
      'an idempotent retry must not be delivered twice'
    );

    const aliceUnread = (await listConversations(alice.token))[0];
    assert.equal(aliceUnread.unreadCount, 1, 'one message is one unread, not two');
    check('idempotent retry does not duplicate the row, broadcast or unread count');

    // Reading history clears the badge and marks messages read server-side.
    const aliceHistory = await callApi(
      baseUrl,
      'GET',
      `/chat/conversations/${conversationId}/messages`,
      { token: alice.token }
    );
    assert.equal(aliceHistory.status, 200);
    assert.ok(
      (aliceHistory.json.data.messages as Json[]).some(
        (message) => message.id === firstMessageId
      ),
      'the opened thread must contain the message'
    );
    assert.equal(
      (await listConversations(alice.token))[0].unreadCount,
      0,
      'reading a thread clears its unread badge'
    );
    check('unread is counted once per message and cleared by reading history');

    const aliceConversation = (await listConversations(alice.token))[0];
    assert.match(
      String(aliceConversation.lastMessageTime),
      /^\d{4}-\d{2}-\d{2}T/,
      'the API must return the creation time as ISO'
    );
    const formatted = formatMessageTime(aliceConversation.lastMessageTime);
    assert.ok(
      formatted !== 'Now' && !formatted.includes('T'),
      `sidebar time must be formatted, got "${formatted}"`
    );
    check('sidebar timestamps are parsed and rendered as local time');

    // ------------------------------------------------------ unsubscribe
    unsubscribeFirst();
    const afterUnsubscribe = await sendMessage(
      bob.token,
      conversationId,
      'after unsubscribe',
      'cm-regression-2'
    );
    assert.equal(afterUnsubscribe.status, 201);
    await sleep(600);
    assert.equal(
      received.filter((message) => message.id === afterUnsubscribe.json.data.id).length,
      0,
      'an unsubscribed handler must stop receiving'
    );
    check('unsubscribe stops delivery');

    // -------------------------------------------------- reconnect + re-join
    const afterReconnect: Json[] = [];
    const unsubscribeSecond = socketService.onReceiveMessage((message) =>
      afterReconnect.push(message)
    );

    const roomSockets = await io.in(`conv_${conversationId}`).fetchSockets();
    const aliceRemoteSocket = roomSockets.find((socket) => socket.data.userId === alice.id);
    assert.ok(aliceRemoteSocket, 'alice must be in the room before the transport drop');
    const socketIdsBefore = new Set(roomSockets.map((socket) => socket.id));
    const oldSocketId = aliceRemoteSocket.id;

    // `fetchSockets()` returns remote descriptors; the in-process server socket
    // is what can actually drop the transport.
    const aliceLocalSocket = io.sockets.sockets.get(oldSocketId);
    assert.ok(aliceLocalSocket, 'the in-process server must own the alice socket');

    // Transport-level drop: this is what a flaky network looks like. Socket.IO
    // must reconnect, and the client must re-join the room on the new socket.
    aliceLocalSocket.conn.close();

    const reconnected = await waitFor(
      'reconnect and room re-join',
      async () => {
        const sockets = await io.in(`conv_${conversationId}`).fetchSockets();
        return sockets.find(
          (socket) => socket.data.userId === alice.id && !socketIdsBefore.has(socket.id)
        );
      },
      25_000,
      200
    );
    assert.ok(reconnected, 'the client must reconnect after a transport drop');
    assert.notEqual(reconnected.id, oldSocketId);

    const afterDrop = await sendMessage(
      bob.token,
      conversationId,
      'after reconnect',
      'cm-regression-3'
    );
    assert.equal(afterDrop.status, 201);
    await waitFor('delivery after re-join', () =>
      afterReconnect.find((message) => message.id === afterDrop.json.data.id)
    );
    assert.equal(
      afterReconnect.filter((message) => message.id === afterDrop.json.data.id).length,
      1
    );
    check('room re-join after a transport drop delivers again exactly once');

    unsubscribeSecond();
    unsubscribeNotifications();

    // ------------------------------------------ client state transitions
    const join = rsvpOptimisticUpdate({ isGoing: false, attendeeCount: 10 });
    assert.deepEqual(join.next, { isGoing: true, attendeeCount: 11 });
    assert.deepEqual(join.rollback, { isGoing: false, attendeeCount: 10 });

    const leave = rsvpOptimisticUpdate({ isGoing: true, attendeeCount: 10 });
    assert.deepEqual(leave.next, { isGoing: false, attendeeCount: 9 });
    assert.deepEqual(leave.rollback, { isGoing: true, attendeeCount: 10 });
    check('optimistic RSVP rollback restores the exact prior snapshot');

    const originalConversation = {
      id: conversationId,
      participant: { id: bob.id } as Json,
      contextType: 'PLAN',
      contextTitle: 'Coffee',
      isDemo: false,
      lastMessage: 'before',
      lastMessageTime: '09:00',
      unreadCount: 0,
    };
    const conversationSnapshot = snapshotConversation(originalConversation);
    const optimistic = applyOptimisticSend([originalConversation], conversationId, 'never sent');
    assert.equal(optimistic[0].lastMessage, 'never sent');
    assert.equal(optimistic[0].lastMessageTime, 'Now');
    assert.deepEqual(
      restoreConversation(optimistic, conversationSnapshot, 'never sent')[0],
      originalConversation,
      'a failed send must restore the exact prior preview'
    );

    const newerActivity = [
      { ...optimistic[0], lastMessage: 'from the other side', lastMessageTime: '10:01' },
    ];
    assert.equal(
      restoreConversation(newerActivity, conversationSnapshot, 'never sent')[0].lastMessage,
      'from the other side',
      'a late rollback must not clobber newer activity'
    );
    check('optimistic message-send rollback restores the exact prior snapshot');

    // Duplicate delivery: the same payload twice must bump unread only once.
    const deduper = new MessageDeduper();
    const incoming = {
      id: firstMessageId,
      conversationId,
      text: 'Hej Alice!',
      senderId: bob.id,
    };
    let conversations = [
      {
        id: conversationId,
        participant: { id: bob.id } as Json,
        contextType: 'PLAN',
        contextTitle: 'Coffee',
        lastMessage: 'old',
        lastMessageTime: 'old',
        isDemo: false,
        unreadCount: 2,
      },
    ];
    const receive = (message: Json) => {
      if (!deduper.accept(message)) return;
      conversations = applyIncomingConversation(conversations, message, {
        isOwnMessage: false,
        isOpenHere: false,
        time: '10:00',
      });
    };
    receive(incoming);
    receive(incoming);
    assert.equal(conversations[0].unreadCount, 3, 'duplicate delivery must count once');
    assert.equal(conversations[0].lastMessage, 'Hej Alice!');

    const openThread = applyIncomingConversation(
      [{ ...conversations[0], unreadCount: 2 }],
      incoming,
      { isOwnMessage: false, isOpenHere: true, time: '10:00' }
    );
    assert.equal(openThread[0].unreadCount, 0, 'an open thread never accumulates unread');

    const ownEcho = applyIncomingConversation(
      [{ ...conversations[0], unreadCount: 2 }],
      incoming,
      { isOwnMessage: true, isOpenHere: false, time: '10:00' }
    );
    assert.equal(ownEcho[0].unreadCount, 0, "the sender's own echo is not unread");

    const clientKeyDeduper = new MessageDeduper();
    assert.equal(
      clientKeyDeduper.accept({ id: null, clientMessageId: 'same', senderId: 'user-1' }),
      true
    );
    assert.equal(
      clientKeyDeduper.accept({ id: null, clientMessageId: 'same', senderId: 'user-1' }),
      false
    );
    assert.equal(
      clientKeyDeduper.accept({ id: null, clientMessageId: 'same', senderId: 'user-2' }),
      true,
      'different senders may reuse the same client id'
    );
    check('duplicate realtime delivery is deduped and unread stays idempotent');

    // ---------------------------------- accept/decline race + thread history
    // Deterministic coverage of both outcomes: the concurrent loop below may
    // legitimately end with only decline wins, which would leave the
    // accept-wins branch unexercised.
    const acceptFirstUser = await register('deterministic-accept');
    const acceptFirstInvite = await callApi(baseUrl, 'POST', '/invites', {
      token: alice.token,
      body: {
        recipientId: acceptFirstUser.id,
        type: 'PLAN',
        planType: 'Coffee',
        planWhen: 'This weekend',
        planLocation: 'Accept first',
      },
    });
    assert.equal(acceptFirstInvite.status, 201);
    const acceptFirstId = acceptFirstInvite.json.data.id as string;

    const acceptFirstRes = await callApi(baseUrl, 'PATCH', `/invites/${acceptFirstId}/accept`, {
      token: acceptFirstUser.token,
    });
    assert.equal(acceptFirstRes.status, 200);
    const acceptFirstConversation = await prisma.chatConversation.findUnique({
      where: { inviteId: acceptFirstId },
      include: { invite: { select: { status: true } } },
    });
    assert.ok(acceptFirstConversation, 'accept first must create the conversation');
    assert.equal(acceptFirstConversation.invite.status, 'ACCEPTED');

    const lateDecline = await callApi(
      baseUrl,
      'PATCH',
      `/invites/${acceptFirstId}/decline`,
      { token: acceptFirstUser.token }
    );
    assert.equal(lateDecline.status, 409, 'an accepted invite cannot be declined');
    check('accept first keeps the thread bound to an ACCEPTED invite; decline is rejected');

    // A marker per thread, so the isolation check below has real content.
    const acceptFirstMarker = 'MARKER-ACCEPT-FIRST-THREAD';
    const acceptFirstMarkerRes = await sendMessage(
      alice.token,
      acceptFirstConversation.id,
      acceptFirstMarker,
      'cm-accept-first-thread'
    );
    assert.equal(acceptFirstMarkerRes.status, 201);

    // A third deterministic thread: with at least three threads, a regression
    // that returned global history would be caught instead of passing vacuously.
    const thirdUser = await register('deterministic-third');
    const thirdInviteRes = await callApi(baseUrl, 'POST', '/invites', {
      token: alice.token,
      body: {
        recipientId: thirdUser.id,
        type: 'PLAN',
        planType: 'Coffee',
        planWhen: 'Next weekend',
        planLocation: 'Third thread',
      },
    });
    assert.equal(thirdInviteRes.status, 201);
    const thirdInviteId = thirdInviteRes.json.data.id as string;
    const thirdAcceptRes = await callApi(baseUrl, 'PATCH', `/invites/${thirdInviteId}/accept`, {
      token: thirdUser.token,
    });
    assert.equal(thirdAcceptRes.status, 200);
    const thirdConversationId = thirdAcceptRes.json.data.conversationId as string;
    const thirdMarker = 'MARKER-THIRD-THREAD';
    const thirdMarkerRes = await sendMessage(
      alice.token,
      thirdConversationId,
      thirdMarker,
      'cm-third-thread'
    );
    assert.equal(thirdMarkerRes.status, 201);

    const declineFirstUser = await register('deterministic-decline');
    const declineFirstInvite = await callApi(baseUrl, 'POST', '/invites', {
      token: alice.token,
      body: {
        recipientId: declineFirstUser.id,
        type: 'PLAN',
        planType: 'Coffee',
        planWhen: 'Next week',
        planLocation: 'Decline first',
      },
    });
    assert.equal(declineFirstInvite.status, 201);
    const declineFirstId = declineFirstInvite.json.data.id as string;

    const declineFirstRes = await callApi(
      baseUrl,
      'PATCH',
      `/invites/${declineFirstId}/decline`,
      { token: declineFirstUser.token }
    );
    assert.equal(declineFirstRes.status, 200);

    const lateAccept = await callApi(baseUrl, 'PATCH', `/invites/${declineFirstId}/accept`, {
      token: declineFirstUser.token,
    });
    assert.equal(lateAccept.status, 409, 'a declined invite cannot be accepted');
    assert.equal(
      await prisma.chatConversation.count({ where: { inviteId: declineFirstId } }),
      0,
      'a declined invite must never get a conversation'
    );
    check('decline first rejects a late accept and creates no conversation');

    let acceptedWins = 0;
    let declinedWins = 0;
    const raceInviteIds: string[] = [];
    const threadMessages: Array<{ conversationId: string; text: string }> = [
      { conversationId, text: 'after reconnect' },
      { conversationId: acceptFirstConversation.id, text: acceptFirstMarker },
      { conversationId: thirdConversationId, text: thirdMarker },
    ];

    const runRace = async (label: string, declineDelayMs: number) => {
      const recipient = await register(label);

      const invite = await callApi(baseUrl, 'POST', '/invites', {
        token: alice.token,
        body: {
          recipientId: recipient.id,
          type: 'PLAN',
          planType: 'Coffee',
          planWhen: 'Next week',
          planLocation: label,
        },
      });
      assert.equal(invite.status, 201);
      const raceInviteId = invite.json.data.id as string;
      raceInviteIds.push(raceInviteId);

      const acceptPromise = callApi(baseUrl, 'PATCH', `/invites/${raceInviteId}/accept`, {
        token: recipient.token,
      });
      // A head start lets accept get past its first read, so a decline landing
      // in that window is what the old "create the conversation first" order
      // turned into a permanently locked thread.
      if (declineDelayMs > 0) await sleep(declineDelayMs);
      const declinePromise = callApi(baseUrl, 'PATCH', `/invites/${raceInviteId}/decline`, {
        token: recipient.token,
      });

      const [accept, decline] = await Promise.all([acceptPromise, declinePromise]);

      assert.ok(
        [200, 409].includes(accept.status),
        `unexpected accept status ${accept.status}: ${JSON.stringify(accept.json)}`
      );
      assert.ok(
        [200, 409].includes(decline.status),
        `unexpected decline status ${decline.status}: ${JSON.stringify(decline.json)}`
      );
      assert.equal(
        [accept, decline].filter((result) => result.status === 200).length,
        1,
        `exactly one side must win (accept ${accept.status}, decline ${decline.status})`
      );

      const conversation = await prisma.chatConversation.findFirst({
        where: { inviteId: raceInviteId },
        include: { invite: { select: { status: true } } },
      });

      if (conversation) {
        assert.equal(
          conversation.invite.status,
          'ACCEPTED',
          'a conversation may never be bound to a declined invite'
        );
        assert.equal(accept.status, 200);
        acceptedWins += 1;

        const text = `thread-marker-${label}`;
        const sent = await sendMessage(alice.token, conversation.id, text, `cm-thread-${label}`);
        assert.equal(sent.status, 201);
        threadMessages.push({ conversationId: conversation.id, text });
      } else {
        assert.equal(decline.status, 200);
        declinedWins += 1;
      }
    };

    // Simultaneous requests.
    for (let index = 0; index < 6; index += 1) {
      await runRace(`race${index}`, 0);
    }
    // Accept starts first; the decline lands a few milliseconds later.
    for (let index = 0; index < 4; index += 1) {
      await runRace(`staggered${index}`, 1 + index);
    }

    // Scoped to this run's invites: in external-database mode the table may
    // already contain rows from other work.
    const boundToDeclined = await prisma.chatConversation.count({
      where: {
        inviteId: { in: raceInviteIds },
        invite: { status: 'DECLINED' },
      },
    });
    assert.equal(boundToDeclined, 0, 'no conversation may point at a declined invite');
    check(
      `accept/decline race never binds a conversation to a declined invite (${acceptedWins} accept wins, ${declinedWins} decline wins over ${raceInviteIds.length} races)`
    );

    // Each thread must return only its own history.
    assert.ok(
      threadMessages.length >= 3,
      `history isolation needs at least 3 threads, got ${threadMessages.length}`
    );
    let isolatedThreads = 0;
    for (const thread of threadMessages) {
      const history = await callApi(
        baseUrl,
        'GET',
        `/chat/conversations/${thread.conversationId}/messages`,
        { token: alice.token }
      );
      assert.equal(history.status, 200);
      const texts = (history.json.data.messages as Json[]).map((message) => message.text);
      assert.ok(texts.includes(thread.text), 'the thread must contain its own message');
      const foreign = threadMessages
        .filter((other) => other.conversationId !== thread.conversationId)
        .map((other) => other.text)
        .filter((text) => texts.includes(text));
      assert.deepEqual(foreign, [], 'a thread must not leak another thread’s messages');
      isolatedThreads += 1;
    }
    check(`each of ${isolatedThreads} threads returns only its own history`);

    // ------------------------------------- extracted chat session controller
    // AppContext delegates its chat wiring to `ChatSession`. These checks run
    // that exact class with the real API client and the real socket service,
    // so the checked-in suite covers the join / notification / open / read /
    // send paths instead of relying on a one-off browser session.
    api.setToken(alice.token);
    api.isOnline = true;

    const createSessionHarness = (
      userId: string,
      options: {
        sendMessage?: ChatSessionApi['sendMessage'];
        getMessages?: (conversationId: string) => Promise<ChatMessage[] | null>;
        beforeGetMessages?: (conversationId: string) => void;
        newClientMessageId?: () => string;
        isChatRoute?: boolean;
      } = {}
    ) => {
      let conversations: ChatConversation[] = [];
      let invites: { received: InviteItem[]; sent: InviteItem[] } = { received: [], sent: [] };
      let messages: Record<string, ChatMessage[]> = {};
      let pages: Record<string, ChatPageInfo> = {};
      let activeConvId: string | null = null;
      const joined: string[] = [];
      const toasts: Array<{ message: string; type?: string }> = [];
      const scheduled: Array<{ callback: () => void; delayMs: number; cancelled: boolean }> = [];
      const counters = { conversations: 0, invites: 0, messages: {} as Record<string, number> };

      const apiAdapter: ChatSessionApi = {
        getConversations: async () => {
          counters.conversations += 1;
          return api.getConversations();
        },
        getInvites: async () => {
          counters.invites += 1;
          return api.getInvites();
        },
        getMessagePage: async (conversationId) => {
          counters.messages[conversationId] = (counters.messages[conversationId] || 0) + 1;
          options.beforeGetMessages?.(conversationId);
          const history = options.getMessages
            ? await options.getMessages(conversationId)
            : await api.getMessages(conversationId);
          // This suite checks the open/read/send paths against the real API;
          // older-page cursors are covered by the web unit suite.
          return history
            ? { messages: history, hasMore: false, nextCursor: null }
            : null;
        },
        sendMessage:
          options.sendMessage ??
          ((conversationId, text, clientMessageId) =>
            api.sendMessage(conversationId, text, clientMessageId)),
      };

      const session = new ChatSession({
        api: apiAdapter,
        transport: {
          joinConversation: (conversationId) => {
            joined.push(conversationId);
            socketService.joinConversation(conversationId);
          },
        },
        state: {
          getConversations: () => conversations,
          setConversations: (updater) => {
            conversations = updater(conversations);
          },
          setInvites: (updater) => {
            invites = updater(invites);
          },
          setActiveConvId: (conversationId) => {
            activeConvId = conversationId;
          },
          setMessagesMap: (updater) => {
            messages = updater(messages);
          },
          setMessagePages: (updater) => {
            pages = updater(pages);
          },
        },
        getCurrentUserId: () => userId,
        isChatRoute: () => options.isChatRoute ?? true,
        notify: (message, type) => toasts.push({ message, type }),
        sendFailedMessage: () => 'Message not sent',
        loadOlderFailedMessage: () => 'Could not load older messages',
        newClientMessageId: options.newClientMessageId,
        scheduler: {
          setTimeout: (callback, delayMs) => {
            const task = { callback, delayMs, cancelled: false };
            scheduled.push(task);
            return task;
          },
          clearTimeout: (handle) => {
            (handle as { cancelled: boolean }).cancelled = true;
          },
        },
      });

      return {
        session,
        counters,
        joined,
        toasts,
        scheduled,
        get conversations() {
          return conversations;
        },
        get messages() {
          return messages;
        },
        get activeConvId() {
          return activeConvId;
        },
        get invites() {
          return invites;
        },
      };
    };

    const wiring = createSessionHarness(alice.id);
    const aliceRows = await listConversations(alice.token);
    assert.ok(aliceRows.length >= 3, 'the wiring checks need the deterministic threads');
    await wiring.session.refreshConversations();
    assert.equal(wiring.conversations.length, aliceRows.length);
    for (const conversation of aliceRows) {
      assert.ok(
        wiring.joined.includes(conversation.id),
        `loading conversations must join room ${conversation.id}`
      );
    }
    // The join must reach the server, not just a local list: the third thread
    // was never joined by any earlier socket call.
    await waitFor('socket in the third thread room joined by the controller', async () => {
      const sockets = await io.in(`conv_${thirdConversationId}`).fetchSockets();
      return sockets.some((socket) => socket.data.userId === alice.id);
    });
    check('loading conversations joins every thread room (controller -> socket -> server)');

    // ---------------------------------- invite_accepted refetches both lists
    const notifyUser = await register('wiring-notify');
    const notifyInvite = await callApi(baseUrl, 'POST', '/invites', {
      token: alice.token,
      body: {
        recipientId: notifyUser.id,
        type: 'PLAN',
        planType: 'Coffee',
        planWhen: 'Next month',
        planLocation: 'Wiring notify',
      },
    });
    assert.equal(notifyInvite.status, 201, `notify invite failed: ${JSON.stringify(notifyInvite.json)}`);
    const notifyAccept = await callApi(
      baseUrl,
      'PATCH',
      `/invites/${notifyInvite.json.data.id}/accept`,
      { token: notifyUser.token }
    );
    assert.equal(notifyAccept.status, 200);
    const notifyConversationId = notifyAccept.json.data.conversationId as string;

    assert.equal(
      wiring.conversations.some((conversation) => conversation.id === notifyConversationId),
      false,
      'the controller must not know about the accepted thread before the notification'
    );
    const invitesBefore = wiring.counters.invites;
    const conversationsBefore = wiring.counters.conversations;
    wiring.session.handleNotification({ kind: 'invite_accepted' });
    await waitFor('invite_accepted to refresh the controller conversations', () =>
      wiring.conversations.some((conversation) => conversation.id === notifyConversationId)
    );
    assert.ok(wiring.counters.invites > invitesBefore, 'invite_accepted must refetch invites');
    assert.ok(
      wiring.counters.conversations > conversationsBefore,
      'invite_accepted must refetch conversations'
    );
    assert.ok(wiring.joined.includes(notifyConversationId), 'the refreshed thread must be joined');
    check('invite_accepted refetches invites and conversations and joins the new room');

    // -------------------------------- opening a thread: history + read marker
    const wiringPageText = 'WIRING-PAGE-MESSAGE';
    const wiringPageSend = await sendMessage(
      bob.token,
      conversationId,
      wiringPageText,
      'cm-wiring-page'
    );
    assert.equal(wiringPageSend.status, 201);
    await wiring.session.refreshConversations();
    const mainRow = wiring.conversations.find((conversation) => conversation.id === conversationId);
    assert.ok(mainRow && mainRow.unreadCount >= 1, 'the new message must be unread before opening');

    const historyFetchesBefore = wiring.counters.messages[conversationId] || 0;
    await wiring.session.selectConversation(conversationId);
    assert.equal(wiring.activeConvId, conversationId);
    assert.equal(
      wiring.conversations.find((conversation) => conversation.id === conversationId)?.unreadCount,
      0,
      'opening a thread must clear its unread badge'
    );
    assert.equal(
      wiring.counters.messages[conversationId] || 0,
      historyFetchesBefore + 1,
      'opening must fetch exactly that thread history once'
    );
    const openedTexts = (wiring.messages[conversationId] || []).map((message) => message.text);
    assert.ok(openedTexts.includes(wiringPageText));
    assert.equal(wiring.messages[thirdConversationId], undefined, 'no other thread may be loaded');
    const historyRes = await callApi(
      baseUrl,
      'GET',
      `/chat/conversations/${conversationId}/messages`,
      { token: alice.token }
    );
    assert.equal(historyRes.status, 200);
    const serverTexts = (historyRes.json.data.messages as Json[]).map((message) => message.text);
    // Compare arrays (not sets) so a duplicated message cannot pass.
    assert.deepEqual(openedTexts, serverTexts);
    await wiring.session.selectConversation(conversationId);
    assert.equal(
      wiring.counters.messages[conversationId] || 0,
      historyFetchesBefore + 1,
      're-opening a loaded thread must not refetch it'
    );
    check('opening a thread fetches exactly its history once and clears its unread');

    // Reading persisted on the server, so a reload starts with no unread badge.
    const remount = createSessionHarness(alice.id);
    await remount.session.refreshConversations();
    assert.equal(
      remount.conversations.find((conversation) => conversation.id === conversationId)?.unreadCount,
      0
    );
    const serverRows = await listConversations(alice.token);
    assert.equal(
      serverRows.find((row) => row.id === conversationId)?.unreadCount,
      0,
      'the read marker must be persisted, not only local'
    );
    check('after reading, a remount and refetch show unread 0');

    // ----------------------------- live message in the open thread marks read
    const readSyncsBefore = wiring.counters.messages[conversationId] || 0;
    wiring.session.handleIncomingMessage({
      id: `wiring-live-${Date.now()}`,
      conversationId,
      senderId: bob.id,
      text: 'live while open',
      clientMessageId: 'cm-wiring-live',
      createdAt: new Date().toISOString(),
    });
    const readTask = wiring.scheduled.find((task) => task.delayMs === 1500 && !task.cancelled);
    assert.ok(readTask, 'an open thread must schedule the debounced read sync');
    readTask.callback();
    await waitFor('the read sync to fetch the open thread', () =>
      (wiring.counters.messages[conversationId] || 0) > readSyncsBefore
    );
    check('a live message in the open thread schedules the server read sync');

    // -------------------------- failed send restores the row at the call site
    const failing = createSessionHarness(alice.id, { sendMessage: async () => null });
    await failing.session.refreshConversations();
    const failingRow = failing.conversations.find(
      (conversation) => conversation.id === thirdConversationId
    );
    assert.ok(failingRow);
    const rowSnapshot = {
      lastMessage: failingRow.lastMessage,
      lastMessageTime: failingRow.lastMessageTime,
      unreadCount: failingRow.unreadCount,
    };
    await failing.session.handleSendMessage(thirdConversationId, 'NEVER-SENT-WIRING');
    const restoredRow = failing.conversations.find(
      (conversation) => conversation.id === thirdConversationId
    );
    assert.deepEqual(
      {
        lastMessage: restoredRow?.lastMessage,
        lastMessageTime: restoredRow?.lastMessageTime,
        unreadCount: restoredRow?.unreadCount,
      },
      rowSnapshot,
      'a failed send must restore the exact prior conversation row'
    );
    assert.equal(
      (failing.messages[thirdConversationId] || []).some(
        (message) => message.text === 'NEVER-SENT-WIRING'
      ),
      false,
      'the unsent bubble must be removed'
    );
    assert.ok(
      failing.toasts.some((toast) => toast.type === 'error'),
      'a failed send must tell the user'
    );
    check('a failed send restores the exact conversation row at the controller call site');

    // -------------------- a send that committed despite a lost response: preview
    const lostResponseText = 'COMMITTED-BUT-TIMED-OUT';
    const lostClientId = 'cm-wiring-timeout-commit';
    const stale = createSessionHarness(alice.id, {
      // The POST lands server-side, but the browser never sees the response.
      sendMessage: async () => null,
      newClientMessageId: () => lostClientId,
    });
    await stale.session.refreshConversations();
    const committedSend = await sendMessage(
      alice.token,
      thirdConversationId,
      lostResponseText,
      lostClientId
    );
    assert.equal(committedSend.status, 201);
    await stale.session.handleSendMessage(thirdConversationId, lostResponseText);
    assert.equal(
      stale.conversations.find((conversation) => conversation.id === thirdConversationId)
        ?.lastMessage,
      lostResponseText,
      'a committed send must repair the sidebar preview instead of leaving it stale'
    );
    assert.equal(
      stale.toasts.some((toast) => toast.type === 'error'),
      false,
      'a send that actually committed must not be reported as failed'
    );
    assert.ok(
      (stale.messages[thirdConversationId] || []).some(
        (message) => message.clientMessageId === lostClientId
      ),
      'the resynced message must be on screen'
    );
    check('a send that committed despite a lost response repairs the sidebar preview');

    // ---- a newer message that arrived during the failed send keeps the row
    const newer = createSessionHarness(alice.id, {
      sendMessage: async () => null,
      newClientMessageId: () => 'cm-wiring-newer-commit',
    });
    await newer.session.refreshConversations();
    assert.equal(
      (await sendMessage(alice.token, conversationId, 'COMMITTED-OLDER', 'cm-wiring-older')).status,
      201
    );
    await sleep(10);
    assert.equal(
      (
        await sendMessage(
          alice.token,
          conversationId,
          'COMMITTED-LOST-RESPONSE',
          'cm-wiring-newer-commit'
        )
      ).status,
      201
    );
    await sleep(10);
    assert.equal(
      (await sendMessage(bob.token, conversationId, 'NEWER-THAN-COMMITTED', 'cm-wiring-newer')).status,
      201
    );
    await sleep(20);
    await newer.session.refreshConversations();
    await newer.session.handleSendMessage(conversationId, 'COMMITTED-LOST-RESPONSE');
    assert.equal(
      newer.conversations.find((conversation) => conversation.id === conversationId)?.lastMessage,
      'NEWER-THAN-COMMITTED',
      'the repair must not move the preview back behind a newer message'
    );
    assert.equal(
      newer.toasts.some((toast) => toast.type === 'error'),
      false,
      'a send that actually committed must not be reported as failed'
    );
    check('the lost-response repair never moves the preview behind a newer message');

    // ------------------- read marker: a failed history load keeps the badge
    const readFailMarker = 'READ-FAIL-MARKER';
    assert.equal(
      (await sendMessage(bob.token, conversationId, readFailMarker, 'cm-read-fail')).status,
      201
    );

    let failedMessageLoads = 0;
    const failedRead = createSessionHarness(alice.id, {
      getMessages: async (id) => {
        failedMessageLoads += 1;
        if (failedMessageLoads === 1) return null;
        return api.getMessages(id);
      },
    });
    await failedRead.session.refreshConversations();
    const unreadBeforeFailedOpen =
      failedRead.conversations.find((conversation) => conversation.id === conversationId)
        ?.unreadCount || 0;
    assert.ok(unreadBeforeFailedOpen >= 1, 'the new message must be unread');

    await failedRead.session.selectConversation(conversationId);
    assert.equal(
      failedRead.conversations.find((conversation) => conversation.id === conversationId)
        ?.unreadCount,
      unreadBeforeFailedOpen,
      'a failed history load must not clear the unread badge'
    );

    await failedRead.session.selectConversation(conversationId);
    assert.equal(
      failedRead.conversations.find((conversation) => conversation.id === conversationId)
        ?.unreadCount,
      0,
      'a successful retry clears the badge'
    );
    assert.ok(
      (failedRead.messages[conversationId] || []).some((message) => message.text === readFailMarker),
      'the retry loads the history that failed before'
    );
    check('a failed history load keeps unread; the next open retries and clears it');

    // ------------- a cached thread with new unread must persist the read
    const cachedRead = createSessionHarness(alice.id);
    await cachedRead.session.refreshConversations();
    await cachedRead.session.selectConversation(conversationId);
    await cachedRead.session.selectConversation(null);
    const cachedMarker = 'CACHED-UNREAD-MARKER';
    assert.equal(
      (await sendMessage(bob.token, conversationId, cachedMarker, 'cm-cached-unread')).status,
      201
    );
    await cachedRead.session.refreshConversations();
    const cachedUnread =
      cachedRead.conversations.find((conversation) => conversation.id === conversationId)
        ?.unreadCount || 0;
    assert.ok(cachedUnread >= 1, 'the cached thread must show the new message as unread');
    const cachedFetchesBefore = cachedRead.counters.messages[conversationId] || 0;
    await cachedRead.session.selectConversation(conversationId);
    assert.equal(
      cachedRead.counters.messages[conversationId] || 0,
      cachedFetchesBefore + 1,
      'a cached thread with unread must fetch again to persist the read marker'
    );
    assert.equal(
      cachedRead.conversations.find((conversation) => conversation.id === conversationId)
        ?.unreadCount,
      0
    );
    const serverAfterCachedRead = await listConversations(alice.token);
    assert.equal(
      serverAfterCachedRead.find((row) => row.id === conversationId)?.unreadCount,
      0,
      'the read marker must be persisted, not only local'
    );
    check('reopening a cached thread with unread persists the read marker');

    // A message that lands while the selected thread's history is loading must
    // not leave that thread unread after the successful read: it is part of the
    // conversation the user just opened (or the route transition window).
    const readRaceMarker = 'READ-RACE-BASE';
    assert.equal(
      (await sendMessage(bob.token, conversationId, readRaceMarker, 'cm-read-race-base')).status,
      201
    );
    let readRaceSession: ChatSession | null = null;
    let readRaceInjected = false;
    const readRace = createSessionHarness(alice.id, {
      isChatRoute: false,
      beforeGetMessages: (id) => {
        if (readRaceInjected || id !== conversationId) return;
        readRaceInjected = true;
        readRaceSession?.handleIncomingMessage({
          id: `read-race-${Date.now()}`,
          conversationId,
          senderId: bob.id,
          text: 'SOCKET-DURING-READ',
          clientMessageId: 'cm-socket-during-read',
          createdAt: new Date().toISOString(),
        });
      },
    });
    readRaceSession = readRace.session;
    await readRace.session.refreshConversations();
    assert.ok(
      (readRace.conversations.find((conversation) => conversation.id === conversationId)
        ?.unreadCount || 0) >= 1,
      'the base message must be unread before the read'
    );
    await readRace.session.selectConversation(conversationId);
    assert.equal(
      readRace.conversations.find((conversation) => conversation.id === conversationId)
        ?.unreadCount,
      0,
      'a message arriving during the read must not leave the open thread unread'
    );
    check('a message arriving during the read does not leave the open thread unread');

    // A failed live read-sync must stay pending and be retried by the next open;
    // the local unread is already 0, so the open would otherwise early-return.
    const readSyncFailMarker = 'READ-SYNC-FAIL';
    let readSyncCalls = 0;
    const pendingRead = createSessionHarness(alice.id, {
      getMessages: async (id) => {
        readSyncCalls += 1;
        if (readSyncCalls === 2) return null; // the debounced sync fails
        return api.getMessages(id);
      },
    });
    await pendingRead.session.refreshConversations();
    await pendingRead.session.selectConversation(conversationId);
    assert.equal(readSyncCalls, 1, 'opening the thread loads its history once');
    assert.equal(
      (await sendMessage(bob.token, conversationId, readSyncFailMarker, 'cm-read-sync-fail')).status,
      201
    );
    pendingRead.session.handleIncomingMessage({
      id: `read-sync-${Date.now()}`,
      conversationId,
      senderId: bob.id,
      text: readSyncFailMarker,
      clientMessageId: 'cm-socket-read-sync-fail',
      createdAt: new Date().toISOString(),
    });
    assert.equal(
      pendingRead.conversations.find((conversation) => conversation.id === conversationId)
        ?.unreadCount,
      0,
      'the open thread stays read locally'
    );
    const readSyncTask = [...pendingRead.scheduled].reverse().find((task) => !task.cancelled);
    assert.ok(readSyncTask, 'a read sync must be scheduled');
    readSyncTask.callback();
    assert.equal(readSyncCalls, 2, 'the debounced read sync must run');
    const unreadAfterFailedSync = (await listConversations(alice.token)).find(
      (row) => row.id === conversationId
    )?.unreadCount;
    assert.equal(
      unreadAfterFailedSync,
      1,
      'the failed sync leaves the message unread on the server'
    );
    await pendingRead.session.selectConversation(conversationId);
    assert.equal(readSyncCalls, 3, 'the next open retries the failed read sync');
    const unreadAfterRetry = (await listConversations(alice.token)).find(
      (row) => row.id === conversationId
    )?.unreadCount;
    assert.equal(unreadAfterRetry, 0, 'the retried read persists the marker');
    check('a failed live read-sync is retried by the next open');

    // --------------- a socket message during the resync owns the preview
    const duringText = 'SOCKET-DURING-RESYNC';
    const duringCommittedText = 'COMMITTED-DURING-RESYNC';
    const duringCid = 'cm-during-resync';
    let duringSession: ChatSession | null = null;
    let injectedDuringResync = false;
    const during = createSessionHarness(alice.id, {
      sendMessage: async () => null,
      newClientMessageId: () => duringCid,
      beforeGetMessages: (id) => {
        if (injectedDuringResync || id !== conversationId) return;
        injectedDuringResync = true;
        duringSession?.handleIncomingMessage({
          id: `socket-during-${Date.now()}`,
          conversationId,
          senderId: bob.id,
          text: duringText,
          clientMessageId: 'cm-socket-during',
          createdAt: new Date().toISOString(),
        });
      },
    });
    duringSession = during.session;
    await during.session.refreshConversations();
    assert.equal(
      (await sendMessage(alice.token, conversationId, duringCommittedText, duringCid)).status,
      201
    );
    await during.session.handleSendMessage(conversationId, duringCommittedText);
    assert.equal(
      during.conversations.find((conversation) => conversation.id === conversationId)?.lastMessage,
      duringText,
      'a newer socket message during the resync must keep the preview'
    );
    assert.equal(
      during.toasts.some((toast) => toast.type === 'error'),
      false,
      'the send did commit, so it is not a failure'
    );
    check('a socket message during the lost-response resync keeps the newer preview');

    // ---------- a lost send with a newer server message refreshes the preview
    const lostLatestText = 'NEVER-SENT-LATEST';
    const lostLatestCid = 'cm-lost-latest';
    const lostNewer = createSessionHarness(alice.id, {
      sendMessage: async () => null,
      newClientMessageId: () => lostLatestCid,
    });
    await lostNewer.session.refreshConversations();
    const newestMarker = 'NEWEST-AFTER-LOST';
    assert.equal(
      (await sendMessage(bob.token, conversationId, newestMarker, 'cm-newest-after-lost')).status,
      201
    );
    await lostNewer.session.handleSendMessage(conversationId, lostLatestText);
    assert.equal(
      lostNewer.conversations.find((conversation) => conversation.id === conversationId)
        ?.lastMessage,
      newestMarker,
      'a failed send must show the newest history, not the stale snapshot'
    );
    assert.ok(
      lostNewer.toasts.some((toast) => toast.type === 'error'),
      'the send really failed and must be reported'
    );
    check('a failed send repairs the preview from the newest fetched message');

    // ---------------------- reset clears the active thread and caches
    const resettable = createSessionHarness(alice.id);
    await resettable.session.refreshConversations();
    await resettable.session.selectConversation(conversationId);
    const resettableFetches = resettable.counters.messages[conversationId] || 0;
    resettable.session.reset();
    assert.equal(resettable.activeConvId, null, 'reset must clear the active conversation');
    await resettable.session.selectConversation(conversationId);
    assert.equal(
      resettable.counters.messages[conversationId] || 0,
      resettableFetches + 1,
      'reset must forget cached histories so a new account refetches'
    );
    check('reset clears the active thread and the cached history');

    // Returning to /chat must reopen exactly the thread that stayed selected;
    // same-route renders and a null active thread must not refetch.
    assert.equal(
      activeThreadToReopen('/events', '/chat', conversationId),
      conversationId,
      'entering /chat from another page must reopen the active thread'
    );
    assert.equal(activeThreadToReopen('/chat', '/chat', conversationId), null);
    assert.equal(activeThreadToReopen('/events', '/chat', null), null);
    assert.equal(activeThreadToReopen('/chat', '/invites', conversationId), null);
    assert.equal(activeThreadToReopen('/chat', '/events', conversationId), null);
    check('returning to /chat reopens the active thread once per route entry');

    // --------------------- provider glue: socket handlers -> controller
    const fakeSocket = (() => {
      const messageHandlers = new Set<(message: Json) => void>();
      const notificationHandlers = new Set<(notification: Json) => void>();
      return {
        onReceiveMessage(handler: (message: Json) => void) {
          messageHandlers.add(handler);
          return () => messageHandlers.delete(handler);
        },
        onNewNotification(handler: (notification: Json) => void) {
          notificationHandlers.add(handler);
          return () => notificationHandlers.delete(handler);
        },
        emitMessage(message: Json) {
          for (const handler of messageHandlers) handler(message);
        },
        emitNotification(notification: Json) {
          for (const handler of notificationHandlers) handler(notification);
        },
      };
    })();

    const glued = createSessionHarness(alice.id);
    await glued.session.refreshConversations();
    const unwire = wireChatSession(fakeSocket, glued.session);
    const unreadBeforeGlue =
      glued.conversations.find((conversation) => conversation.id === conversationId)?.unreadCount ??
      0;
    fakeSocket.emitMessage({
      id: `glue-${Date.now()}`,
      conversationId,
      senderId: bob.id,
      text: 'GLUE-DELIVERED',
      clientMessageId: 'cm-glue-delivered',
      createdAt: new Date().toISOString(),
    });
    assert.ok(
      (glued.messages[conversationId] || []).some((message) => message.text === 'GLUE-DELIVERED'),
      'the wired socket must deliver a message into the controller'
    );
    assert.equal(
      glued.conversations.find((conversation) => conversation.id === conversationId)?.unreadCount,
      unreadBeforeGlue + 1,
      'the wired message must bump unread in the controller state'
    );
    const countsBeforeGlue = glued.counters.conversations;
    fakeSocket.emitNotification({ kind: 'invite_accepted' });
    await waitFor('the wired notification to refresh conversations', () =>
      glued.counters.conversations > countsBeforeGlue
    );
    unwire();
    const messagesAfterUnwire = (glued.messages[conversationId] || []).length;
    fakeSocket.emitMessage({
      id: `glue-after-${Date.now()}`,
      conversationId,
      senderId: bob.id,
      text: 'GLUE-AFTER-UNWIRE',
      clientMessageId: 'cm-glue-after',
      createdAt: new Date().toISOString(),
    });
    assert.equal(
      (glued.messages[conversationId] || []).length,
      messagesAfterUnwire,
      'unwiring must detach both socket handlers'
    );

    // A StrictMode-style remount re-registers exactly one handler per event.
    const rewire = wireChatSession(fakeSocket, glued.session);
    const beforeRewire = (glued.messages[conversationId] || []).length;
    fakeSocket.emitMessage({
      id: `glue-rewired-${Date.now()}`,
      conversationId,
      senderId: bob.id,
      text: 'GLUE-AFTER-REWIRE',
      clientMessageId: 'cm-glue-rewired',
      createdAt: new Date().toISOString(),
    });
    assert.equal(
      (glued.messages[conversationId] || []).length,
      beforeRewire + 1,
      'a remount must re-register the handler exactly once'
    );
    rewire();
    check('wireChatSession attaches, detaches and re-attaches the handlers');

    // The initial-load path (join every room, open the first thread) belongs
    // to the controller, not to loadData's own copy.
    const loaderRows = await listConversations(alice.token);
    const loader = createSessionHarness(alice.id);
    await loader.session.openLoadedConversations(loaderRows);
    assert.equal(loader.activeConvId, loaderRows[0].id, 'the first thread must be opened');
    for (const conversation of loaderRows) {
      assert.ok(
        loader.joined.includes(conversation.id),
        `the initial load must join ${conversation.id}`
      );
    }
    assert.equal(
      loader.counters.messages[loaderRows[0].id] || 0,
      1,
      'the initial load must fetch the first thread history exactly once'
    );
    assert.ok((loader.messages[loaderRows[0].id] || []).length > 0);
    check('openLoadedConversations joins every loaded room and opens the first thread');

    // The provider is not mounted (no jsdom). This source guard is the tripwire
    // for the mission's failure mode: deleting its delegation must not keep the
    // suite green.
    const appContextSource = readFileSync(
      resolve(__dirname, '../../../frontend/context/AppContext.tsx'),
      'utf8'
    );
    for (const marker of [
      'wireChatSession(socketService, chatSession)',
      'chatSession.openLoadedConversations',
      'chatSession.applyConversations',
      'chatSession.selectConversation',
      'chatSession.handleSendMessage',
    ]) {
      assert.ok(
        appContextSource.includes(marker),
        `AppContext must keep delegating to the controller: missing ${marker}`
      );
    }
    // Both the mount path and a fresh login must open the loaded list; one
    // surviving call would otherwise hide a deleted initial load.
    assert.ok(
      (appContextSource.match(/openConversations\(convs\)/g) || []).length >= 2,
      'AppContext must open loaded conversations on both the mount and login paths'
    );
    // Coming back to /chat must re-run the open/read path for the thread that
    // stayed selected; otherwise a message received on another page leaves the
    // badge set on a thread that is visible again. The route decision itself is
    // covered by `activeThreadToReopen` above; this guard is the provider wiring.
    assert.ok(
      appContextSource.includes('activeThreadToReopen'),
      'returning to /chat must re-select the active thread to persist its read marker'
    );
    check('AppContext delegates the load, rooms, open/read, sends and socket handlers');

    return passed;
  } finally {
    api.setToken(null);
    api.isOnline = false;
    socketService.disconnect();
    if (createdEmails.length > 0) {
      const createdUsers = await prisma.user.findMany({
        where: { email: { in: createdEmails } },
        select: { id: true },
      });
      await deleteTestUsers(
        prisma,
        createdUsers.map((user) => user.id)
      ).catch((err) =>
        console.warn('[suite] could not remove test users:', err.message)
      );
    }
  }
}
