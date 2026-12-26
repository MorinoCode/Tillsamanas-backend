/**
 * End-to-end smoke of the real, running stack.
 *
 *   cd backend && npm run test:e2e
 *
 * Unlike `test:regression` (which boots the Express app in-process against an
 * isolated database), this script talks to the API over HTTP and WebSocket the
 * way the website does, so it also covers CORS wiring, the built server, and
 * whatever `DATABASE_URL` the environment is actually configured with.
 *
 * It walks the full two-account journey the product promises:
 *   register -> login -> RSVP -> invite -> accept -> chat -> socket reconnect
 * and the boundaries around it: 401s, 404/403, inbox and thread isolation.
 *
 * Accounts use @example.test addresses and unique ids, so repeated runs never
 * collide with real data and nothing has to be deleted afterwards.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  E2E_BASE as BASE,
  E2E_ORIGIN as ORIGIN,
  apiCall,
  findMail,
  findMailToken,
  registerTestAccount,
  sleep,
} from './harness';
import { io, type Socket } from 'socket.io-client';
import { prisma } from '../../src/db/prisma';
import { createSession, revokeSessionById, rotateSession } from '../../src/services/sessions';
import { createDueEventReminders } from '../../src/services/emailOutbox';
import { formatLocation } from '../../src/utils/location';
import { deleteTestUsers } from '../cleanup-test-users';

const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

type Json = any;

async function call(
  path: string,
  init: { method?: string; token?: string | null; body?: unknown } = {}
): Promise<{ status: number; json: any }> {
  const result = await apiCall(path, init);
  return { status: result.status, json: result.json };
}

async function waitFor<T>(
  description: string,
  probe: () => T | null | undefined | false,
  timeoutMs = 4000
): Promise<T> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = probe();
    if (value) return value as T;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function latestMailToken(
  since: number,
  linkPath: string,
  recipient?: string
): Promise<string> {
  return findMailToken({ since, linkPath, recipient, mtimeSlackMs: 1000 });
}

async function latestMailFor(since: number, recipient: string): Promise<string> {
  return findMail({ since, recipient, timeoutMs: 5000, mtimeSlackMs: 1000 });
}

/** The outbox is authoritative after moving auth mail off direct sends. */
async function latestOutboxToken(
  since: number,
  kind: 'auth_verify' | 'auth_reset',
  recipient: string
): Promise<string> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const row = await prisma.emailOutbox.findFirst({
      where: {
        to: recipient,
        kind,
        status: 'SENT',
        sentAt: { gte: new Date(since) },
      },
      orderBy: { sentAt: 'desc' },
      select: { text: true },
    });
    const match = row?.text.match(/[?&]token=([a-f0-9]{32,})/);
    if (match) return match[1];
    await sleep(100);
  }
  throw new Error(`No SENT ${kind} outbox row for ${recipient} since ${new Date(since).toISOString()}`);
}

/**
 * The legacy event rows stored a 24-hour `timeString` (the old form defaulted
 * to "19:00"), while the first migration draft parsed only 12-hour AM/PM text.
 * Run the exact UPDATE from the migration against a temp copy so a future edit
 * cannot silently break the backfill again.
 */
async function checkLegacyEventBackfill(): Promise<void> {
  const migration = readFileSync(
    path.join(
      process.cwd(),
      'prisma/migrations/20261201200000_event_time_profile_sessions/migration.sql'
    ),
    'utf8'
  );
  // Capture the date backfill, not the "now" fallback that follows it.
  const update = migration.match(/UPDATE "Event"[\s\S]*?WHERE "startsAt" IS NULL[\s\S]*?;/);
  assert.ok(update, 'the event-time migration must contain the backfill UPDATE');

  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`
      CREATE TEMP TABLE "Event" (
        "id" text PRIMARY KEY,
        -- Same type Prisma reads: timestamp without time zone, UTC values.
        "startsAt" timestamp,
        "dateBadgeMonth" text NOT NULL,
        "dateBadgeDay" text NOT NULL,
        "timeString" text NOT NULL
      ) ON COMMIT DROP;
    `);
    await tx.$executeRawUnsafe(`
      INSERT INTO "Event" ("id", "dateBadgeMonth", "dateBadgeDay", "timeString") VALUES
        ('legacy-24h', 'Nov', '28', '21:30'),
        ('legacy-12h', 'Nov', '28', '9:30 PM');
    `);
    await tx.$executeRawUnsafe(update[0]);
    const rows = await tx.$queryRawUnsafe<Array<{ id: string; local: string }>>(`
      SELECT "id",
        to_char(("startsAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Stockholm', 'YYYY-MM-DD HH24:MI') AS local
      FROM "Event"
    `);
    const byId = Object.fromEntries(rows.map((row) => [row.id, row.local]));
    const year = new Date().getFullYear();
    assert.equal(byId['legacy-24h'], `${year}-11-28 21:30`);
    assert.equal(byId['legacy-12h'], `${year}-11-28 21:30`);
  });
}

function connectSocket(token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(ORIGIN, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      timeout: 5000,
    });
    const timer = setTimeout(() => reject(new Error('socket connect timed out')), 6000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function disconnectSocket(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    if (!socket.connected) {
      socket.close();
      resolve();
      return;
    }
    socket.once('disconnect', () => resolve());
    socket.close();
  });
}

interface Account {
  email: string;
  password: string;
  name: string;
  id: string;
  token: string;
  refreshToken: string;
}

// Soft deletion nulls the email, so cleanup cannot select this run's accounts
// by address afterwards. Record the ids as they are created.
const RUN_USER_IDS: string[] = [];

async function register(label: string): Promise<Account> {
  const account = await registerTestAccount({
    email: `e2e.${RUN_ID}.${label}@example.test`,
    password: 'E2e-passw0rd!',
    name: `E2E ${label}`,
    city: 'Stockholm',
    age: 30,
  });
  RUN_USER_IDS.push(account.id);
  return account;
}

