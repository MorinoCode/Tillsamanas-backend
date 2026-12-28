/**
 * Acceptance suite for event management: my events, chat, public comments,
 * guest removal and permanent delete.
 *
 *   cd backend && npm run test:event-management
 *
 * Requires a running API against the configured database, like test:safety. It
 * creates reserved @example.test accounts and removes them when it finishes.
 */
import assert from 'node:assert/strict';
import { io, type Socket } from 'socket.io-client';
import { prisma } from '../../src/db/prisma';
import { hideMessage } from '../../src/services/moderation';
import { deleteTestUsers } from '../cleanup-test-users';

const ORIGIN = (process.env.E2E_ORIGIN || 'http://127.0.0.1:4000').replace(/\/$/, '');
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const ADDRESS = `Hemliggatan ${RUN_ID} 7`;
const MODERATOR_EMAIL = `events.${RUN_ID}.moderator@example.test`;
const HOUR = 60 * 60 * 1000;

interface Account {
  id: string;
  token: string;
}

async function call(method: string, path: string, account?: Account | null, body?: unknown) {
  const response = await fetch(`${ORIGIN}/api/v1${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(account ? { authorization: `Bearer ${account.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await response.json().catch(() => null);
  return { status: response.status, code: json?.code, data: json?.data, json };
}

async function register(label: string): Promise<Account> {
  const result = await call('POST', '/auth/register', null, {
    email: `events.${RUN_ID}.${label}@example.test`,
    password: 'Events-e2e-passw0rd!',
    name: `Events ${label}`,
    city: 'Stockholm',
    interests: ['Coffee / Fika'],
    age: 30,
    acceptGuidelines: true,
  });
  assert.equal(result.status, 201, `register ${label}: ${JSON.stringify(result.json)}`);
  return { id: result.data.user.id, token: result.data.token };
}

async function createEvent(host: Account, title: string, extra: object = {}): Promise<string> {
  const result = await call('POST', '/events', host, {
    title,
    category: 'FIKA',
    city: 'Stockholm',
    venue: 'Södermalm',
    startsAt: new Date(Date.now() + 48 * HOUR).toISOString(),
    priceSEK: 0,
    imageUrl: '/images/fika.jpg',
    description: 'A friendly gathering for the acceptance suite.',
    joinPolicy: 'OPEN',
    ...extra,
  });
  assert.equal(result.status, 201, `create event: ${JSON.stringify(result.json)}`);
  return result.data.id;
}

const myEventIds = async (account: Account, tab: string): Promise<string[]> => {
  const result = await call('GET', `/events/mine?tab=${tab}`, account);
  assert.equal(result.status, 200, `mine ${tab}`);
  return result.data.map((event: { id: string }) => event.id);
};

const noticeTypes = async (account: Account, eventId: string): Promise<string[]> => {
  const rows = await prisma.notification.findMany({
    where: { userId: account.id, data: { contains: eventId } },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((row) => row.type);
};

async function openChatSocket(account: Account, eventId: string): Promise<Socket> {
  const socket = io(ORIGIN, {
    auth: { token: account.token },
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', reject);
  });
  const ack = await socket.timeout(3_000).emitWithAck('join_event_chat', eventId);
  assert.deepEqual(ack, { ok: true });
  return socket;
}

const nextFrame = (socket: Socket, name: string): Promise<any> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${name} frame`)), 3_000);
    socket.once(name, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });

async function main() {
  const accounts: Account[] = [];
  const sockets: Socket[] = [];
  const check = (name: string) => console.log(`  ✓ ${name}`);
  try {
    const host = await register('host');
    accounts.push(host);
    const guest = await register('guest');
    accounts.push(guest);
    const outsider = await register('outsider');
    accounts.push(outsider);
    const blocked = await register('blocked');
    accounts.push(blocked);
    await prisma.user.update({ where: { id: host.id }, data: { isVerified: true } });
    await prisma.block.create({ data: { blockerId: host.id, blockedId: blocked.id } });

    const eventId = await createEvent(host, `Fika ${RUN_ID}`, {
      privateVenue: ADDRESS,
      spotsLeft: 10,
    });
    assert.equal((await call('POST', `/events/${eventId}/rsvp`, guest)).data.isGoing, true);

    // --- my events
    const approvalId = await createEvent(host, `Approval ${RUN_ID}`, { joinPolicy: 'APPROVAL' });
    await call('POST', `/events/${approvalId}/rsvp`, guest);
    await call('POST', `/events/${approvalId}/bookmark`, guest);
    assert.deepEqual(await myEventIds(guest, 'going'), [eventId]);
    assert.deepEqual(await myEventIds(guest, 'waiting'), [approvalId]);
    assert.deepEqual(await myEventIds(guest, 'saved'), [approvalId]);
    assert.deepEqual(await myEventIds(guest, 'hosting'), []);
    assert.deepEqual(await myEventIds(host, 'going'), []);
    const hosted = await call('GET', '/events/mine?tab=hosting', host);
    assert.equal(hosted.data.length, 2);
    const waitingCard = hosted.data.find((event: any) => event.id === approvalId);
    assert.equal(waitingCard.pendingRequests, 1);
    const pendingCard = (await call('GET', '/events/mine?tab=waiting', guest)).data[0];
    assert.equal('privateVenue' in pendingCard, false);
    assert.equal((await call('GET', '/events/mine?tab=nope', guest)).status, 400);
    assert.equal((await call('GET', '/events/mine?tab=going')).status, 401);
    check('my events lists each tab and hides private data while waiting');

    // --- chat: access, reply, system notice
    const chat = `/events/${eventId}/chat`;
    assert.equal((await call('GET', chat, outsider)).status, 403);
    const joined = (await call('GET', chat, host)).data.messages;
    assert.equal(joined.length, 1);
    assert.equal(joined[0].systemType, 'GUEST_JOINED');
    assert.equal(joined[0].senderId, guest.id);
    const socket = await openChatSocket(host, eventId);
    sockets.push(socket);
    const pushed = nextFrame(socket, 'event_chat_message');
    const first = (await call('POST', chat, guest, { text: 'Where do we meet?' })).data;
    assert.equal((await pushed).id, first.id);
    const reply = await call('POST', chat, host, { text: 'At the door.', replyToId: first.id });
    assert.equal(reply.status, 201);
    assert.equal(reply.data.replyTo.text, 'Where do we meet?');
    assert.equal(
      (await call('POST', chat, host, { text: 'x', replyToId: joined[0].id })).code,
      'REPLY_UNAVAILABLE'
    );
    assert.deepEqual(await noticeTypes(guest, eventId), ['EVENT_MESSAGE_REPLY']);
    check('chat supports quoted replies, a join notice and a reply notification');

    // --- host message notices collapse; mute silences them
    await call('POST', chat, host, { text: 'Bring a jacket.' });
    await call('POST', chat, host, { text: 'And water.' });
    assert.deepEqual(await noticeTypes(guest, eventId), [
      'EVENT_MESSAGE_REPLY',
      'EVENT_HOST_MESSAGE',
    ]);
    assert.equal((await call('PUT', `/events/${eventId}/mute`, guest)).data.muted, true);
    assert.equal((await call('GET', chat, guest)).data.muted, true);
    await prisma.notification.deleteMany({ where: { userId: guest.id } });
    await call('POST', chat, host, { text: 'Muted.', replyToId: first.id });
    assert.deepEqual(await noticeTypes(guest, eventId), []);
    await call('DELETE', `/events/${eventId}/mute`, guest);
    check('host notices collapse while unread and mute silences the event');

    // --- edit
    const message = (id: string) => `/events/${eventId}/messages/${id}`;
    const edited = await call('PATCH', message(first.id), guest, { text: 'Where exactly?' });
    assert.equal(edited.data.text, 'Where exactly?');
    assert.ok(edited.data.editedAt);
    assert.equal((await call('PATCH', message(first.id), host, { text: 'no' })).status, 403);
    assert.equal((await call('PATCH', message(joined[0].id), guest, { text: 'no' })).status, 404);
    await prisma.eventChatMessage.update({
      where: { id: first.id },
      data: { createdAt: new Date(Date.now() - 16 * 60 * 1000) },
    });
    assert.equal(
      (await call('PATCH', message(first.id), guest, { text: 'late' })).code,
      'MESSAGE_EDIT_EXPIRED'
    );
    check('only the author edits, and only inside 15 minutes');

    // --- public comments
    const comments = `/events/${eventId}/comments`;
    assert.equal((await call('GET', comments)).status, 401);
    assert.equal((await call('GET', comments, blocked)).status, 404);
    const question = await call('POST', comments, outsider, { text: 'Can I bring a friend?' });
    assert.equal(question.status, 201);
    assert.deepEqual(await noticeTypes(host, eventId), ['EVENT_COMMENT']);
    assert.equal(
      (await call('POST', comments, host, { text: `Come to ${ADDRESS}` })).code,
      'COMMENT_PRIVATE_LOCATION'
    );
    // An outsider's guess must not be confirmed by a different answer.
    const guess = await call('POST', comments, outsider, { text: `Is it ${ADDRESS}?` });
    assert.equal(guess.status, 201);
    await call('POST', comments, host, { text: 'Yes!', replyToId: question.data.id });
    assert.deepEqual(await noticeTypes(outsider, eventId), ['EVENT_MESSAGE_REPLY']);
    assert.equal((await call('GET', comments, outsider)).data.messages.length, 3);
    assert.equal(
      (await call('GET', chat, host)).data.messages.some((m: any) => m.channel !== 'CHAT'),
      false
    );
    assert.equal(
      (await call('POST', chat, host, { text: 'x', replyToId: question.data.id })).code,
      'REPLY_UNAVAILABLE'
    );
    check('members comment before joining, apart from the private chat');

    // --- delete
    assert.equal((await call('DELETE', message(question.data.id), guest)).status, 404);
    assert.equal((await call('DELETE', message(question.data.id), host)).data.deleted, true);
    const afterDelete = (await call('GET', comments, outsider)).data.messages;
    const placeholder = afterDelete.find((m: any) => m.id === question.data.id);
    assert.equal(placeholder.deleted, true);
    assert.equal(placeholder.text, '');
    const quoting = afterDelete.find((m: any) => m.replyTo?.id === question.data.id);
    assert.deepEqual([quoting.replyTo.text, quoting.replyTo.deleted], ['', true]);
    check('author or host deletes a message, and quotes lose the text');

    // --- report and moderation
    const bad = (await call('POST', chat, guest, { text: 'Rude words' })).data;
    const report = (account: Account, targetId: string) =>
      call('POST', '/reports', account, { targetType: 'MESSAGE', targetId, reason: 'HARASSMENT' });
    assert.equal((await report(outsider, bad.id)).status, 404);
    assert.equal((await report(host, bad.id)).status, 201);
    const stored = await prisma.report.findFirstOrThrow({ where: { targetId: bad.id } });
    assert.equal(stored.targetUserId, guest.id);
    assert.equal((stored.evidence as any).message.text, 'Rude words');
    const moderator = await prisma.moderator.create({
      data: { email: MODERATOR_EMAIL, passwordHash: 'no-login', name: 'Events moderator' },
    });
    assert.ok(await hideMessage({ moderatorId: moderator.id, messageId: bad.id }));
    assert.equal(
      (await call('GET', chat, host)).data.messages.some((m: any) => m.id === bad.id),
      false
    );
    check('a reported event message keeps evidence and can be hidden');

    // --- change notice, removal
    await call('PATCH', `/events/${eventId}`, host, { venue: 'Vasastan' });
    const changed = (await call('GET', chat, guest)).data.messages.at(-1);
    assert.deepEqual([changed.systemType, changed.systemDetail], ['EVENT_CHANGED', 'place']);
    const remove = `/events/${eventId}/attendees/${guest.id}/remove`;
    assert.equal((await call('POST', remove, guest)).status, 403);
    assert.equal((await call('POST', remove, host, { reason: 'Too many guests' })).status, 200);
    assert.equal((await call('GET', chat, guest)).status, 403);
    assert.equal((await call('POST', `/events/${eventId}/rsvp`, guest)).code, 'RSVP_HOST_DECLINED');
    assert.ok((await noticeTypes(guest, eventId)).includes('EVENT_GUEST_REMOVED'));
    assert.equal((await call('POST', remove, host)).status, 404);
    const pending = (await call('GET', `/events/${approvalId}`, host)).data.attendees[0];
    assert.equal(pending.context.attendance.cancelled, 0);
    check('a removed guest loses access, and it is not counted as a cancellation');

    // --- permanent delete
    const permanent = (id: string) => `/events/${id}/permanent`;
    assert.equal((await call('DELETE', permanent(eventId), host)).status, 409);
    assert.equal((await call('DELETE', permanent(approvalId), host)).code, 'EVENT_HAS_GUESTS');
    const emptyId = await createEvent(host, `Empty ${RUN_ID}`);
    assert.equal((await call('DELETE', permanent(emptyId), guest)).status, 403);
    assert.equal((await call('DELETE', permanent(emptyId), host)).status, 200);
    assert.equal((await call('GET', `/events/${emptyId}`, host)).status, 404);
    const leftId = await createEvent(host, `Left ${RUN_ID}`);
    await call('POST', `/events/${leftId}/rsvp`, outsider);
    await call('POST', `/events/${leftId}/rsvp`, outsider);
    assert.equal((await call('DELETE', permanent(leftId), host)).code, 'EVENT_HAS_GUESTS');
    check('only an event nobody joined or requested can be deleted');

    // --- cancel closes both conversations
    await call('DELETE', `/events/${eventId}`, host, {});
    const closed = (await call('GET', chat, host)).data;
    assert.equal(closed.archived, true);
    assert.equal(closed.messages.at(-1).systemType, 'EVENT_CANCELLED');
    assert.equal((await call('POST', comments, outsider, { text: 'x' })).code, 'EVENT_CHAT_ARCHIVED');
    check('cancelling leaves a notice and makes chat and comments read-only');

    console.log('RESULT=PASS');
  } finally {
    sockets.forEach((socket) => socket.disconnect());
    const ids = accounts.map((account) => account.id);
    await prisma.report.deleteMany({ where: { reporterId: { in: ids } } });
    await prisma.moderationAction.deleteMany({ where: { moderator: { email: MODERATOR_EMAIL } } });
    await prisma.moderator.deleteMany({ where: { email: MODERATOR_EMAIL } });
    await deleteTestUsers(prisma, ids);
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
