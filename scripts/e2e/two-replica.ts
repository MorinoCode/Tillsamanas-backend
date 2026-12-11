/**
 * Phase 2 gate: delivery, read receipts and hidden suppression across two real
 * API replicas, with a sticky LB in front and a Redis Socket.IO adapter between
 * them.
 *
 *   npm run test:two-replica              # positive gate + negative control
 *   npm run test:two-replica -- --no-redis  # demo: must fail
 *
 * The runner (./run.sh) owns the Docker lifecycle, sets DATABASE_URL and the
 * three origins before this module (and therefore Prisma) is imported, and runs
 * the negative control itself.
 *
 * Why sockets go direct to api-a/api-b: a socket opened through the LB proves
 * stickiness, not cross-replica delivery. Two sockets on different processes,
 * in the same conversation room, prove the adapter actually fans out.
 */
import assert from 'node:assert/strict';
import { io, type Socket } from 'socket.io-client';
import { prisma } from '../../src/db/prisma';
import { registerTestAccount, sleep } from './harness';

const LB = (process.env.E2E_ORIGIN || 'http://127.0.0.1:4210').replace(/\/$/, '');
const REPLICA_A = (process.env.REPLICA_A_ORIGIN || 'http://127.0.0.1:4212').replace(/\/$/, '');
const REPLICA_B = (process.env.REPLICA_B_ORIGIN || 'http://127.0.0.1:4213').replace(/\/$/, '');
const INSTANCE_A = process.env.INSTANCE_A || 'api-a';
const INSTANCE_B = process.env.INSTANCE_B || 'api-b';

const SCENARIO: 'positive' | 'no-redis' = (() => {
  const arg = process.argv.find((value) => value.startsWith('--scenario='));
  const value = arg ? arg.slice('--scenario='.length) : 'positive';
  // Fail closed on our own input: an unknown value used to skip both the
  // sticky block and the negative branch and still exit 0.
  if (value !== 'positive' && value !== 'no-redis') {
    console.error(`[two-replica] unknown scenario '${value}' (expected positive or no-redis)`);
    process.exit(2);
  }
  return value;
})();
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

type Json = any;
type Account = Awaited<ReturnType<typeof registerTestAccount>>;

function jsonOrNull(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Minimal REST call against a specific replica (or the LB). */
async function callAt(
  origin: string,
  path: string,
  init: { method?: string; token?: string | null; body?: unknown } = {}
): Promise<{ status: number; text: string; json: Json }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${origin}/api/v1${path}`, {
    method: init.method || 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body)
  });
  const text = await response.text();
  return { status: response.status, text, json: jsonOrNull(text) };
}

/** `/api/health` names the process that answered; cache-busted by design. */
async function health(origin: string): Promise<string> {
  const response = await fetch(`${origin}/api/health?probe=${Date.now()}`, {
    headers: { 'cache-control': 'no-cache' }
  });
  assert.equal(response.status, 200, `GET ${origin}/api/health -> ${response.status}`);
  const body = (await response.json()) as { status?: string; instance?: string };
  assert.equal(body.status, 'ok', `unexpected health payload from ${origin}: ${JSON.stringify(body)}`);
  assert.equal(typeof body.instance, 'string', `health from ${origin} did not name an instance`);
  return body.instance as string;
}

async function waitForHttp(url: string, attempts = 40): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${url}`);
}

/**
 * Connects and returns the replica that answered.
 *
 * The `server_instance` listener is attached BEFORE the handshake completes:
 * the gateway emits that frame in the same tick as the CONNECT packet, so a
 * listener registered after `connect` resolves can miss it.
 */
