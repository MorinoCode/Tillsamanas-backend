/**
 * Phase 1 smoke: the built artifacts serve real user-visible behavior through
 * the LB, not only liveness.
 *
 * Covered: /api/health + /api/ready, web `/` HTML containing a seeded event
 * title fetched server-side through API_INTERNAL_URL, register, login, the
 * authenticated members/me identity, and an auth-dependent feed payload. The
 * full two-account Socket.IO journey stays in `scripts/e2e/two-account-flow.ts`.
 */
const base = (process.argv[2] || 'http://127.0.0.1:4100').replace(/\/$/, '');
const webBase = process.argv[3]?.replace(/\/$/, '') || '';
const dropAuth = process.env.CI_SMOKE_DROP_AUTH === '1';
const requireTwoReplicas = process.env.SMOKE_REQUIRE_TWO_REPLICAS === '1';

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

async function postJson(path, body) {
  const { text } = await request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return JSON.parse(text);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  const health = await getJson('/api/health');
  assert(health.status === 'ok', `/api/health returned ${JSON.stringify(health)}`);

  const ready = await getJson('/api/ready');
  assert(ready.status === 'ready', `/api/ready returned ${JSON.stringify(ready)}`);

  if (requireTwoReplicas) {
    const instances = new Set();
    if (health.instance) instances.add(health.instance);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const probe = await getJson('/api/health');
      assert(probe.status === 'ok', `/api/health returned ${JSON.stringify(probe)}`);
      if (probe.instance) instances.add(probe.instance);
    }
    assert(
      instances.size >= 2,
      `expected requests through nginx to reach more than one backend replica, saw ${[...instances].join(', ') || 'no instance names'}`,
    );
    console.log(`[ci] replicas observed through nginx: ${[...instances].join(', ')}`);
  }

  // This is the same public payload the web server must render. Taking titles
  // from the API instead of hardcoding the seed keeps the assertion honest when
  // demo content changes: only a successful server-side fetch can put one of
  // these titles into the HTML.
  const anonymousFeed = await getJson('/api/v1/events?tab=my_events&limit=5');
  assert(anonymousFeed.success === true, 'anonymous feed was not successful');
  assert(Array.isArray(anonymousFeed.data), 'anonymous feed data is not an array');
  assert(anonymousFeed.count > 0, 'seed data is missing: anonymous feed is empty');
  const publicTitles = anonymousFeed.data.map((event) => event.title).filter(Boolean);
  assert(publicTitles.length > 0, 'anonymous feed has no event titles');

  if (webBase) {
    const web = await fetch(`${webBase}/`, { signal: AbortSignal.timeout(20_000) });
    const html = await web.text();
    assert(web.ok, `web / -> ${web.status}`);
    assert(
      /<html[\s>]/i.test(html) || /<!doctype html>/i.test(html),
      'web / did not return HTML',
    );
    assert(
      publicTitles.some((title) => html.includes(title)),
      `web / did not render any public API event title (${publicTitles.join(' | ')}); server-side API fallback is broken`,
    );
  }

  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const email = `ci-smoke-${runId}@example.test`;
  const password = 'CiSmokePass123!';

  const registered = await postJson('/api/v1/auth/register', {
    email,
    password,
    name: 'CI Smoke',
    age: 30,
    city: 'Stockholm',
    interests: ['Coffee / Fika'],
    acceptGuidelines: true,
    lang: 'en',
  });
  assert(registered.success === true, 'register was not successful');
  assert(registered.data?.token, 'register did not return an access token');
  assert(registered.data?.user?.email === email, 'register returned a different email');

  const loggedIn = await postJson('/api/v1/auth/login', { email, password });
  assert(loggedIn.success === true, 'login was not successful');
  const token = loggedIn.data?.token;
  assert(token, 'login did not return an access token');

  const me = await getJson('/api/v1/users/me', token);
  assert(me.success === true, 'members/me was not successful');
  assert(me.data?.email === email, 'members/me returned a different identity');

  // `tab=my_events` is applied only when optionalAuth resolves a member. The
  // same URL was just visible anonymously; this fresh account has no approved
  // attendance, so the authenticated view must be empty. Dropping the token
  // therefore changes the payload, not just a response header.
  const feedRequest = await request('/api/v1/events?tab=my_events&limit=5', {
    headers: dropAuth ? {} : { Authorization: `Bearer ${token}` },
  });
  const feed = JSON.parse(feedRequest.text);
  assert(feed.success === true, 'feed was not successful');
  assert(Array.isArray(feed.data), 'feed data is not an array');
  assert(
    feed.count === 0 && feed.data.length === 0,
    `authenticated my_events feed must be empty for this account, got count ${feed.count}`,
  );
  // The events route is optionalAuth, so the payload check above is primary;
  // this header check also catches a token that never reaches the middleware.
  assert(
    (feedRequest.response.headers.get('cache-control') || '').includes('private, no-store'),
    'feed request was not treated as authenticated (unexpected Cache-Control)',
  );

  console.log(
    `[ci] smoke OK: health, ready, web seeded render, register, login, members/me, auth-dependent feed (${base}${webBase ? `, ${webBase}` : ''})`,
  );
} catch (error) {
  console.error(`[ci] smoke FAILED: ${error.message}`);
  process.exit(1);
}
