/**
 * DR rehearsal smoke.
 *
 * Proves the API booted from the restored artifact actually serves it:
 *   - /api/health and /api/ready;
 *   - a non-empty public feed (rows that came out of the backup, not seed data);
 *   - login with a restored member when DRILL_LOGIN_EMAIL/PASSWORD are given,
 *     otherwise two disposable accounts created with an explicit report;
 *   - a real chat: invite -> accept -> send -> read back.
 *
 * Registering disposable accounts writes to the disposable drill database on
 * purpose; the restored login + feed checks run first so a write failure cannot
 * mask a restore that never served data.
 */
const base = (process.argv[2] || 'http://127.0.0.1:4330').replace(/\/$/, '');
const loginEmail = process.env.DRILL_LOGIN_EMAIL || '';
const loginPassword = process.env.DRILL_LOGIN_PASSWORD || '';

if (Boolean(loginEmail) !== Boolean(loginPassword)) {
  throw new Error('DRILL_LOGIN_EMAIL and DRILL_LOGIN_PASSWORD must be provided together');
}

async function request(path, options = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${options.method || 'GET'} ${path} -> ${response.status}: ${text.slice(0, 400)}`);
  }
  return { response, text };
}

async function getJson(path, token) {
  const { text } = await request(path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return JSON.parse(text);
}

async function postJson(path, body, token) {
  const { text } = await request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return JSON.parse(text);
}

async function patchJson(path, body, token) {
  const { text } = await request(path, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return JSON.parse(text);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function register(label, password) {
  const email = `dr-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  const registered = await postJson('/api/v1/auth/register', {
    email,
    password,
    name: `DR ${label}`,
    age: 30,
    city: 'Stockholm',
    interests: ['Coffee / Fika'],
    acceptGuidelines: true,
    lang: 'en',
  });
  assert(registered.success === true, `${label} register was not successful`);
  assert(registered.data?.user?.id, `${label} register returned no user id`);
  assert(registered.data?.token, `${label} register returned no access token`);
  return {
    email,
    password,
    id: registered.data.user.id,
    token: registered.data.token,
  };
}

try {
  const health = await getJson('/api/health');
  assert(health.status === 'ok', `/api/health returned ${JSON.stringify(health)}`);

  const ready = await getJson('/api/ready');
  assert(ready.status === 'ready', `/api/ready returned ${JSON.stringify(ready)}`);

  // The restored database must serve real rows through the same route the web
  // uses. A freshly migrated empty database would pass /api/ready but fail here.
  const feed = await getJson('/api/v1/events?limit=5');
  assert(feed.success === true, 'public feed was not successful');
  assert(Array.isArray(feed.data), 'public feed data is not an array');
  assert(feed.count > 0, 'restored database serves an empty public feed');

  let loginMode = 'disposable';
  if (loginEmail) {
    loginMode = 'restored';
    const loggedIn = await postJson('/api/v1/auth/login', {
      email: loginEmail,
      password: loginPassword,
    });
    assert(loggedIn.success === true, 'restored member login was not successful');
    assert(loggedIn.data?.token, 'restored member login returned no access token');
    const me = await getJson('/api/v1/users/me', loggedIn.data.token);
    assert(me.success === true, 'restored member /users/me was not successful');
    assert(
      String(me.data?.email || '').toLowerCase() === loginEmail.toLowerCase(),
      'restored member login returned a different identity',
    );
    // Auth-dependent read: this exercises the session and the optionalAuth
    // feed path on restored data, not only an anonymous query.
    const myEvents = await getJson('/api/v1/events?tab=my_events&limit=5', loggedIn.data.token);
    assert(myEvents.success === true, 'restored member my_events feed was not successful');
    console.log(`[dr] restored login OK: ${loginEmail} (my_events count ${myEvents.count})`);
  }

  const password = 'DrRehearsalPass123!';
  const alice = await register('alice', password);
  const bob = await register('bob', password);
  // Register returns a token, but the drill must prove the login endpoint too.
  const aliceLogin = await postJson('/api/v1/auth/login', {
    email: alice.email,
    password: alice.password,
  });
  assert(aliceLogin.success === true, 'disposable account login was not successful');
  alice.token = aliceLogin.data?.token || alice.token;
  assert(alice.token, 'disposable account login returned no access token');

  const invite = await postJson(
    '/api/v1/invites',
    {
      recipientId: bob.id,
      type: 'PLAN',
      planType: 'Fika',
      planWhen: 'DR rehearsal',
      planLocation: 'Stockholm',
      planNote: 'disaster-recovery rehearsal',
    },
    alice.token,
  );
  assert(invite.success === true, 'invite send was not successful');
  const inviteId = invite.data?.id;
  assert(inviteId, 'invite send returned no id');

  const accepted = await patchJson(`/api/v1/invites/${inviteId}/accept`, {}, bob.token);
  assert(accepted.success === true, 'invite accept was not successful');
  const conversationId = accepted.data?.conversationId;
  assert(conversationId, 'invite accept returned no conversationId');

  const text = `DR rehearsal message ${Date.now()}`;
  const sent = await postJson(
    `/api/v1/chat/conversations/${conversationId}/messages`,
    { text, clientMessageId: `dr-${conversationId}` },
    alice.token,
  );
  assert(sent.success === true, 'chat send was not successful');
  assert(sent.data?.text === text, 'chat send returned a different message');

  const messages = await getJson(
    `/api/v1/chat/conversations/${conversationId}/messages`,
    bob.token,
  );
  assert(messages.success === true, 'chat read was not successful');
  const readBack = (messages.data?.messages || []).find((message) => message.text === text);
  assert(readBack, 'the message sent through the API was not readable by the recipient');
  assert(readBack.senderId === alice.id, 'the restored message has the wrong sender');

  const conversations = await getJson('/api/v1/chat/conversations', bob.token);
  assert(conversations.success === true, 'conversation list was not successful');
  assert(
    (conversations.data || []).some((conversation) => conversation.id === conversationId),
    'the new conversation is missing from the recipient conversation list',
  );

  console.log(
    `[dr] smoke OK: health, ready, restored feed (count ${feed.count}), login=${loginMode}, ` +
      `invite, accept, chat send/read (${conversationId})`,
  );
} catch (error) {
  console.error(`[dr] smoke FAILED: ${error.message}`);
  process.exit(1);
}