async function connect(
  origin: string,
  token: string,
  transports: Array<'polling' | 'websocket'>
): Promise<{ socket: Socket; instance: string }> {
  const socket = io(origin, {
    auth: { token },
    transports,
    reconnection: false,
    timeout: 8000
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let instance: string | undefined;
  // Attached before the handshake on purpose: the gateway emits this frame in
  // the same tick as the CONNECT packet.
  socket.on('server_instance', (payload: { instance?: string }) => {
    if (typeof payload?.instance === 'string') instance = payload.instance;
  });

  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`socket to ${origin} did not connect within 10s`)), 10_000);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('connect_error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    if (!instance) {
      // A replica that predates the frame (or a protocol regression) must fail
      // cleanly, not leave a connected socket keeping the process alive.
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`socket to ${origin} connected but sent no server_instance frame`)),
          5000
        );
        socket.on('server_instance', (payload: { instance?: string }) => {
          if (typeof payload?.instance !== 'string') return;
          instance = payload.instance;
          clearTimeout(timer);
          resolve();
        });
      });
    }

    assert.equal(typeof instance, 'string', 'server_instance had no instance name');
    return { socket, instance: instance as string };
  } catch (error) {
    clearTimeout(timer);
    socket.close();
    throw error;
  }
}

/** Uses the ack added for this gate; without it a send can race the room join. */
function joinConversation(socket: Socket, conversationId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('join_conversation ack timed out')),
      8000
    );
    socket.emit('join_conversation', conversationId, (result: { ok: boolean; error?: string }) => {
      clearTimeout(timer);
      if (result?.ok) resolve();
      else reject(new Error(`join_conversation refused: ${result?.error || 'unknown'}`));
    });
  });
}

async function waitForDelivery(
  box: Json[],
  predicate: (message: Json) => boolean,
  what: string,
  timeoutMs = 8000
): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = box.find(predicate);
    if (hit) return hit;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Bob -> Alice plan invitation, accepted by Alice; returns the conversation. */
async function openConversation(bob: Account, alice: Account): Promise<string> {
  const invite = await callAt(LB, '/invites', {
    method: 'POST',
    token: bob.token,
    body: {
      recipientId: alice.id,
      type: 'PLAN',
      planType: 'Fika',
      planWhen: 'Next week',
      planLocation: 'Stockholm'
    }
  });
  assert.equal(invite.status, 201, `create invite -> ${invite.status} ${invite.text}`);
  const accepted = await callAt(LB, `/invites/${invite.json.data.id}/accept`, {
    method: 'PATCH',
    token: alice.token
  });
  assert.equal(accepted.status, 200, `accept invite -> ${accepted.status} ${accepted.text}`);
  const conversationId = accepted.json?.data?.conversationId;
  assert.equal(typeof conversationId, 'string', 'accepting an invitation must open a conversation');
  return conversationId as string;
}

async function readMessage(conversationId: string, clientMessageId: string) {
  return prisma.message.findFirst({
    where: { conversationId, clientMessageId },
    select: { id: true, text: true, isRead: true, hiddenAt: true, senderId: true }
  });
}

function disconnect(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    if (!socket.connected) {
      socket.close();
      resolve();
      return;
    }
    // A client that refuses to close must not hang teardown after the checks.
    const timer = setTimeout(() => resolve(), 3000);
    socket.once('disconnect', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.close();
  });
}