async function main(): Promise<void> {
  const checks: string[] = [];
  const check = (name: string) => {
    checks.push(name);
    console.log(`  ✓ ${name}`);
  };

  console.log(`\n▶ Two-account end-to-end flow against ${ORIGIN}\n`);

  // ---------------------------------------------------------------- public --
  const health = await fetch(`${ORIGIN}/api/health`).catch(() => null);
  assert.equal(health?.status, 200, `API not reachable at ${ORIGIN}`);

  // Remove accounts from earlier runs before discovery checks. Otherwise a
  // developer's local database slowly fills with "E2E alice" neighbours. Only
  // the reserved example.test domain is touched. Event.host and conversation
  // participants are RESTRICT, so fixture content is removed first; a plain
  // user delete would (correctly) be rejected while those rows exist.
  const leftoverUsers = await prisma.user.findMany({
    where: { email: { endsWith: '@example.test' } },
    select: { id: true },
  });
  const removedLeftovers = await deleteTestUsers(
    prisma,
    leftoverUsers.map((user) => user.id)
  );
  if (removedLeftovers > 0) {
    console.log(`  Removed ${removedLeftovers} leftovers from an earlier run.`);
  }
  // A run interrupted after soft deletion leaves a tombstone whose email is
  // null, so the address selector above cannot remove its hosted fixtures.
  // Every E2E event uses the reserved `E2E ` title; remove those rows when the
  // host is a test account or an anonymised tombstone.
  await prisma.event.deleteMany({
    where: {
      title: { startsWith: 'E2E ' },
      OR: [
        { host: { email: { endsWith: '@example.test' } } },
        { host: { deletedAt: { not: null } } },
      ],
    },
  });
  await checkLegacyEventBackfill();
  check('the legacy event-time backfill parses 24h and 12h values in Stockholm time');

  // Static guard, independent of whether this database currently holds the demo
  // seed: every event the seed creates must be flagged, otherwise a sample row
  // would reach a visitor indistinguishable from real content.
  const seedSource = readFileSync(path.join(process.cwd(), 'src/seed/seed.ts'), 'utf8');
  // Profiles also carry isDemo now, so count the flag inside each event block.
  const seededEventBlocks =
    seedSource.match(/prisma\.event\.create\(\{[\s\S]*?\n  \}\);/g) || [];
  const seededCreates = seededEventBlocks.length;
  const seededFlags = seededEventBlocks.filter((block) => block.includes('isDemo: true')).length;
  assert.ok(seededCreates > 0, 'the seed must create at least one event');
  assert.equal(
    seededFlags,
    seededCreates,
    'every event created by the seed must carry isDemo: true'
  );
  check(`the demo seed flags all ${seededCreates} events it creates`);

  const guestEvents = await call('/events?limit=5');
  assert.equal(guestEvents.status, 200);
  assert.equal(guestEvents.json?.success, true);
  assert.ok(
    Array.isArray(guestEvents.json.data),
    'the public event feed must answer with an array of database rows'
  );
  assert.equal(
    guestEvents.json.data.every((event: Json) => event.isGoing === false),
    true,
    'a guest must never be told they are going to an event'
  );
  assert.equal(
    guestEvents.json.data.every((event: Json) => typeof event.isDemo === 'boolean'),
    true,
    'every row must say whether it is seeded sample content'
  );
  check('guest event feed serves database rows with isGoing=false and an explicit isDemo flag');

  // ------------------------------------------------------------------- 401 --
  const noToken = await call('/users/me');
  assert.equal(noToken.status, 401);
  const badToken = await call('/users/me', { token: 'not.a.jwt' });
  assert.equal(badToken.status, 401);
  const badTokenOnPublicFeed = await call('/events?limit=1', { token: 'not.a.jwt' });
  assert.equal(badTokenOnPublicFeed.status, 401, 'a stale token must refresh, not become a guest');
  const badInvites = await call('/invites?type=received', { token: 'not.a.jwt' });
  assert.equal(badInvites.status, 401);
  check('protected routes answer 401 for missing and invalid tokens');

  // ------------------------------------------------------- register + login --
  const registrationRequestedAt = Date.now();
  const alice = await register('alice');
  const bob = await register('bob');
  const carol = await register('carol');
  check(`registered ${alice.name}, ${bob.name} and ${carol.name}`);

  const duplicate = await call('/auth/register', {
    method: 'POST',
    body: {
      email: alice.email,
      password: alice.password,
      name: alice.name,
      age: 30,
      acceptGuidelines: true,
    },
  });
  assert.equal(duplicate.status, 409);
  check('a duplicate email is rejected with 409, not a 500');

  const wrongPassword = await call('/auth/login', {
    method: 'POST',
    body: { email: alice.email, password: 'wrong-password' },
  });
  assert.equal(wrongPassword.status, 401);

  const login = await call('/auth/login', {
    method: 'POST',
    body: { email: alice.email, password: alice.password },
  });
  assert.equal(login.status, 200);
  assert.equal(login.json.data.user.id, alice.id);
  alice.token = login.json.data.token;
  alice.refreshToken = login.json.data.refreshToken;
  check('login issues a fresh token for the same account');

  // Refresh tokens rotate: the client gets a new one and the old one dies.
  const refreshed = await call('/auth/refresh', {
    method: 'POST',
    body: { refreshToken: alice.refreshToken },
  });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  const previousRefresh = alice.refreshToken;
  alice.token = refreshed.json.data.token;
  alice.refreshToken = refreshed.json.data.refreshToken;
  const reusedRefresh = await call('/auth/refresh', {
    method: 'POST',
    body: { refreshToken: previousRefresh },
  });
  assert.equal(reusedRefresh.status, 401, 'a used refresh token must not work twice');
  check('refresh tokens rotate and an already-used token is rejected');

  // Two browser tabs can send the same refresh token at the same moment. One
  // request performs the rotation; the others must receive the *same* token
  // from the short grace window, so the shared cookie jar cannot end up with a
  // stale value. The update is conditional on the presented hash, not just the
  // row id.
  const raceSession = await createSession(alice.id);
  const raceResults = await Promise.all(
    // The race test opts into the cookie path's grace explicitly; the HTTP
    // body-token refresh above stays strict.
    Array.from({ length: 6 }, () =>
      rotateSession(raceSession.refreshToken, undefined, 30_000)
    )
  );
  assert.equal(
    raceResults.filter(Boolean).length,
    6,
    'every concurrent request inside grace must receive a usable token'
  );
  const raceTokens = new Set(
    raceResults.map((result) =>
      result && 'refreshToken' in result ? result.refreshToken : null
    )
  );
  assert.equal(
    raceTokens.size,
    1,
    'concurrent requests must receive the identical token, not a second rotation'
  );
  await revokeSessionById(raceSession.sessionId);
  check('refresh tokens rotate atomically and concurrent tabs share one token');

  const me = await call('/users/me', { token: alice.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.data.id, alice.id);
  assert.equal(me.json.data.password, undefined, 'the password hash must never be serialized');
  assert.equal(me.json.data.isVerified, false, 'a new account must not start verified');
  assert.ok(me.json.data.guidelinesAcceptedAt, 'registration must record guidelines acceptance');
  assert.ok(me.json.data.guidelinesVersion, 'registration must store the accepted version');
  check('/users/me returns the profile, guidelines acceptance and never the password hash');
  check('registration creates an unverified profile (no invented badge)');

  // --------------------------------------------------------- email verify --
  const resend = await call('/auth/resend-verification', {
    method: 'POST',
    token: alice.token,
    body: { lang: 'en' },
  });
  assert.equal(resend.status, 200, JSON.stringify(resend.json));
  // The resend is inside the verification cooldown, so it reports success but
  // leaves the registration link in place instead of queueing another email.
  const verifyToken = await latestOutboxToken(registrationRequestedAt, 'auth_verify', alice.email);
  const verified = await call('/auth/verify-email', {
    method: 'POST',
    body: { token: verifyToken },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.json));
  const meVerified = await call('/users/me', { token: alice.token });
  assert.equal(meVerified.json.data.isVerified, true);
  check('the emailed verification link flips isVerified, and a new account starts false');

  // ------------------------------------------------------ event ownership ---
  // The seed is demo-only and off by default, so this run creates the event it
  // needs (and checks the create path) instead of depending on sample rows.
  const createdEvent = await call('/events', {
    method: 'POST',
    token: alice.token,
    body: {
      title: `E2E gathering ${RUN_ID}`,
      category: 'FIKA',
      startsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
      endsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000).toISOString(),
      city: 'Stockholm',
      venue: 'Drop Coffee, Stockholm',
      imageUrl:
        'https://images.unsplash.com/photo-1495474472287-4d71bcdd2085?auto=format&fit=crop&w=800&q=80',
      description: 'Created by the end-to-end run to exercise the real data path.',
    },
  });
  assert.equal(createdEvent.status, 201, `create event -> ${createdEvent.status} ${JSON.stringify(createdEvent.json)}`);
  const eventId: string = createdEvent.json.data.id;

  const publicFeed = await call(`/events?limit=100&_=${Date.now()}`);
  const listedEvent = publicFeed.json.data.find((event: Json) => event.id === eventId);
  assert.ok(listedEvent, 'a freshly created event must reach the public feed');
  assert.equal(listedEvent.isDemo, false, 'user-created content must never be labelled demo data');
  assert.equal(typeof listedEvent.startsAt, 'string', 'the API must expose the real instant');
  check('a freshly created event reaches the public feed marked as real content');

  const guestDetail = await call(`/events/${eventId}`);
  assert.equal(guestDetail.status, 200);
  assert.equal(guestDetail.json.data.attendees, undefined, 'guests must not receive attendee profiles');
  assert.equal(guestDetail.json.data.attendeeAvatars, undefined);
  check('a guest event detail exposes no attendee profiles');

  // A past gathering is not "something to attend": it is hidden from the
  // upcoming feed and only listed in the explicit archive.
  const pastEvent = await prisma.event.create({
    data: {
      title: `E2E past gathering ${RUN_ID}`,
      category: 'FIKA',
      startsAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
      city: 'Stockholm',
      venue: 'Past venue',
      imageUrl: '/assets/images/avatar-placeholder.svg',
      description: 'Created by the e2e suite to prove the archive filter.',
      hostId: alice.id
    },
    select: { id: true }
  });
  const upcomingFeed = await call(`/events?limit=100&_=${Date.now()}`);
  assert.equal(
    upcomingFeed.json.data.some((event: Json) => event.id === pastEvent.id),
    false,
    'a past event leaked into the upcoming feed'
  );
  const archive = await call(`/events?scope=past&limit=100&_=${Date.now()}`);
  assert.equal(
    archive.json.data.some((event: Json) => event.id === pastEvent.id),
    true,
    'the archive must contain the past event'
  );
  // The archive is history: it must not accept a new RSVP that would claim
  // someone is attending something that already happened.
  const archivedRsvp = await call(`/events/${pastEvent.id}/rsvp`, {
    method: 'POST',
    token: alice.token
  });
  assert.equal(archivedRsvp.status, 409, 'a past event accepted an RSVP');

  // An event that is running right now can still be attended, so it stays in
  // the upcoming feed until it ends instead of being filed as archive.
  const ongoing = await prisma.event.create({
    data: {
      title: `E2E ongoing gathering ${RUN_ID}`,
      category: 'FIKA',
      startsAt: new Date(Date.now() - 60 * 60 * 1000),
      endsAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      city: 'Stockholm',
      venue: 'Ongoing venue',
      imageUrl: '/assets/images/avatar-placeholder.svg',
      description: 'Created by the e2e suite to prove the in-progress rule.',
      hostId: alice.id
    },
    select: { id: true }
  });
  const upcomingWithOngoing = await call(`/events?limit=100&_=${Date.now()}`);
  assert.equal(
    upcomingWithOngoing.json.data.some((event: Json) => event.id === ongoing.id),
    true,
    'an event that has not ended yet must stay in the upcoming feed'
  );
  const archiveWithOngoing = await call(`/events?scope=past&limit=100&_=${Date.now()}`);
  assert.equal(
    archiveWithOngoing.json.data.some((event: Json) => event.id === ongoing.id),
    false,
    'an ongoing event must not be filed as archive'
  );
  const ongoingRsvp = await call(`/events/${ongoing.id}/rsvp`, {
    method: 'POST',
    token: alice.token
  });
  assert.equal(ongoingRsvp.status, 200, 'an ongoing event must still accept an RSVP');

  // Scope and search each need their own OR. As sibling keys one overwrote the
  // other, so an archive search could resurface upcoming events.
  const filteredArchive = await call(`/events?scope=past&q=E2E&limit=100&_=${Date.now()}`);
  assert.equal(
    filteredArchive.json.data.some((event: Json) => event.id === ongoing.id),
    false,
    'a search in the archive returned an upcoming event'
  );
  const filteredUpcoming = await call(`/events?q=E2E&limit=100&_=${Date.now()}`);
  assert.equal(
    filteredUpcoming.json.data.some((event: Json) => event.id === pastEvent.id),
    false,
    'a search in the upcoming feed returned an ended event'
  );

  await prisma.event.deleteMany({ where: { id: { in: [pastEvent.id, ongoing.id] } } });
  check(
    'the archive holds ended events only: past RSVPs are refused and ongoing events stay upcoming'
  );

  // The seed writes fixed ids (`event_*`). Whenever those rows are present they
  // must carry the demo flag, so a seed that forgot it fails here instead of
  // presenting invented gatherings as real ones.
  const seededRows = publicFeed.json.data.filter(
    (event: Json) => typeof event.id === 'string' && event.id.startsWith('event_')
  );
  if (seededRows.length > 0) {
    assert.equal(
      seededRows.every((event: Json) => event.isDemo === true),
      true,
      'every seeded sample event must be flagged as demo data'
    );
    check(`seeded sample rows (${seededRows.length}) are flagged as demo data`);
  }

  // ----------------------------------------------------- nearby discovery --
  const nearby = await call('/users/nearby?limit=50', { token: alice.token });
  assert.equal(nearby.status, 200);
  const nearbyIds: string[] = (nearby.json?.data || []).map((user: Json) => user.id);
  assert.ok(nearbyIds.includes(bob.id), 'a new Stockholm account must appear in nearby discovery');
  assert.ok(!nearbyIds.includes(alice.id), 'discovery must exclude the viewer');
  const partialOrigin = await call('/users/nearby?lat=0&limit=50', { token: alice.token });
  assert.ok(
    (partialOrigin.json?.data || []).some((user: Json) => user.id === bob.id),
    'one supplied coordinate must not replace the stored origin with an invented point'
  );
  check('nearby discovery finds the other account, excludes the viewer and rejects a partial origin');

  // Private mode is enforced by id too, not only by the discovery lists.
  const privateOn = await call('/users/me', {
    method: 'PUT',
    token: bob.token,
    body: { isPrivateMode: true },
  });
  assert.equal(privateOn.status, 200, JSON.stringify(privateOn.json));
  const hiddenProfile = await call(`/users/${bob.id}`, { token: carol.token });
  assert.equal(hiddenProfile.status, 404, 'a private profile must not be readable by id');
  const privateOff = await call('/users/me', {
    method: 'PUT',
    token: bob.token,
    body: { isPrivateMode: false },
  });
  assert.equal(privateOff.status, 200);
  const visibleAgain = await call(`/users/${bob.id}`, { token: carol.token });
  assert.equal(visibleAgain.status, 200);
  check('private mode hides the profile by id, not only from discovery');

  // Opting out must cancel mail that is already queued, not only stop future
  // scans. A member-facing notice and a reminder use different kinds.
  const optOutReminderKey = `event-reminder:optout:${bob.id}:${Date.now()}`;
  const optOutNoticeKey = `event-updated:optout:${bob.id}:${Date.now()}`;
  await prisma.emailOutbox.createMany({
    data: [
      {
        to: bob.email,
        subject: 'Queued reminder after opt-out',
        text: 'Must not be sent.',
        kind: 'event_reminder',
        dedupeKey: optOutReminderKey,
        status: 'PENDING',
      },
      {
        to: bob.email,
        subject: 'Queued notice after opt-out',
        text: 'Must not be sent.',
        kind: 'event_updated',
        dedupeKey: optOutNoticeKey,
        status: 'PENDING',
      },
    ],
  });
  const optedOut = await call('/users/me', {
    method: 'PUT',
    token: bob.token,
    body: { emailNotifications: false },
  });
  assert.equal(optedOut.status, 200, JSON.stringify(optedOut.json));
  assert.equal(
    await prisma.emailOutbox.findUnique({ where: { dedupeKey: optOutReminderKey } }),
    null,
    'a queued reminder survived an email opt-out'
  );
  assert.equal(
    await prisma.emailOutbox.findUnique({ where: { dedupeKey: optOutNoticeKey } }),
    null,
    'a queued lifecycle notice survived an email opt-out'
  );
  const optedIn = await call('/users/me', {
    method: 'PUT',
    token: bob.token,
    body: { emailNotifications: true },
  });
  assert.equal(optedIn.status, 200);
  check('opting out of email cancels already-queued reminders and lifecycle notices');

  // ---------------------------------------------------------------- RSVP --
  // The host is the first attendee of their own event, so the first toggle takes
  // them off it and the second one puts them back.
  const leaveOwnEvent = await call(`/events/${eventId}/rsvp`, { method: 'POST', token: alice.token });
  assert.equal(leaveOwnEvent.status, 200);
  assert.equal(leaveOwnEvent.json.data.isGoing, false, 'a host starts out attending their own event');

  const join = await call(`/events/${eventId}/rsvp`, { method: 'POST', token: alice.token });
  assert.equal(join.status, 200);
  assert.equal(join.json.data.isGoing, true);

  // The DB accumulates events across runs, so read enough rows for the new one.
  const feedAfterJoin = await call('/events?limit=50', { token: alice.token });
  const joinedEvent = feedAfterJoin.json.data.find((event: Json) => event.id === eventId);
  assert.equal(joinedEvent.isGoing, true, 'the viewer RSVP must be reflected in the feed');

  const guestStillFalse = await call(`/events?limit=50&_=${Date.now()}`);
  assert.equal(
    guestStillFalse.json.data.find((event: Json) => event.id === eventId).isGoing,
    false,
    'the same feed must stay false for a guest'
  );

  const leave = await call(`/events/${eventId}/rsvp`, { method: 'POST', token: alice.token });
  assert.equal(leave.json.data.isGoing, false);
  const rejoin = await call(`/events/${eventId}/rsvp`, { method: 'POST', token: alice.token });
  assert.equal(rejoin.json.data.isGoing, true);
  check('RSVP toggles persist and are scoped to the signed-in viewer');

  // Only the host or an attendee may invite for an event, so Bob joins before
  // he sends the invitation (the old test skipped this rule entirely).
  const bobJoin = await call(`/events/${eventId}/rsvp`, { method: 'POST', token: bob.token });
  assert.equal(bobJoin.status, 200);
  assert.equal(bobJoin.json.data.isGoing, true);

  const hostDetail = await call(`/events/${eventId}`, { token: alice.token });
  assert.equal(hostDetail.status, 200);
  assert.equal(hostDetail.json.data.isHost, true);
  assert.ok(
    hostDetail.json.data.attendees.some((attendee: Json) => attendee.id === bob.id),
    'the host must receive the guest list'
  );
  const guestAttendeeLeak = await call(`/events/${eventId}`);
  assert.equal(guestAttendeeLeak.json.data.attendees, undefined);
  check('the host sees the guest list; a guest still sees no attendee profiles');

  // ------------------------------------------------- event lifecycle --------
  const lifecycle = await call('/events', {
    method: 'POST',
    token: alice.token,
    body: {
      title: `E2E lifecycle ${RUN_ID}`,
      category: 'FIKA',
      startsAt: new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString(),
      endsAt: new Date(Date.now() + 4 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000).toISOString(),
      city: 'Stockholm',
      venue: 'Original venue',
      spotsLeft: 12,
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'Lifecycle fixture: edit, notify, cancel, archive.',
    },
  });
  assert.equal(lifecycle.status, 201, JSON.stringify(lifecycle.json));
  const lifecycleId: string = lifecycle.json.data.id;
  const lifecycleDetail = await call(`/events/${lifecycleId}`, { token: alice.token });
  assert.equal(lifecycleDetail.json.data.spotsLeft, 12, 'capacity was not persisted on create');
  const staleReminderKey = `event-reminder:${lifecycleId}:${bob.id}:${Date.now()}`;
  await prisma.emailOutbox.create({
    data: {
      to: bob.email,
      subject: 'Stale reminder fixture',
      text: 'This must be removed when the event changes.',
      kind: 'event_reminder',
      dedupeKey: staleReminderKey,
      status: 'PENDING',
    },
  });
  const bobLifecycleRsvp = await call(`/events/${lifecycleId}/rsvp`, {
    method: 'POST',
    token: bob.token,
  });
  assert.equal(bobLifecycleRsvp.status, 200);

  const foreignEdit = await call(`/events/${lifecycleId}`, {
    method: 'PATCH',
    token: bob.token,
    body: { venue: 'Hijacked venue' },
  });
  assert.equal(foreignEdit.status, 403, 'a non-host edited the event');

  const edited = await call(`/events/${lifecycleId}`, {
    method: 'PATCH',
    token: alice.token,
    body: {
      venue: 'Updated venue',
      description: 'The host corrected the venue.',
      spotsLeft: 2,
    },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.data.venue, 'Updated venue');
  assert.equal(edited.json.data.spotsLeft, 2, 'the host could not change capacity');
  assert.equal(
    await prisma.emailOutbox.findUnique({ where: { dedupeKey: staleReminderKey } }),
    null,
    'a queued reminder survived a material event change'
  );
  const fullJoin = await call(`/events/${lifecycleId}/rsvp`, {
    method: 'POST',
    token: carol.token,
  });
  assert.equal(fullJoin.status, 409, 'a full event still accepted another attendee');

  const bobNotices = await call('/notifications', { token: bob.token });
  assert.ok(
    bobNotices.json.data.some(
      (notice: Json) => notice.type === 'EVENT_UPDATED' && notice.data.eventId === lifecycleId
    ),
    'an attendee must receive the material-change notification'
  );

  const foreignCancel = await call(`/events/${lifecycleId}`, {
    method: 'DELETE',
    token: bob.token,
  });
  assert.equal(foreignCancel.status, 403, 'a non-host cancelled the event');

  // Acceptance is idempotent even after the event later changes state.
  const acceptedLifecycleInvite = await call('/invites', {
    method: 'POST',
    token: bob.token,
    body: { recipientId: alice.id, type: 'EVENT', eventId: lifecycleId },
  });
  assert.equal(acceptedLifecycleInvite.status, 201, JSON.stringify(acceptedLifecycleInvite.json));
  const acceptedLifecycleAccept = await call(
    `/invites/${acceptedLifecycleInvite.json.data.id}/accept`,
    { method: 'PATCH', token: alice.token }
  );
  assert.equal(acceptedLifecycleAccept.status, 200, JSON.stringify(acceptedLifecycleAccept.json));

  // A pending invitation must not become acceptable after the host cancels.
  const doomedInvite = await call('/invites', {
    method: 'POST',
    token: bob.token,
    body: { recipientId: carol.id, type: 'EVENT', eventId: lifecycleId },
  });
  assert.equal(doomedInvite.status, 201, JSON.stringify(doomedInvite.json));

  // Two DELETE requests can arrive together (double click, retry). The
  // conditional cancellation must notify the guest exactly once.
  const [cancelOne, cancelTwo] = await Promise.all([
    call(`/events/${lifecycleId}`, { method: 'DELETE', token: alice.token }),
    call(`/events/${lifecycleId}`, { method: 'DELETE', token: alice.token }),
  ]);
  assert.equal(cancelOne.status, 200, JSON.stringify(cancelOne.json));
  assert.equal(cancelTwo.status, 200, JSON.stringify(cancelTwo.json));
  const cancelled = cancelOne.json.data.cancelledAt ? cancelOne : cancelTwo;
  assert.ok(cancelled.json.data.cancelledAt, 'a concurrent cancellation must persist the state');
  assert.equal(
    await prisma.notification.count({
      where: { userId: bob.id, type: 'EVENT_CANCELLED', data: { contains: lifecycleId } },
    }),
    1,
    'concurrent cancellation notified the guest more than once'
  );
  assert.equal(
    await prisma.emailOutbox.count({
      where: { kind: 'event_cancelled', dedupeKey: { contains: lifecycleId } },
    }),
    1,
    'concurrent cancellation queued more than one cancellation email'
  );
  const cancelledDetail = await call(`/events/${lifecycleId}`);
  assert.equal(cancelledDetail.status, 200);
  assert.ok(cancelledDetail.json.data.cancelledAt, 'the cancelled event must keep its status');
  const cancelledRsvp = await call(`/events/${lifecycleId}/rsvp`, {
    method: 'POST',
    token: bob.token,
  });
  assert.equal(cancelledRsvp.status, 409, 'a cancelled event still accepted a join');
  const cancelledInviteAccept = await call(`/invites/${doomedInvite.json.data.id}/accept`, {
    method: 'PATCH',
    token: carol.token,
  });
  assert.equal(
    cancelledInviteAccept.status,
    409,
    'an invitation to a cancelled event could still be accepted'
  );
  const acceptedRetry = await call(`/invites/${acceptedLifecycleInvite.json.data.id}/accept`, {
    method: 'PATCH',
    token: alice.token,
  });
  assert.equal(acceptedRetry.status, 200, 'an already-accepted invitation lost idempotency');
  assert.equal(
    acceptedRetry.json.data.conversationId,
    acceptedLifecycleAccept.json.data.conversationId
  );
  // Event deletion keeps the invite with a null event (SetNull); remove this
  // fixture pending row so it cannot block the later pair invitation test.
  await prisma.invite.deleteMany({ where: { id: doomedInvite.json.data.id } });
  const cancelledFeed = await call(`/events?limit=100&_=${Date.now()}`);
  assert.ok(
    cancelledFeed.json.data.some((event: Json) => event.id === lifecycleId),
    'a cancelled upcoming event must stay visible with its status'
  );
  const ics = await fetch(`${BASE}/events/${lifecycleId}/calendar.ics`);
  assert.equal(ics.status, 200);
  assert.match(await ics.text(), /STATUS:CANCELLED/);
  const cancelledNotices = await call('/notifications', { token: bob.token });
  assert.ok(
    cancelledNotices.json.data.some(
      (notice: Json) => notice.type === 'EVENT_CANCELLED' && notice.data.eventId === lifecycleId
    ),
    'an attendee must receive the cancellation notification'
  );
  check('only the host edits/cancels; concurrent cancellation notifies once and blocks joins');
  await prisma.event.deleteMany({ where: { id: lifecycleId } });

  // The edit form always resends the current start. A gathering that has just
  // begun must still accept a venue/capacity correction; only a start that
  // actually moves has to be in the future.
  const liveEvent = await call('/events', {
    method: 'POST',
    token: alice.token,
    body: {
      title: `E2E live correction ${RUN_ID}`,
      category: 'FIKA',
      startsAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      endsAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      city: 'Stockholm',
      venue: 'Venue before start',
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'A live event still needs truthful edits.',
    },
  });
  assert.equal(liveEvent.status, 201, JSON.stringify(liveEvent.json));
  const liveEventId: string = liveEvent.json.data.id;
  // Deliberately include seconds: the web picker only has minutes, so the
  // edit form resends a truncated instant. The server must treat the same
  // minute as unchanged and preserve the stored seconds.
  const liveStart = new Date(Date.now() - 5 * 60 * 1000);
  liveStart.setSeconds(30, 0);
  const liveEnd = new Date(liveStart.getTime() + 60 * 60 * 1000);
  await prisma.event.update({
    where: { id: liveEventId },
    data: { startsAt: liveStart, endsAt: liveEnd },
  });
  const liveDetail = await call(`/events/${liveEventId}`, { token: alice.token });
  assert.equal(liveDetail.status, 200);
  const toPickerMinute = (iso: string) =>
    new Date(Math.floor(new Date(iso).getTime() / 60_000) * 60_000).toISOString();
  const liveEdit = await call(`/events/${liveEventId}`, {
    method: 'PATCH',
    token: alice.token,
    body: {
      venue: 'Venue corrected after start',
      startsAt: toPickerMinute(liveDetail.json.data.startsAt),
      endsAt: toPickerMinute(liveDetail.json.data.endsAt),
    },
  });
  assert.equal(liveEdit.status, 200, JSON.stringify(liveEdit.json));
  assert.equal(liveEdit.json.data.venue, 'Venue corrected after start');
  assert.equal(
    new Date(liveEdit.json.data.startsAt).getTime(),
    liveStart.getTime(),
    'resending a minute-truncated start moved the event instant'
  );
  assert.equal(
    new Date(liveEdit.json.data.endsAt).getTime(),
    liveEnd.getTime(),
    'resending a minute-truncated end moved the event instant'
  );
  check('a live event accepts a venue correction while resending its unchanged start');
  await prisma.event.deleteMany({ where: { id: liveEventId } });

  // ---------------------------------------------------- location truth --
  assert.equal(
    formatLocation('Södermalm Kulturhus, Stockholm', 'Stockholm', 'en'),
    'Södermalm Kulturhus, Stockholm',
    'a venue that already names its city must not get the city appended twice'
  );
  assert.equal(
    formatLocation('Södermalm Kulturhus', 'Stockholm', 'en'),
    'Södermalm Kulturhus, Stockholm'
  );
  // A row with an explicitly unknown city must not inherit a city anywhere in
  // the API, the calendar, or the rendered reminder mail. The API requires a
  // city for normal creation, so exercise the legacy/unknown row directly.
  const noCityEvent = await prisma.event.create({
    data: {
      title: `E2E no-city gathering ${RUN_ID}`,
      category: 'FIKA',
      startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      endsAt: new Date(Date.now() + 26 * 60 * 60 * 1000),
      city: '',
      venue: 'A real venue',
      imageUrl: '/assets/images/avatar-placeholder.svg',
      description: 'Created by the e2e suite to prove location truth.',
      hostId: alice.id,
      attendees: { create: { userId: bob.id } },
    },
    select: { id: true },
  });
  try {
    const noCityDetail = await call(`/events/${noCityEvent.id}`);
    assert.equal(noCityDetail.status, 200);
    assert.equal(noCityDetail.json.data.city, '', 'an unknown city was invented by the API');
    assert.equal(noCityDetail.json.data.venue, 'A real venue');
    assert.doesNotMatch(
      JSON.stringify(noCityDetail.json.data),
      /Around Stockholm/,
      'the event API invented a plan location'
    );
    const noCityIcs = await fetch(`${BASE}/events/${noCityEvent.id}/calendar.ics`);
    assert.equal(noCityIcs.status, 200);
    const icsBody = await noCityIcs.text();
    assert.match(icsBody, /LOCATION:A real venue/);
    assert.doesNotMatch(icsBody, /A real venue,\s*(?:\r?\n|$)/, 'ICS location has a dangling comma');

    await createDueEventReminders();
    const reminderRows = await prisma.emailOutbox.findMany({
      where: { dedupeKey: { startsWith: `event-reminder:${noCityEvent.id}:` } },
      select: { text: true },
    });
    assert.equal(reminderRows.length, 1, 'the no-city reminder was not queued');
    assert.match(reminderRows[0].text, /A real venue/);
    assert.doesNotMatch(
      reminderRows[0].text,
      /A real venue,\s*(?:\r?\n|$)/,
      'the reminder mail contains a dangling venue/city separator'
    );
    assert.doesNotMatch(reminderRows[0].text, /Around Stockholm/);
    check('no-city event API, ICS and reminder mail stay truthful');
  } finally {
    await prisma.emailOutbox.deleteMany({
      where: { dedupeKey: { startsWith: `event-reminder:${noCityEvent.id}:` } },
    });
    await prisma.event.deleteMany({ where: { id: noCityEvent.id } });
  }

  // -------------------------------------------------------- invite accept --
  const invite = await call('/invites', {
    method: 'POST',
    token: bob.token,
    body: { recipientId: alice.id, type: 'EVENT', eventId },
  });
  assert.equal(invite.status, 201, `send invite -> ${invite.status} ${JSON.stringify(invite.json)}`);
  const inviteId: string = invite.json.data.id;

  const duplicateInvite = await call('/invites', {
    method: 'POST',
    token: bob.token,
    body: { recipientId: alice.id, type: 'EVENT', eventId },
  });
  assert.equal(duplicateInvite.status, 409, 'a pair may only have one pending invitation');

  const selfInvite = await call('/invites', {
    method: 'POST',
    token: bob.token,
    body: { recipientId: bob.id, type: 'PLAN', planType: 'Fika' },
  });
  assert.equal(selfInvite.status, 400, 'a member invited themselves');

  await call('/users/me', {
    method: 'PUT',
    token: carol.token,
    body: { isPrivateMode: true },
  });
  const privateInvite = await call('/invites', {
    method: 'POST',
    token: bob.token,
    body: { recipientId: carol.id, type: 'PLAN', planType: 'Fika' },
  });
  assert.equal(privateInvite.status, 403, 'a private member received a stranger invitation');
  await call('/users/me', {
    method: 'PUT',
    token: carol.token,
    body: { isPrivateMode: false },
  });

  const outsiderInvite = await call('/invites', {
    method: 'POST',
    token: carol.token,
    body: { recipientId: bob.id, type: 'EVENT', eventId },
  });
  assert.equal(
    outsiderInvite.status,
    403,
    'someone unrelated to the event must not invite for it'
  );
  check('invite rules reject self, private recipients, duplicates and unrelated senders');

  const noLocationInvite = await call('/invites', {
    method: 'POST',
    token: bob.token,
    body: { recipientId: carol.id, type: 'PLAN', planType: 'Fika', planWhen: 'Next week' },
  });
  assert.equal(noLocationInvite.status, 201, JSON.stringify(noLocationInvite.json));
  assert.equal(noLocationInvite.json.data.planLocation, null);
  assert.doesNotMatch(
    JSON.stringify(noLocationInvite.json.data),
    /Around Stockholm/,
    'the invite API invented a plan location'
  );
  const noLocationMail = await prisma.emailOutbox.findUnique({
    where: { dedupeKey: `invite-received:${noLocationInvite.json.data.id}` },
    select: { text: true },
  });
  assert.ok(noLocationMail, 'the no-location invite mail was not queued');
  assert.doesNotMatch(noLocationMail.text, /Around Stockholm/);
  assert.match(
    noLocationMail.text,
    /مکان نامشخص|Plats ej angiven|Location not specified/,
    'the invite mail does not state that the location is unknown'
  );
  assert.doesNotMatch(
    noLocationMail.text,
    /Fika,\s*Next week,\s*(?:\r?\n|$)/,
    'the invite mail contains a dangling plan separator'
  );
  await prisma.emailOutbox.deleteMany({
    where: { dedupeKey: `invite-received:${noLocationInvite.json.data.id}` },
  });
  await prisma.notification.deleteMany({
    where: { type: 'INVITE_RECEIVED', data: { contains: noLocationInvite.json.data.id } },
  });
  await prisma.invite.deleteMany({ where: { id: noLocationInvite.json.data.id } });
  check('no-location invite API and mail stay truthful');

  const aliceInbox = await call('/invites?type=received', { token: alice.token });
  const received = aliceInbox.json.data.find((item: Json) => item.id === inviteId);
  assert.ok(received, 'the recipient must see the invitation');
  assert.equal(received.status, 'PENDING');

  const bobInbox = await call('/invites?type=received', { token: bob.token });
  assert.equal(
    bobInbox.json.data.some((item: Json) => item.id === inviteId),
    false,
    "the sender's received inbox must not contain their own invitation"
  );
  check('invitations land in the recipient inbox only');

  // Someone who is not the recipient must not be able to accept it.
  const stolenAccept = await call(`/invites/${inviteId}/accept`, {
    method: 'PATCH',
    token: carol.token,
  });
  assert.notEqual(stolenAccept.status, 200, 'a third account accepted a foreign invitation');
  check('a third account cannot accept another pair’s invitation');

  const accepted = await call(`/invites/${inviteId}/accept`, {
    method: 'PATCH',
    token: alice.token,
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  const conversationId: string = accepted.json.data.conversationId;
  assert.ok(conversationId);

  const aliceConversations = await call('/chat/conversations', { token: alice.token });
  assert.ok(
    aliceConversations.json.data.some((conv: Json) => conv.id === conversationId),
    'accepting must produce a thread in the recipient’s sidebar'
  );
  const bobConversations = await call('/chat/conversations', { token: bob.token });
  assert.ok(
    bobConversations.json.data.some((conv: Json) => conv.id === conversationId),
    'the inviter must see the same thread'
  );
  check('accepting the invitation opens one shared conversation');

  // A second, unrelated pair, so isolation can be checked against a thread that
  // really exists (and never against a guessed id).
  const otherInvite = await call('/invites', {
    method: 'POST',
    token: bob.token,
    body: {
      recipientId: carol.id,
      type: 'PLAN',
      planType: 'Coffee / Fika',
      planWhen: 'Next weekend',
      planLocation: 'Drop Coffee, Stockholm',
      planNote: 'E2E isolation thread',
    },
  });
  assert.equal(otherInvite.status, 201);
  const otherAccepted = await call(`/invites/${otherInvite.json.data.id}/accept`, {
    method: 'PATCH',
    token: carol.token,
  });
  assert.equal(otherAccepted.status, 200);
  const otherConversationId: string = otherAccepted.json.data.conversationId;
  assert.notEqual(otherConversationId, conversationId);

  const foreignRead = await call(`/chat/conversations/${otherConversationId}/messages`, {
    token: alice.token,
  });
  assert.equal(foreignRead.status, 403, 'a non-participant read a thread');
  const foreignWrite = await call(`/chat/conversations/${otherConversationId}/messages`, {
    method: 'POST',
    token: alice.token,
    body: { text: 'I should not be able to post here' },
  });
  assert.equal(foreignWrite.status, 403, 'a non-participant wrote to a thread');
  check('conversation history and writes are isolated per participant');

  // ------------------------------------------------------- safety gate ------
  const block = await call(`/users/${carol.id}/block`, {
    method: 'POST',
    token: bob.token,
  });
  assert.equal(block.status, 201, JSON.stringify(block.json));
  const blockedProfileForBlocker = await call(`/users/${carol.id}`, { token: bob.token });
  assert.equal(blockedProfileForBlocker.status, 200);
  assert.equal(blockedProfileForBlocker.json.data.isBlockedByMe, true);
  const blockedProfileForBlocked = await call(`/users/${bob.id}`, { token: carol.token });
  assert.equal(blockedProfileForBlocked.status, 404, 'the blocked member could still read the profile');
  const blockedWrite = await call(`/chat/conversations/${otherConversationId}/messages`, {
    method: 'POST',
    token: carol.token,
    body: { text: 'Blocked message' },
  });
  assert.equal(blockedWrite.status, 403, 'a blocked pair could still message');
  const blockedSharedRsvp = await call(`/events/${eventId}/rsvp`, {
    method: 'POST',
    token: carol.token,
  });
  assert.equal(blockedSharedRsvp.status, 403, 'a blocked pair could still attend the same event');
  const unblock = await call(`/users/${carol.id}/block`, {
    method: 'DELETE',
    token: bob.token,
  });
  assert.equal(unblock.status, 200);

  // The public calendar link must not bypass a block on the host.
  const blockHost = await call(`/users/${alice.id}/block`, {
    method: 'POST',
    token: bob.token,
  });
  assert.equal(blockHost.status, 201, JSON.stringify(blockHost.json));
  const blockedIcs = await fetch(`${BASE}/events/${eventId}/calendar.ics`, {
    headers: { Authorization: `Bearer ${bob.token}` },
  });
  assert.equal(blockedIcs.status, 404, 'a blocked pair still read the host event calendar');
  const unblockHost = await call(`/users/${alice.id}/block`, {
    method: 'DELETE',
    token: bob.token,
  });
  assert.equal(unblockHost.status, 200);

  const profileReport = await call('/reports', {
    method: 'POST',
    token: bob.token,
    body: {
      targetType: 'PROFILE',
      targetId: carol.id,
      reason: 'HARASSMENT',
      details: 'E2E report queue check.',
    },
  });
  assert.equal(profileReport.status, 201, JSON.stringify(profileReport.json));
  assert.equal(profileReport.json.data.status, 'PENDING');
  const reportUnblockedMessage = await call(`/chat/conversations/${otherConversationId}/messages`, {
    method: 'POST',
    token: bob.token,
    body: { text: 'Reportable E2E message' },
  });
  assert.equal(reportUnblockedMessage.status, 201);
  const messageReport = await call('/reports', {
    method: 'POST',
    token: carol.token,
    body: {
      targetType: 'MESSAGE',
      targetId: reportUnblockedMessage.json.data.id,
      reason: 'SPAM',
    },
  });
  assert.equal(messageReport.status, 201, JSON.stringify(messageReport.json));
  check('blocking hides the pair and stops messaging; reports enter the moderation queue');

  // -------------------------------------------------------------- chat ------
  const clientMessageId = `e2e-${RUN_ID}-1`;
  const firstMessage = await call(`/chat/conversations/${conversationId}/messages`, {
    method: 'POST',
    token: alice.token,
    body: { text: 'Hej Bob! E2E message one.', clientMessageId },
  });
  assert.equal(firstMessage.status, 201);

  const retried = await call(`/chat/conversations/${conversationId}/messages`, {
    method: 'POST',
    token: alice.token,
    body: { text: 'Hej Bob! E2E message one.', clientMessageId },
  });
  assert.equal(retried.status, 200);
  assert.equal(retried.json.data.id, firstMessage.json.data.id, 'retry created a second message');

  const bobHistory = await call(`/chat/conversations/${conversationId}/messages`, {
    token: bob.token,
  });
  assert.equal(bobHistory.status, 200);
  assert.ok(
    bobHistory.json.data.messages.some((message: Json) => message.id === firstMessage.json.data.id),
    'the other participant must see the message'
  );

  const reply = await call(`/chat/conversations/${conversationId}/messages`, {
    method: 'POST',
    token: bob.token,
    body: { text: 'Hej Alice! E2E reply.', clientMessageId: `e2e-${RUN_ID}-2` },
  });
  assert.equal(reply.status, 201);

  const aliceHistory = await call(`/chat/conversations/${conversationId}/messages`, {
    token: alice.token,
  });
  assert.ok(
    aliceHistory.json.data.messages.some((message: Json) => message.text === 'Hej Alice! E2E reply.'),
    'the reply must be in the sender-side history'
  );
  check('messages travel both ways and idempotent retries never duplicate');

  // ---------------------------------------------------- realtime + reconnect --
  let socket = await connectSocket(bob.token);
  const liveMessages: Json[] = [];
  socket.on('receive_message', (message: Json) => liveMessages.push(message));
  socket.emit('join_conversation', conversationId);

  const liveOne = `e2e-${RUN_ID}-live-1`;
  await call(`/chat/conversations/${conversationId}/messages`, {
    method: 'POST',
    token: alice.token,
    body: { text: 'Live message before the drop.', clientMessageId: liveOne },
  });
  await waitFor('the first realtime message', () =>
    liveMessages.some((m) => m.text === 'Live message before the drop.')
  );
  check('a joined socket receives a message sent over REST');

  await disconnectSocket(socket);

  // ------------------------------------------------------ password reset ---
  const carolRefreshBefore = carol.refreshToken;
  const carolAccessBeforeReset = carol.token;
  const resetRequestedAt = Date.now();
  const forgot = await call('/auth/forgot-password', {
    method: 'POST',
    body: { email: carol.email, lang: 'sv' },
  });
  assert.equal(forgot.status, 200, JSON.stringify(forgot.json));

  const resetToken = await latestOutboxToken(resetRequestedAt, 'auth_reset', carol.email);
  const newPassword = 'E2e-new-passw0rd!';
  const reset = await call('/auth/reset-password', {
    method: 'POST',
    body: { token: resetToken, password: newPassword },
  });
  assert.equal(reset.status, 200, JSON.stringify(reset.json));

  const oldPasswordLogin = await call('/auth/login', {
    method: 'POST',
    body: { email: carol.email, password: carol.password },
  });
  assert.equal(oldPasswordLogin.status, 401, 'the old password survived a reset');

  const newPasswordLogin = await call('/auth/login', {
    method: 'POST',
    body: { email: carol.email, password: newPassword },
  });
  assert.equal(newPasswordLogin.status, 200, JSON.stringify(newPasswordLogin.json));
  carol.password = newPassword;
  carol.token = newPasswordLogin.json.data.token;
  carol.refreshToken = newPasswordLogin.json.data.refreshToken;

  const revokedRefresh = await call('/auth/refresh', {
    method: 'POST',
    body: { refreshToken: carolRefreshBefore },
  });
  assert.equal(revokedRefresh.status, 401, 'a reset must revoke the other sessions');
  const accessAfterReset = await call('/users/me', { token: carolAccessBeforeReset });
  assert.equal(accessAfterReset.status, 401, 'a reset must revoke access tokens immediately');
  check('a reset link is single-use, changes the password and revokes old sessions');

  // Logout is deliberately public: an expired access token must not prevent
  // revoking the refresh session, and the old access token dies with it.
  const frank = await register('frank');
  const loggedOut = await call('/auth/logout', {
    method: 'POST',
    body: { refreshToken: frank.refreshToken },
  });
  assert.equal(loggedOut.status, 200, JSON.stringify(loggedOut.json));
  const accessAfterLogout = await call('/users/me', { token: frank.token });
  assert.equal(accessAfterLogout.status, 401, 'logout must revoke the access token immediately');
  check('logout revokes the session without needing a live access token');

  // ------------------------------------------------ export + account delete --
  const erin = await register('erin');
  const exportResponse = await fetch(`${BASE}/users/me/export`, {
    headers: { authorization: `Bearer ${erin.token}`, accept: 'application/json' },
  });
  assert.equal(exportResponse.status, 200);
  assert.match(
    exportResponse.headers.get('content-disposition') || '',
    /attachment; filename="tillsamanas-export-/,
    'the export must download as a file'
  );
  const exported = await exportResponse.json();
  assert.equal(exported.account.id, erin.id);
  assert.equal(exported.account.password, undefined, 'the export must not contain the hash');

  // A shared thread must survive one side deleting their account. Erin sends
  // one message, Alice sends one; after deletion only Alice's side remains.
  const erinInvite = await call('/invites', {
    method: 'POST',
    token: erin.token,
    body: {
      recipientId: alice.id,
      type: 'PLAN',
      planType: 'Fika',
      planWhen: 'Next week',
      planLocation: 'Stockholm',
      planNote: 'Erin private note that must be scrubbed.',
    },
  });
  assert.equal(erinInvite.status, 201, JSON.stringify(erinInvite.json));
  const erinAccepted = await call(`/invites/${erinInvite.json.data.id}/accept`, {
    method: 'PATCH',
    token: alice.token,
  });
  assert.equal(erinAccepted.status, 200);
  const erinConversationId: string = erinAccepted.json.data.conversationId;
  const erinReport = await call('/reports', {
    method: 'POST',
    token: erin.token,
    body: {
      targetType: 'PROFILE',
      targetId: bob.id,
      reason: 'HARASSMENT',
      details: 'Erin-authored report details must be scrubbed.',
    },
  });
  assert.equal(erinReport.status, 201, JSON.stringify(erinReport.json));
  await call(`/chat/conversations/${erinConversationId}/messages`, {
    method: 'POST',
    token: erin.token,
    body: { text: 'Message from Erin that must disappear.' },
  });
  await call(`/chat/conversations/${erinConversationId}/messages`, {
    method: 'POST',
    token: alice.token,
    body: { text: 'Alice message that must remain.' },
  });

  const wrongDelete = await call('/users/me', {
    method: 'DELETE',
    token: erin.token,
    body: { password: 'not-the-password' },
  });
  assert.equal(wrongDelete.status, 403, 'deletion must require the password');

  const hostReview = await call('/users/me/host-review', {
    method: 'POST',
    token: erin.token,
    body: { note: 'I cannot receive email on this device.' },
  });
  assert.equal(hostReview.status, 202, JSON.stringify(hostReview.json));
  const duplicateReview = await call('/users/me/host-review', {
    method: 'POST',
    token: erin.token,
  });
  assert.equal(duplicateReview.status, 200, 'a pending review must be idempotent');
  const unverifiedHost = await call('/events', {
    method: 'POST',
    token: erin.token,
    body: {
      title: 'Unverified host must fail',
      category: 'FIKA',
      startsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
      city: 'Stockholm',
      venue: 'Test venue',
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'Hosting is gated until verification or manual review.',
    },
  });
  assert.equal(unverifiedHost.status, 403, 'an unverified host bypassed the gate');

  // Manual approval unlocks hosting. The upcoming event created here makes the
  // deletion regression cover a real attendee and a real queued reminder, not
  // just the account row.
  await prisma.user.update({ where: { id: erin.id }, data: { canHostOverride: true } });
  const erinHosted = await call('/events', {
    method: 'POST',
    token: erin.token,
    body: {
      title: `E2E erin hosted ${RUN_ID}`,
      category: 'FIKA',
      startsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
      endsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000).toISOString(),
      city: 'Stockholm',
      venue: 'Erin venue',
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'Hosted by a member who will delete their account.',
    },
  });
  assert.equal(erinHosted.status, 201, JSON.stringify(erinHosted.json));
  const erinHostedId: string = erinHosted.json.data.id;
  // A past event is the other half of the promise: leaving must not erase
  // history either. The host deletion only cancels *upcoming* events.
  const erinPastEvent = await prisma.event.create({
    data: {
      title: `E2E erin past ${RUN_ID}`,
      category: 'FIKA',
      startsAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
      city: 'Stockholm',
      venue: 'Erin past venue',
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'A past event hosted by a member who will delete their account.',
      hostId: erin.id,
    },
    select: { id: true },
  });
  const erinGuestRsvp = await call(`/events/${erinHostedId}/rsvp`, {
    method: 'POST',
    token: alice.token,
  });
  assert.equal(erinGuestRsvp.status, 200, JSON.stringify(erinGuestRsvp.json));
  const erinReminderKey = `event-reminder:${erinHostedId}:${alice.id}:${Date.now()}`;
  await prisma.emailOutbox.create({
    data: {
      to: alice.email,
      subject: 'Reminder for an event whose host will leave',
      text: 'This must be removed when the host deletes their account.',
      kind: 'event_reminder',
      dedupeKey: erinReminderKey,
      status: 'PENDING',
    },
  });

  assert.equal(
    await prisma.hostReviewRequest.count({ where: { userId: erin.id } }),
    1,
    'the deletion regression needs an existing host-review row'
  );
  assert.equal(
    (await prisma.report.findUnique({
      where: { id: erinReport.json.data.id },
      select: { details: true },
    }))?.details,
    'Erin-authored report details must be scrubbed.',
    'the deletion regression needs existing member-authored report details'
  );
  assert.ok(
    await prisma.emailOutbox.findUnique({
      where: { dedupeKey: `invite-accepted:${erinInvite.json.data.id}` },
    }),
    'the deletion regression needs an existing queued invitation mail'
  );
  assert.ok(
    await prisma.emailOutbox.findUnique({ where: { dedupeKey: erinReminderKey } }),
    'the deletion regression needs an existing queued reminder for the hosted event'
  );

  const deleteStartedAt = Date.now();
  const deleted = await call('/users/me', {
    method: 'DELETE',
    token: erin.token,
    body: { password: erin.password, lang: 'en' },
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  const receipt = await latestMailFor(deleteStartedAt, erin.email);
  assert.match(receipt, /account was deleted/i, 'deletion must send a receipt');

  const deletedLogin = await call('/auth/login', {
    method: 'POST',
    body: { email: erin.email, password: erin.password },
  });
  assert.equal(deletedLogin.status, 401, 'a deleted account still authenticated');
  const tombstone = await prisma.user.findUnique({
    where: { id: erin.id },
    select: { email: true, password: true, name: true, deletedAt: true, isPrivateMode: true },
  });
  assert.ok(tombstone?.deletedAt, 'deletion must leave an anonymous tombstone, not a hard delete');
  assert.equal(tombstone?.email, null, 'the erased account must not keep the email');
  assert.equal(tombstone?.password, null, 'the erased account must not keep the password hash');
  assert.equal(tombstone?.isPrivateMode, true, 'the erased profile must be private');
  const survivorThreads = await call('/chat/conversations', { token: alice.token });
  const survivorThread = survivorThreads.json.data.find(
    (conversation: Json) => conversation.id === erinConversationId
  );
  assert.ok(survivorThread, 'deleting one participant must not delete the shared conversation');
  assert.equal(survivorThread.participantDeleted, true);
  const survivorMessages = await call(`/chat/conversations/${erinConversationId}/messages`, {
    token: alice.token,
  });
  assert.equal(survivorMessages.status, 200);
  assert.equal(
    survivorMessages.json.data.messages.some((message: Json) =>
      message.text.includes('must disappear')
    ),
    false,
    'the deleted member’s messages must be removed'
  );
  assert.ok(
    survivorMessages.json.data.messages.some((message: Json) =>
      message.text.includes('must remain')
    ),
    'the surviving member’s messages must remain'
  );
  assert.equal(
    await prisma.hostReviewRequest.count({ where: { userId: erin.id } }),
    0,
    'the departing member’s host-review note survived erasure'
  );
  const scrubbedInvite = await prisma.invite.findUnique({
    where: { id: erinInvite.json.data.id },
    select: { planType: true, planWhen: true, planLocation: true, planNote: true },
  });
  assert.deepEqual(scrubbedInvite, {
    planType: null,
    planWhen: null,
    planLocation: null,
    planNote: null,
  });
  const scrubbedConversation = await prisma.chatConversation.findUnique({
    where: { id: erinConversationId },
    select: { contextTitle: true },
  });
  assert.equal(scrubbedConversation?.contextTitle, 'Conversation');
  const scrubbedReport = await prisma.report.findUnique({
    where: { id: erinReport.json.data.id },
    select: { details: true },
  });
  assert.equal(scrubbedReport?.details, null, 'member-authored report details survived erasure');

  const erasedHostEvent = await prisma.event.findUnique({
    where: { id: erinHostedId },
    select: { cancelledAt: true, hostId: true, title: true },
  });
  assert.ok(erasedHostEvent, 'a hosted event must survive the host’s soft delete');
  assert.ok(
    erasedHostEvent?.cancelledAt,
    'an upcoming event hosted by a departing member must be cancelled'
  );
  assert.equal(erasedHostEvent?.hostId, erin.id, 'the event must keep the tombstone host');
  const erasedPastEvent = await prisma.event.findUnique({
    where: { id: erinPastEvent.id },
    select: { hostId: true, cancelledAt: true },
  });
  assert.ok(erasedPastEvent, 'a past event must survive the host’s soft delete');
  assert.equal(erasedPastEvent?.hostId, erin.id, 'a past event must keep the tombstone host');
  assert.equal(
    erasedPastEvent?.cancelledAt,
    null,
    'a past event must not be rewritten as a cancellation'
  );
  assert.equal(
    await prisma.emailOutbox.findUnique({ where: { dedupeKey: erinReminderKey } }),
    null,
    'a queued reminder survived the host’s account deletion and cancellation'
  );
  const aliceCancelledNotice = await prisma.notification.findFirst({
    where: {
      userId: alice.id,
      type: 'EVENT_CANCELLED',
      data: { contains: erinHostedId },
    },
    select: { id: true },
  });
  assert.ok(aliceCancelledNotice, 'a guest was not told that the host’s event was cancelled');
  check('deleting a host cancels upcoming events, clears reminders and notifies guests');

  // Hard deletion is not the product path, but it must not be a data-loss
  // escape hatch either: the database-level RESTRICT constraints reject it
  // while the tombstone still owns a hosted event or a shared conversation.
  // This is the regression that used to be hidden behind ON DELETE CASCADE.
  let hardDeleteError = '';
  try {
    await prisma.user.delete({ where: { id: erin.id } });
  } catch (error) {
    hardDeleteError = (error as Error).message;
  }
  assert.match(
    hardDeleteError,
    /RESTRICT|foreign key|P2003/i,
    'the database must reject a hard delete that would erase an event or shared conversation'
  );
  const [hardDeleteEvent, hardDeletePastEvent, hardDeleteConversation, hardDeleteMessage] =
    await Promise.all([
      prisma.event.findUnique({ where: { id: erinHostedId }, select: { hostId: true } }),
      prisma.event.findUnique({ where: { id: erinPastEvent.id }, select: { hostId: true } }),
      prisma.chatConversation.findUnique({
        where: { id: erinConversationId },
        select: { id: true },
      }),
      prisma.message.findFirst({
        where: {
          conversationId: erinConversationId,
          senderId: alice.id,
          text: 'Alice message that must remain.',
        },
        select: { id: true },
      }),
    ]);
  assert.ok(hardDeleteEvent, 'a blocked hard delete still removed the hosted event');
  assert.ok(hardDeletePastEvent, 'a blocked hard delete still removed the past event');
  assert.ok(
    hardDeleteConversation,
    'a blocked hard delete still removed the shared conversation'
  );
  assert.ok(
    hardDeleteMessage,
    'a blocked hard delete still removed the other participant’s message'
  );
  check('a hard user delete is rejected by the database and leaves past/upcoming events, conversations and messages intact');

  // Erin owns both an event and a conversation, so PostgreSQL stops at the
  // event FK. Prove the conversation constraint independently with a member who
  // hosts no event: a cascade there would delete the other side of the thread.
  assert.equal(
    await prisma.event.count({ where: { hostId: carol.id } }),
    0,
    'the conversation-only regression needs a member with no hosted event'
  );
  let conversationDeleteMessage = '';
  try {
    await prisma.user.delete({ where: { id: carol.id } });
  } catch (error) {
    conversationDeleteMessage = (error as Error).message;
  }
  assert.match(
    conversationDeleteMessage,
    /RESTRICT|foreign key|P2003/i,
    'the database must reject a hard delete that would erase a shared conversation'
  );
  assert.match(
    conversationDeleteMessage,
    /ChatConversation_user[12]Id_fkey/,
    'the rejection must come from a conversation participant constraint'
  );
  const [carolThreadAfter, bobMessageAfter] = await Promise.all([
    prisma.chatConversation.findUnique({
      where: { id: otherConversationId },
      select: { id: true },
    }),
    prisma.message.findFirst({
      where: { conversationId: otherConversationId, senderId: bob.id },
      select: { id: true, text: true },
    }),
  ]);
  assert.ok(carolThreadAfter, 'the conversation was deleted by the rejected hard delete');
  assert.ok(
    bobMessageAfter,
    'the counterpart’s message was deleted by the rejected hard delete'
  );
  check('a hard delete of a conversation-only member is rejected by the conversation FK and preserves the thread');

  // Team alerts are queued to the moderation address, not the member's inbox,
  // so they need their own key-based cleanup.
  assert.equal(
    await prisma.emailOutbox.findUnique({
      where: { dedupeKey: `host-review:${hostReview.json.data.id}` },
    }),
    null,
    'the queued host-review alert with the erased note survived'
  );
  assert.equal(
    await prisma.emailOutbox.findUnique({
      where: { dedupeKey: `report:${erinReport.json.data.id}` },
    }),
    null,
    'the queued report alert with the erased details survived'
  );
  const aliceInviteNotice = await prisma.notification.findFirst({
    where: {
      userId: alice.id,
      type: 'INVITE_RECEIVED',
      data: { contains: erinInvite.json.data.id },
    },
    select: { data: true },
  });
  assert.equal(
    JSON.parse(aliceInviteNotice?.data || '{}').senderName,
    'Deleted member',
    'another member’s notification still contains the deleted name'
  );
  assert.equal(
    await prisma.emailOutbox.findUnique({
      where: { dedupeKey: `invite-accepted:${erinInvite.json.data.id}` },
    }),
    null,
    'queued invitation mail containing the deleted member survived erasure'
  );
  const writeToDeleted = await call(`/chat/conversations/${erinConversationId}/messages`, {
    method: 'POST',
    token: alice.token,
    body: { text: 'This must not be delivered.' },
  });
  assert.equal(writeToDeleted.status, 410, 'a deleted member could still receive messages');
  check('data export downloads, deletion anonymises the account and leaves a read-only tombstone');
  socket = await connectSocket(bob.token);
  const receivedAfterReconnect: Json[] = [];
  socket.on('receive_message', (message: Json) => receivedAfterReconnect.push(message));
  socket.emit('join_conversation', conversationId);

  await call(`/chat/conversations/${conversationId}/messages`, {
    method: 'POST',
    token: alice.token,
    body: { text: 'Live message after the reconnect.', clientMessageId: `e2e-${RUN_ID}-live-2` },
  });
  await waitFor('a realtime message after reconnecting', () =>
    receivedAfterReconnect.some((m) => m.text === 'Live message after the reconnect.')
  );
  check('reconnecting and re-joining the room restores realtime delivery');

  await disconnectSocket(socket);

  // A thread opened from a seeded sample event must stay labelled: the chat
  // header composes its title from the invite, so the flag has to travel too.
  if (seededRows.length > 0) {
    const dave = await register('dave');
    const demoJoin = await call(`/events/${seededRows[0].id}/rsvp`, {
      method: 'POST',
      token: dave.token,
    });
    assert.equal(demoJoin.status, 200, 'the invite sender must first attend the event');
    const demoInvite = await call('/invites', {
      method: 'POST',
      token: dave.token,
      body: { recipientId: alice.id, type: 'EVENT', eventId: seededRows[0].id },
    });
    assert.equal(demoInvite.status, 201);

    const demoAccepted = await call(`/invites/${demoInvite.json.data.id}/accept`, {
      method: 'PATCH',
      token: alice.token,
    });
    assert.equal(demoAccepted.status, 200);

    const thread = await call(
      `/chat/conversations/${demoAccepted.json.data.conversationId}/messages`,
      { token: alice.token }
    );
    assert.equal(thread.status, 200);
    assert.equal(
      thread.json.data.isDemo,
      true,
      'a conversation about a seeded sample event must be flagged as demo data'
    );
    check('a conversation opened from a seeded sample event stays flagged as demo');
  }

  // Remove this run's own accounts by id. Email cannot identify a soft-deleted
  // account (erasure nulls it), and a missed tombstone used to leave its hosted
  // event in the public feed. Because Event.host and conversations are
  // RESTRICT, remove those fixture rows explicitly before the accounts; a bare
  // user delete would (correctly) fail and leave the fixture behind.
  const cleanedUp = await deleteTestUsers(prisma, RUN_USER_IDS);
  console.log(`  Removed ${cleanedUp} accounts created by this run (and their content).`);

  console.log(`\n✓ All ${checks.length} end-to-end checks passed.`);
  console.log(`  Run id: ${RUN_ID} (accounts: e2e.${RUN_ID}.*@example.test)`);

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error('\n✗ End-to-end flow failed:\n');
  console.error(err);
  process.exit(1);
});