async function main(): Promise<void> {
  const checks: string[] = [];
  const check = (name: string) => {
    checks.push(name);
    console.log(`  ✓ ${name}`);
  };

  console.log(`\n▶ Two-replica Socket.IO gate (${SCENARIO})`);
  console.log(`  LB ${LB} | api-a ${REPLICA_A} | api-b ${REPLICA_B}\n`);

  await waitForHttp(`${REPLICA_A}/api/health`);
  await waitForHttp(`${REPLICA_B}/api/health`);
  const instanceA = await health(REPLICA_A);
  const instanceB = await health(REPLICA_B);
  assert.equal(instanceA, INSTANCE_A, `direct :4212 answered ${instanceA}, expected ${INSTANCE_A}`);
  assert.equal(instanceB, INSTANCE_B, `direct :4213 answered ${instanceB}, expected ${INSTANCE_B}`);
  check(`both replicas answer directly and name themselves (${INSTANCE_A}, ${INSTANCE_B})`);

  const alice = await registerTestAccount({
    email: `e2e.${RUN_ID}.alice@example.test`,
    password: 'E2e-passw0rd!',
    name: 'E2E alice'
  });
  const bob = await registerTestAccount({
    email: `e2e.${RUN_ID}.bob@example.test`,
    password: 'E2e-passw0rd!',
    name: 'E2E bob'
  });
  const conversationId = await openConversation(bob, alice);
  check('two accounts and one accepted invitation exist (registered through the LB)');

  if (SCENARIO === 'positive') {
    // ---- sticky HTTP -------------------------------------------------------
    const lbInstances: string[] = [];
    for (let i = 0; i < 3; i += 1) lbInstances.push(await health(LB));
    assert.equal(
      new Set(lbInstances).size,
      1,
      `sticky LB spread one client over ${lbInstances.join(', ')}`
    );
    const stickyInstance = lbInstances[0];
    assert.ok(
      stickyInstance === INSTANCE_A || stickyInstance === INSTANCE_B,
      `LB answered with ${stickyInstance}, which is neither replica`
    );

    // ---- sticky Socket.IO: polling handshake then websocket upgrade --------
    const stickyLink = await connect(LB, alice.token, ['polling', 'websocket']);
    const lbSocket = stickyLink.socket;
    try {
      assert.equal(
        stickyLink.instance,
        stickyInstance,
        `HTTP sticky instance ${stickyInstance} but the socket landed on ${stickyLink.instance}`
      );
      // The upgrade only succeeds if the websocket request reaches the process
      // that owns the polling session; with a round-robin LB it fails here.
      const upgradeDeadline = Date.now() + 8000;
      while (lbSocket.io.engine.transport.name !== 'websocket' && Date.now() < upgradeDeadline) {
        await sleep(50);
      }
      assert.equal(
        lbSocket.io.engine.transport.name,
        'websocket',
        'Socket.IO polling session did not upgrade to websocket through the LB'
      );
      assert.ok(lbSocket.connected, 'the socket dropped during the transport upgrade');
    } finally {
      await disconnect(lbSocket);
    }
    check(
      `LB is sticky for HTTP and Socket.IO (polling→websocket on ${stickyInstance})`
    );
  }

  // ---- one socket per replica ---------------------------------------------
  const linkA = await connect(REPLICA_A, alice.token, ['websocket']);
  const linkB = await connect(REPLICA_B, bob.token, ['websocket']);
  const socketA = linkA.socket;
  const socketB = linkB.socket;
  const deliveries: { a: Json[]; b: Json[] } = { a: [], b: [] };
  socketA.on('receive_message', (message: Json) => deliveries.a.push(message));
  socketB.on('receive_message', (message: Json) => deliveries.b.push(message));

  try {
    assert.equal(linkA.instance, INSTANCE_A, `alice connected to ${linkA.instance}`);
    assert.equal(linkB.instance, INSTANCE_B, `bob connected to ${linkB.instance}`);

    await joinConversation(socketA, conversationId);
    await joinConversation(socketB, conversationId);
    check(`sockets sit on different replicas (${linkA.instance}, ${linkB.instance}) and joined`);

    const firstClientId = `two-replica-${RUN_ID}-1`;
    const firstText = 'Cross-replica delivery E2E.';
    socketA.emit('send_message', {
      conversationId,
      text: firstText,
      clientMessageId: firstClientId
    });

    const echoedToAlice = await waitForDelivery(
      deliveries.a,
      (message) => message.clientMessageId === firstClientId,
      'Alice’s own echo on api-a'
    );

    if (SCENARIO === 'no-redis') {
      // Without the adapter the local broadcast still reaches Alice; that is
      // exactly why this control asserts Bob's socket, not "the send worked".
      const row = await readMessage(conversationId, firstClientId);
      assert.ok(row, 'the message must still be stored when Redis is absent');
      await sleep(4000);
      const leaked = deliveries.b.filter((message) => message.clientMessageId === firstClientId);
      assert.equal(
        leaked.length,
        0,
        `cross-replica delivery succeeded without Redis (${leaked.length} frame(s) on api-b)`
      );
      console.log(
        'NEGATIVE_CONTROL_CONFIRMED cross-replica delivery failed without the Redis adapter'
      );
      console.log(
        '[negative-control] Alice received her own frame on api-a; Bob received nothing on api-b.'
      );
      // Deliberately non-zero: `--no-redis` is the demonstration that the gate
      // detects a broken adapter, and the runner requires this failure.
      process.exitCode = 1;
      return;
    }

    const deliveredToBob = await waitForDelivery(
      deliveries.b,
      (message) => message.clientMessageId === firstClientId,
      'Bob to receive Alice’s message on api-b'
    );
    assert.equal(deliveredToBob.id, echoedToAlice.id, 'the two replicas delivered different rows');
    assert.equal(deliveredToBob.text, firstText);
    assert.equal(deliveredToBob.senderId, alice.id);

    // Exactly once, not "at least once".
    await sleep(300);
    assert.equal(
      deliveries.b.filter((message) => message.clientMessageId === firstClientId).length,
      1,
      'Bob received the same message more than once'
    );
    check('a socket on api-a delivers exactly once to a socket on api-b (Redis adapter)');

    // ---- read receipt ------------------------------------------------------
    const before = await readMessage(conversationId, firstClientId);
    assert.ok(before, 'the delivered message must be readable in the database');
    assert.equal(before.isRead, false, 'a fresh message must start unread');

    const history = await callAt(REPLICA_B, `/chat/conversations/${conversationId}/messages`, {
      token: bob.token
    });
    assert.equal(history.status, 200, `history -> ${history.status} ${history.text}`);
    assert.ok(
      history.json?.data?.messages?.some((message: Json) => message.id === before.id),
      'history from api-b did not include the message api-a stored'
    );

    const after = await readMessage(conversationId, firstClientId);
    assert.equal(after?.isRead, true, 'opening the thread on api-b did not mark the message read');
    check('a read receipt written by api-b is visible in the shared database');

    // ---- hidden-message suppression ---------------------------------------
    const hiddenClientId = `two-replica-${RUN_ID}-2`;
    const hiddenText = 'Hidden across replicas E2E.';
    socketA.emit('send_message', {
      conversationId,
      text: hiddenText,
      clientMessageId: hiddenClientId
    });
    const hiddenDelivery = await waitForDelivery(
      deliveries.b,
      (message) => message.clientMessageId === hiddenClientId,
      'Bob to receive the message that will be hidden'
    );
    await prisma.message.update({
      where: { id: hiddenDelivery.id },
      data: { hiddenAt: new Date() }
    });

    const historyWithHidden = await callAt(
      REPLICA_B,
      `/chat/conversations/${conversationId}/messages`,
      { token: bob.token }
    );
    assert.equal(historyWithHidden.status, 200);
    assert.equal(
      historyWithHidden.json.data.messages.some((message: Json) => message.text === hiddenText),
      false,
      'a hidden message leaked into history served by the other replica'
    );

    const list = await callAt(REPLICA_B, '/chat/conversations', { token: bob.token });
    assert.equal(list.status, 200);
    const row = list.json.data.find((conversation: Json) => conversation.id === conversationId);
    assert.ok(row, 'the conversation disappeared from the list');
    assert.equal(
      row.lastMessage,
      firstText,
      `preview used a hidden message (${JSON.stringify(row.lastMessage)})`
    );
    assert.equal(row.unreadCount, 0, `hidden message counted as unread (${row.unreadCount})`);

    // Retrying the same client id must not resurrect the hidden message.
    socketA.emit('send_message', {
      conversationId,
      text: hiddenText,
      clientMessageId: hiddenClientId
    });
    await sleep(1200);
    assert.equal(
      deliveries.b.filter((message) => message.clientMessageId === hiddenClientId).length,
      1,
      'retrying a hidden clientMessageId re-emitted it to the other replica'
    );
    assert.equal(
      await prisma.message.count({ where: { conversationId, clientMessageId: hiddenClientId } }),
      1,
      'retrying a hidden clientMessageId created a second row'
    );

    const restRetry = await callAt(
      REPLICA_A,
      `/chat/conversations/${conversationId}/messages`,
      {
        method: 'POST',
        token: alice.token,
        body: { text: hiddenText, clientMessageId: hiddenClientId }
      }
    );
    assert.equal(
      restRetry.status,
      410,
      `REST retry of a hidden message -> ${restRetry.status}, expected 410`
    );
    check('a hidden message stays out of history, preview and unread counts on both replicas');
  } finally {
    await disconnect(socketA);
    await disconnect(socketB);
  }

  console.log(`\n✓ ${checks.length} two-replica checks passed\n`);
}

main()
  .catch((error) => {
    console.error(`\n✗ two-replica gate failed: ${error?.message || error}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
