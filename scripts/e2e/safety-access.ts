/**
 * Focused acceptance suite for Safety Ops + Event Access 3a.
 *
 *   cd backend && npm run test:safety
 *
 * Requires a running API against the configured database (same convention as
 * test:e2e). It creates reserved @example.test accounts and removes them, the
 * moderation rows and the fixture events when it finishes.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import bcrypt from 'bcryptjs';
import { io, type Socket } from 'socket.io-client';
import { prisma } from '../../src/db/prisma';
import { createDueEventReminders } from '../../src/services/emailOutbox';
import { deleteTestUsers } from '../cleanup-test-users';
import { redactPrivateVenues } from '../../src/utils/privateLocation';
import { createEnrollment, totpCode } from '../../src/services/moderatorMfa';
import { getModeratorClientIp, isModeratorIpAllowed } from '../../src/services/moderatorNetwork';
import { pruneModeratorAuthEvents } from '../../src/services/moderatorAudit';
import { pruneModeratorSessions } from '../../src/services/moderatorSessions';
import { MFA_CHALLENGE_MAX_ATTEMPTS } from '../../src/services/moderatorMfaChallenges';
import { generateModeratorToken } from '../../src/utils/moderatorJwt';

const BASE = `${(process.env.E2E_ORIGIN || 'http://127.0.0.1:4000').replace(/\/$/, '')}/api/v1`;
const SOCKET_URL = BASE.replace(/\/api\/v1$/, '');
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PASSWORD = 'Safety-e2e-passw0rd!';
const SECRET = `Hemliggatan ${RUN_ID} 7`;
const EVENT_CHANGED_KEYS = ['eventId', 'kind'];

interface Account {
  id: string;
  email: string;
  token: string;
  refreshToken: string;
}

function newSocket(token?: string): Socket {
  return io(SOCKET_URL, {
    auth: token ? { token } : {},
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
  });
}

function waitForSocket(socket: Socket, event: string, timeoutMs = 3_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      reject(new Error(`socket event ${event} was not received within ${timeoutMs}ms`));
    }, timeoutMs);
    const onEvent = (payload: any) => {
      clearTimeout(timer);
      socket.off(event, onEvent);
      resolve(payload);
    };
    socket.on(event, onEvent);
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met in time');
}

function connectSocket(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket did not connect')), 3_000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function assertEventChangedKeys(frame: any, label: string) {
  assert.deepEqual(
    Object.keys(frame || {}).sort(),
    [...EVENT_CHANGED_KEYS].sort(),
    `${label} carried unexpected fields`
  );
}

function assertHasFrames(frames: any[], label: string) {
  assert.ok(frames.length > 0, `${label} delivered no frames to validate`);
}

async function advisoryWaiters(): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ count: bigint }>>`
    SELECT count(*)::bigint AS count
    FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted
  `;
  return Number(rows[0]?.count ?? 0);
}

async function waitForAdvisoryWaiter(baseline: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await advisoryWaiters()) > baseline) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('the request never waited on the event advisory lock');
}

/** Hold the exact lock used by RSVP/approval/invite acceptance. */
async function holdEventLock(eventId: string): Promise<{
  release: () => void;
  done: Promise<unknown>;
}> {
  let release!: () => void;
  let acquired!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const locked = new Promise<void>((resolve) => (acquired = resolve));
  const done = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${eventId})::bigint)`;
      acquired();
      await gate;
    },
    { timeout: 20_000 }
  );
  await locked;
  return { release, done };
}

async function call(
  path: string,
  init: { method?: string; token?: string | null; body?: unknown; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = { accept: 'application/json', ...(init.headers || {}) };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const response = await fetch(`${BASE}${path}`, {
    method: init.method || 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text, headers: response.headers };
}

const execFileAsync = promisify(execFile);

/** Run the real operator CLI, not a copied implementation of its logic. */
async function runModeratorCli(input: {
  email: string;
  password: string;
  name: string;
  rotateMfa?: boolean;
  failBeforeCommit?: boolean;
}): Promise<string> {
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    MODERATOR_EMAIL: input.email,
    MODERATOR_PASSWORD: input.password,
    MODERATOR_NAME: input.name,
    MODERATOR_ROTATE_MFA: input.rotateMfa ? '1' : '',
    MODERATOR_CLI_TEST_FAIL_BEFORE_COMMIT: input.failBeforeCommit ? '1' : '',
  };
  const cwd = process.cwd();
  try {
    if (process.platform === 'win32') {
      const result = await execFileAsync(
        'cmd.exe',
        ['/c', 'npx', 'tsx', 'scripts/create-moderator.ts'],
        { cwd, env, timeout: 120_000, maxBuffer: 1024 * 1024 }
      );
      return result.stdout;
    }
    const result = await execFileAsync('npx', ['tsx', 'scripts/create-moderator.ts'], {
      cwd,
      env,
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    });
    return result.stdout;
  } catch (error) {
    // stdout contains the one-time enrollment secret; inspect it only for the
    // explicit test hook marker and never print it here.
    const detail = [
      (error as { stdout?: string }).stdout || '',
      (error as { stderr?: string }).stderr || '',
      (error as Error).message || '',
    ].join('\n');
    if (detail.includes('injected moderator credential transaction failure')) {
      throw new Error('injected moderator credential transaction failure');
    }
    throw new Error('moderator:create CLI failed (enrollment output withheld)');
  }
}

function parseEnrollmentOutput(output: string): { secret: string; recoveryCodes: string[] } {
  const secret = /secret=([A-Z2-7]+)/.exec(output)?.[1];
  const recoveryCodes = [...output.matchAll(/^\s+([A-Z2-7]{4}-[A-Z2-7]{4})\s*$/gm)].map(
    (match) => match[1]
  );
  assert.ok(secret, 'CLI output did not contain a TOTP secret');
  assert.equal(recoveryCodes.length, 10, 'CLI output did not contain ten recovery codes');
  return { secret, recoveryCodes };
}

async function register(label: string): Promise<Account> {
  const email = `safety.${RUN_ID}.${label}@example.test`;
  const result = await call('/auth/register', {
    method: 'POST',
    body: {
      email,
      password: PASSWORD,
      name: `Safety ${label}`,
      city: 'Stockholm',
      age: 30,
      acceptGuidelines: true,
    },
  });
  assert.equal(result.status, 201, `register ${label}: ${result.status} ${result.text}`);
  return {
    id: result.json.data.user.id,
    email,
    token: result.json.data.token,
    refreshToken: result.json.data.refreshToken,
  };
}

async function main() {
  const checks: string[] = [];
  const check = (name: string) => {
    checks.push(name);
    console.log(`  ✓ ${name}`);
  };
  const swedishAddress = redactPrivateVenues('Meet at Hemliggatan 111 now', [
    'New Torget 3',
  ]);
  assert.equal(
    swedishAddress.includes('Hemliggatan 111'),
    false,
    'a Swedish address shape was not redacted'
  );
  assert.ok(swedishAddress.includes('[private]'), 'the address was not replaced');
  assert.equal(
    redactPrivateVenues('Meet at 12 Main Street', ['New Street 3']),
    'Meet at 12 Main Street',
    'the address-shape fallback changed an unrelated public label'
  );
  assert.equal(
    redactPrivateVenues('Södermalm, near the station', ['Hemliggatan 111']),
    'Södermalm, near the station',
    'a public area without a street number was over-redacted'
  );
  assert.equal(
    redactPrivateVenues('Main Street 12', []),
    'Main Street 12',
    'address-shaped text was redacted without a private venue'
  );
  assert.equal(
    redactPrivateVenues('Old Hemliggatan 111 and New Torget 3', [
      'New Torget 3',
      'Old Hemliggatan 111',
    ]),
    '[private] and [private]',
    'a recorded historical venue was not redacted'
  );
  check('private-location redaction handles exact, historical and address-shaped copy');

  // A failed run used to leave its fixtures in the shared queue. Clear any
  // previous safety fixtures by their reserved prefix before this run starts.
  const staleUsers = await prisma.user.findMany({
    where: { email: { startsWith: 'safety.' } },
    select: { id: true },
  });
  if (staleUsers.length > 0) {
    await deleteTestUsers(
      prisma,
      staleUsers.map((user) => user.id)
    );
  }
  const staleModerators = await prisma.moderator.findMany({
    where: { email: { startsWith: 'safety.' } },
    select: { id: true },
  });
  if (staleModerators.length > 0) {
    const staleModeratorIds = staleModerators.map((moderator) => moderator.id);
    await prisma.moderationAction.deleteMany({
      where: { moderatorId: { in: staleModeratorIds } },
    });
    await prisma.moderatorAuthEvent.deleteMany({
      where: { email: { startsWith: 'safety.' } },
    });
    await prisma.moderator.deleteMany({ where: { id: { in: staleModeratorIds } } });
  }
  // An earlier run could fail after account erasure had already cleared the
  // fixture email, leaving an orphan queue row that the email-prefix cleanup
  // above cannot find. Remove those old fixture rows by their erased owner.
  const orphanReports = await prisma.report.findMany({
    where: { reporter: { email: null, deletedAt: { not: null } } },
    select: { id: true },
  });
  if (orphanReports.length > 0) {
    await prisma.report.deleteMany({
      where: { id: { in: orphanReports.map((report) => report.id) } },
    });
  }
  const orphanHostReviews = await prisma.hostReviewRequest.findMany({
    where: { user: { email: null, deletedAt: { not: null } } },
    select: { id: true },
  });
  if (orphanHostReviews.length > 0) {
    await prisma.hostReviewRequest.deleteMany({
      where: { id: { in: orphanHostReviews.map((review) => review.id) } },
    });
  }
  const host = await register('host');
  const guest = await register('guest');
  const other = await register('other');
  const outsider = await register('outsider');
  const victim = await register('victim');
  await prisma.user.update({ where: { id: host.id }, data: { isVerified: true } });

  // Cross-user discovery boundaries: a block must hide both members from each
  // other's nearby results, and private mode must hide an unrelated profile.
  const nearA = await register('nearby-a');
  const nearB = await register('nearby-b');
  const nearbyIds = async (account: Account): Promise<Set<string>> => {
    const nearby = await call('/users/nearby?radius=500&limit=200', { token: account.token });
    assert.equal(nearby.status, 200, `nearby for ${account.email}: ${nearby.text}`);
    return new Set(nearby.json.data.map((member: { id: string }) => member.id));
  };
  assert.ok((await nearbyIds(nearA)).has(nearB.id), 'a nearby member was missing from discovery');
  assert.ok((await nearbyIds(nearB)).has(nearA.id), 'nearby discovery was not reciprocal');
  const block = await call(`/users/${nearB.id}/block`, { method: 'POST', token: nearA.token });
  assert.equal(block.status, 201, JSON.stringify(block.json));
  assert.equal(
    (await nearbyIds(nearA)).has(nearB.id),
    false,
    'the blocker still saw the blocked member in nearby'
  );
  assert.equal(
    (await nearbyIds(nearB)).has(nearA.id),
    false,
    'the blocked member still saw the blocker in nearby'
  );
  const unblock = await call(`/users/${nearB.id}/block`, { method: 'DELETE', token: nearA.token });
  assert.equal(unblock.status, 200, JSON.stringify(unblock.json));

  const goPrivate = await call('/users/me', {
    method: 'PUT',
    token: nearB.token,
    body: { isPrivateMode: true },
  });
  assert.equal(goPrivate.status, 200, JSON.stringify(goPrivate.json));
  const privateAsStranger = await call(`/users/${nearB.id}`, { token: nearA.token });
  assert.equal(privateAsStranger.status, 404, 'private mode exposed a profile to an unrelated member');
  const privateAsSelf = await call(`/users/${nearB.id}`, { token: nearB.token });
  assert.equal(privateAsSelf.status, 200, 'private mode hid the profile from its owner');
  await call('/users/me', {
    method: 'PUT',
    token: nearB.token,
    body: { isPrivateMode: false },
  });
  check('nearby discovery hides both block directions and private mode hides a stranger profile');

  const modEmail = `safety.moderator.${RUN_ID}@example.test`;
  const moderatorPassword = `Mod-${PASSWORD}`;
  const modEnrollment = createEnrollment(modEmail);
  const moderator = await prisma.moderator.create({
    data: {
      email: modEmail,
      passwordHash: await bcrypt.hash(moderatorPassword, 4),
      name: `Safety moderator ${RUN_ID}`,
      mfaEnabled: true,
      totpSecretEnc: modEnrollment.encryptedSecret,
      recoveryCodeHashes: modEnrollment.recoveryCodeHashes,
      mfaEnrolledAt: new Date(),
    },
  });
  assert.notEqual(moderator.totpSecretEnc, modEnrollment.secret, 'the TOTP secret was stored in plaintext');
  assert.equal(moderator.recoveryCodeHashes.length, 10);
  assert.ok(
    moderator.recoveryCodeHashes.every((hash) => /^[a-f0-9]{64}$/.test(hash)),
    'a recovery code was not stored as a one-way hash'
  );
  const modLogin = await call('/moderation/auth/login', {
    method: 'POST',
    body: { email: modEmail, password: moderatorPassword },
  });
  assert.equal(modLogin.status, 200, JSON.stringify(modLogin.json));
  assert.equal(modLogin.json.data.mfaRequired, true, 'a password login skipped MFA');
  assert.equal(modLogin.json.data.token, undefined, 'a password login returned an access token');
  assert.ok(modLogin.json.data.challengeToken, 'the password login did not return an MFA challenge');
  const wrongMfa = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: { challengeToken: modLogin.json.data.challengeToken, code: 'invalid-code' },
  });
  assert.equal(wrongMfa.status, 401, 'a wrong authenticator code was accepted');
  const modMfa = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: { challengeToken: modLogin.json.data.challengeToken, code: totpCode(modEnrollment.secret) },
  });
  assert.equal(modMfa.status, 200, JSON.stringify(modMfa.json));
  const usedChallenge = await prisma.moderatorMfaChallenge.findFirst({
    where: { moderatorId: moderator.id, usedAt: { not: null } },
    select: { id: true },
  });
  assert.ok(usedChallenge, 'a successful MFA login left its challenge reusable');
  // Clear the TOTP replay guard so a replay can only be stopped by the
  // challenge row itself, not incidentally by lastTotpStep.
  const loginStep = await prisma.moderator.findUniqueOrThrow({
    where: { id: moderator.id },
    select: { lastTotpStep: true },
  });
  await prisma.moderator.update({ where: { id: moderator.id }, data: { lastTotpStep: null } });
  const replayedChallenge = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: { challengeToken: modLogin.json.data.challengeToken, code: totpCode(modEnrollment.secret) },
  });
  assert.equal(replayedChallenge.status, 401, 'a consumed MFA challenge was accepted again');
  await prisma.moderator.update({
    where: { id: moderator.id },
    data: { lastTotpStep: loginStep.lastTotpStep },
  });
  const replayedAudit = await prisma.moderatorAuthEvent.findFirst({
    where: { email: modEmail, event: 'MFA_FAILED', reason: 'challenge_invalid' },
  });
  assert.ok(replayedAudit, 'a replayed MFA challenge was not audited');

  const expiryLogin = await call('/moderation/auth/login', {
    method: 'POST',
    body: { email: modEmail, password: moderatorPassword },
  });
  const expiryChallenge = await prisma.moderatorMfaChallenge.findFirstOrThrow({
    where: { moderatorId: moderator.id, usedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  await prisma.moderatorMfaChallenge.update({
    where: { id: expiryChallenge.id },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  const expiredChallenge = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: { challengeToken: expiryLogin.json.data.challengeToken, code: totpCode(modEnrollment.secret) },
  });
  assert.equal(expiredChallenge.status, 401, 'an expired MFA challenge was accepted');

  // Every wrong-code attempt consumes one of the finite challenge attempts.
  // The challenge must remain unusable even if the next supplied code is valid.
  const exhaustionLogin = await call('/moderation/auth/login', {
    method: 'POST',
    body: { email: modEmail, password: moderatorPassword },
  });
  assert.equal(exhaustionLogin.status, 200, JSON.stringify(exhaustionLogin.json));
  const exhaustionChallenge = await prisma.moderatorMfaChallenge.findFirstOrThrow({
    where: { moderatorId: moderator.id, usedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  const badCodeAuditBefore = await prisma.moderatorAuthEvent.count({
    where: { email: modEmail, event: 'MFA_FAILED', reason: 'bad_code' },
  });
  const challengeInvalidAuditBefore = await prisma.moderatorAuthEvent.count({
    where: { email: modEmail, event: 'MFA_FAILED', reason: 'challenge_invalid' },
  });
  const sessionsBeforeExhaustion = await prisma.moderatorSession.count({
    where: { moderatorId: moderator.id },
  });
  for (let attempt = 0; attempt < MFA_CHALLENGE_MAX_ATTEMPTS; attempt += 1) {
    const rejected = await call('/moderation/auth/mfa', {
      method: 'POST',
      body: { challengeToken: exhaustionLogin.json.data.challengeToken, code: 'invalid-code' },
    });
    assert.equal(rejected.status, 401, `MFA attempt ${attempt + 1} was accepted`);
  }
  const exhausted = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: {
      challengeToken: exhaustionLogin.json.data.challengeToken,
      code: totpCode(modEnrollment.secret),
    },
  });
  assert.equal(exhausted.status, 401, 'an exhausted MFA challenge accepted a valid code');
  assert.equal(exhausted.json.code, 'MFA_CHALLENGE_INVALID');
  const exhaustedRow = await prisma.moderatorMfaChallenge.findUniqueOrThrow({
    where: { id: exhaustionChallenge.id },
    select: { attempts: true, usedAt: true },
  });
  assert.equal(exhaustedRow.attempts, MFA_CHALLENGE_MAX_ATTEMPTS);
  assert.equal(exhaustedRow.usedAt, null, 'the exhausted challenge was consumed instead of locked');
  assert.equal(
    await prisma.moderatorAuthEvent.count({
      where: { email: modEmail, event: 'MFA_FAILED', reason: 'bad_code' },
    }),
    badCodeAuditBefore + MFA_CHALLENGE_MAX_ATTEMPTS,
    'not every failed MFA attempt reached the audit trail'
  );
  assert.equal(
    await prisma.moderatorAuthEvent.count({
      where: { email: modEmail, event: 'MFA_FAILED', reason: 'challenge_invalid' },
    }),
    challengeInvalidAuditBefore + 1,
    'the post-limit challenge rejection was not audited'
  );
  assert.equal(
    await prisma.moderatorSession.count({ where: { moderatorId: moderator.id } }),
    sessionsBeforeExhaustion,
    'an exhausted MFA challenge created a session'
  );
  check('MFA challenge attempt exhaustion is enforced and audited');

  const modToken: string = modMfa.json.data.token;
  const modSessionId: string = modMfa.json.data.session.id;
  assert.ok(modSessionId, 'MFA login did not create a server-side session');
  const mod = async (path: string, init: { method?: string; body?: unknown } = {}) =>
    call(`/moderation${path}`, { ...init, token: modToken });

  // Login audit is independent of MFA: success and failure both leave a row.
  const failedModLogin = await call('/moderation/auth/login', {
    method: 'POST',
    body: { email: modEmail, password: `${moderatorPassword}-wrong` },
  });
  assert.equal(failedModLogin.status, 401);
  const failedAuthEvent = await prisma.moderatorAuthEvent.findFirst({
    where: { email: modEmail, event: 'LOGIN_FAILED' },
    orderBy: { createdAt: 'desc' },
  });
  assert.equal(failedAuthEvent?.reason, 'bad_password', 'a failed moderator login was not audited');
  const expiredAudit = await prisma.moderatorAuthEvent.create({
    data: {
      email: modEmail,
      event: 'NEW_IP',
      expiresAt: new Date(Date.now() - 1000),
      metadata: { fixture: 'expired-retention' },
    },
  });
  const authEventList = await mod('/auth-events');
  assert.equal(authEventList.status, 200);
  assert.ok(
    !authEventList.json.data.some((event: any) => event.id === expiredAudit.id),
    'an expired moderator auth event was still exposed by the audit list'
  );
  assert.ok(
    authEventList.json.data.some((event: any) => event.event === 'LOGIN_SUCCEEDED'),
    'a successful moderator login is missing from the auth audit'
  );
  assert.ok(
    authEventList.json.data.some((event: any) => event.event === 'LOGIN_FAILED'),
    'a failed moderator login is missing from the auth audit'
  );
  assert.ok(
    authEventList.json.data.some((event: any) => event.event === 'MFA_CHALLENGE_ISSUED'),
    'the password-to-MFA transition is missing from the auth audit'
  );
  assert.ok(
    authEventList.json.data.some((event: any) => event.event === 'MFA_SUCCEEDED'),
    'a successful MFA check is missing from the auth audit'
  );
  assert.ok(
    authEventList.json.data.some((event: any) => event.event === 'MFA_FAILED'),
    'a failed MFA check is missing from the auth audit'
  );
  await pruneModeratorAuthEvents(Date.now(), true);
  assert.equal(
    await prisma.moderatorAuthEvent.count({ where: { id: expiredAudit.id } }),
    0,
    'the auth retention prune did not remove an expired row'
  );
  const securityMail = await prisma.emailOutbox.count({
    where: { to: modEmail, kind: 'moderator_security' },
  });
  assert.ok(securityMail > 0, 'a failed/new-IP moderator security alert was not queued');

  // X-Forwarded-For is not an authorization input on a direct connection. The
  // helper must return the TCP peer, not the attacker-supplied header.
  const spoofedRequest = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-for': '203.0.113.99' },
  } as any;
  assert.equal(
    getModeratorClientIp(spoofedRequest),
    '127.0.0.1',
    'a spoofed X-Forwarded-For beat the direct socket address'
  );
  assert.equal(
    isModeratorIpAllowed('203.0.113.99'),
    false,
    'the spoofed address was treated as an allowlisted operator IP'
  );
  check('moderator MFA, session audit and trusted client-IP handling are enforced');

  // A fresh MFA login establishes a session but not permission to destroy
  // data. The first destructive action must explicitly step up.
  const freshLoginReauth = await mod('/events/not-a-real-event/hide', { method: 'POST' });
  assert.equal(
    freshLoginReauth.status,
    403,
    'a fresh login allowed a destructive action without re-authentication'
  );
  assert.equal(freshLoginReauth.json.code, 'REAUTH_REQUIRED');
  // The current TOTP step (the one used at login) re-authorizes exactly that
  // session; login itself still requires a strictly newer step.

  const reauth = await mod('/auth/reauth', {
    method: 'POST',
    body: { password: moderatorPassword, code: totpCode(modEnrollment.secret) },
  });
  assert.equal(reauth.status, 200, JSON.stringify(reauth.json));
  const afterReauth = await mod('/events/not-a-real-event/hide', { method: 'POST' });
  assert.notEqual(afterReauth.status, 403, 're-authentication did not unlock the action');

  // A valid session used from another allowlisted address is recorded once as
  // drift, even though it is not hard-bound to the login address.
  await prisma.moderatorSession.update({
    where: { id: modSessionId },
    data: { ip: '203.0.113.9' },
  });
  const driftMe = await mod('/me');
  assert.equal(driftMe.status, 200);
  const driftEvent = await prisma.moderatorAuthEvent.findFirst({
    where: {
      moderatorId: moderator.id,
      sessionId: modSessionId,
      event: 'NEW_IP',
      reason: { in: ['session_ip_changed', 'session_ip_and_device_changed'] },
    },
  });
  assert.ok(driftEvent, 'session IP drift was not audited');
  const ipDriftAlert = await prisma.emailOutbox.findFirst({
    where: {
      to: modEmail,
      kind: 'moderator_security',
      subject: { contains: 'different IP or device' },
    },
    orderBy: { createdAt: 'desc' },
  });
  assert.ok(ipDriftAlert, 'session IP drift did not queue a security alert');
  assert.equal(
    (await prisma.moderatorSession.findUniqueOrThrow({ where: { id: modSessionId } })).ip,
    '127.0.0.1'
  );

  // Device drift is audited and alerted too; the request must still succeed
  // because the policy is detection, not hard binding.
  await prisma.moderatorSession.update({
    where: { id: modSessionId },
    data: { userAgent: 'fixture-old-device' },
  });
  const deviceDriftMe = await mod('/me');
  assert.equal(deviceDriftMe.status, 200);
  const deviceDriftEvent = await prisma.moderatorAuthEvent.findFirst({
    where: {
      moderatorId: moderator.id,
      sessionId: modSessionId,
      event: 'NEW_IP',
      reason: 'session_device_changed',
    },
  });
  assert.ok(deviceDriftEvent, 'session user-agent drift was not audited');
  const deviceDriftAlert = await prisma.emailOutbox.findFirst({
    where: {
      to: modEmail,
      kind: 'moderator_security',
      subject: { contains: 'different IP or device' },
    },
    orderBy: { createdAt: 'desc' },
  });
  assert.ok(deviceDriftAlert, 'session user-agent drift did not queue a security alert');
  const driftAlerts = await prisma.emailOutbox.findMany({
    where: {
      to: modEmail,
      kind: 'moderator_security',
      subject: { contains: 'different IP or device' },
    },
    select: { dedupeKey: true },
  });
  assert.ok(driftAlerts.length >= 2, 'IP and device drift did not queue two alerts');
  assert.ok(
    driftAlerts.some((alert) => alert.dedupeKey.includes(':ip:')),
    'the IP drift alert did not use the IP dedupe variant'
  );
  assert.ok(
    driftAlerts.some((alert) => alert.dedupeKey.includes(':device:')),
    'the device drift alert did not use the device dedupe variant'
  );
  check('session IP/device drift is audited and alerted without hard-failing');

  // A second session can be revoked immediately by the first. This is the
  // property a JWT-only design cannot provide.
  const secondLogin = await call('/moderation/auth/login', {
    method: 'POST',
    body: { email: modEmail, password: moderatorPassword },
  });
  assert.equal(secondLogin.status, 200, JSON.stringify(secondLogin.json));
  const secondMfa = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: { challengeToken: secondLogin.json.data.challengeToken, code: modEnrollment.recoveryCodes[1] },
  });
  assert.equal(secondMfa.status, 200, JSON.stringify(secondMfa.json));
  const secondSessionId: string = secondMfa.json.data.session.id;
  const sessionList = await mod('/auth/sessions');
  assert.equal(sessionList.status, 200);
  assert.ok(
    sessionList.json.data.some((row: any) => row.id === secondSessionId && !row.revokedAt),
    'the session table did not list the second login'
  );
  const revokeSecond = await mod(`/auth/sessions/${secondSessionId}/revoke`, { method: 'POST' });
  assert.equal(revokeSecond.status, 200);
  const revokedMe = await call('/moderation/me', { token: secondMfa.json.data.token });
  assert.equal(revokedMe.status, 401, 'a revoked moderator session still authorized a request');
  const primaryMe = await mod('/me');
  assert.equal(primaryMe.status, 200, 'revoking one session revoked the active one');

  // Idle and absolute expiries are server-side, not merely claims in the JWT.
  const idleLogin = await call('/moderation/auth/login', {
    method: 'POST',
    body: { email: modEmail, password: moderatorPassword },
  });
  const idleMfa = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: { challengeToken: idleLogin.json.data.challengeToken, code: modEnrollment.recoveryCodes[2] },
  });
  assert.equal(idleMfa.status, 200, JSON.stringify(idleMfa.json));
  await prisma.moderatorSession.update({
    where: { id: idleMfa.json.data.session.id },
    data: { idleExpiresAt: new Date(Date.now() - 1000) },
  });
  const idleMe = await call('/moderation/me', { token: idleMfa.json.data.token });
  assert.equal(idleMe.status, 401, 'an idle-expired moderator session still authorized a request');

  const absoluteLogin = await call('/moderation/auth/login', {
    method: 'POST',
    body: { email: modEmail, password: moderatorPassword },
  });
  const absoluteMfa = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: { challengeToken: absoluteLogin.json.data.challengeToken, code: modEnrollment.recoveryCodes[3] },
  });
  assert.equal(absoluteMfa.status, 200, JSON.stringify(absoluteMfa.json));
  await prisma.moderatorSession.update({
    where: { id: absoluteMfa.json.data.session.id },
    data: { absoluteExpiresAt: new Date(Date.now() - 1000) },
  });
  const absoluteMe = await call('/moderation/me', { token: absoluteMfa.json.data.token });
  assert.equal(absoluteMe.status, 401, 'an absolutely expired moderator session still authorized a request');

  const sessionRows = await prisma.moderatorSession.findMany({
    where: { moderatorId: moderator.id },
    select: { id: true, revokedAt: true, ip: true, userAgent: true },
  });
  assert.ok(sessionRows.some((row) => row.id === modSessionId && !row.revokedAt));
  assert.ok(sessionRows.some((row) => row.id === secondSessionId && row.revokedAt));
  const staleOld = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  const staleSession = await prisma.moderatorSession.create({
    data: {
      moderatorId: moderator.id,
      idleExpiresAt: staleOld,
      absoluteExpiresAt: staleOld,
    },
    select: { id: true },
  });
  const prunedSessions = await pruneModeratorSessions();
  assert.ok(prunedSessions > 0, 'the session retention prune removed nothing');
  assert.equal(
    await prisma.moderatorSession.count({ where: { id: staleSession.id } }),
    0,
    'an old moderator session survived the retention prune'
  );
  check('a moderator session revokes immediately and re-authentication gates destructive actions');

  // The operator CLI is a separate process. Prove its real rotation path
  // changes the password/factor, revokes old sessions/challenges, and rolls
  // back the credential write if a later transactional step fails.
  const cliEmail = `safety.cli.moderator.${RUN_ID}@example.test`;
  const cliPassword = `Cli-${PASSWORD}`;
  const rotatedPassword = `Cli-Rotated-${PASSWORD}`;
  let cliModeratorId: string | null = null;
  try {
    const oldOutput = await runModeratorCli({
      email: cliEmail,
      password: cliPassword,
      name: `Safety CLI moderator ${RUN_ID}`,
    });
    const oldEnrollment = parseEnrollmentOutput(oldOutput);
    const cliModerator = await prisma.moderator.findUniqueOrThrow({
      where: { email: cliEmail },
      select: { id: true, totpSecretEnc: true, passwordHash: true },
    });
    cliModeratorId = cliModerator.id;
    const oldEncryptedSecret = cliModerator.totpSecretEnc;
    const oldPasswordHash = cliModerator.passwordHash;
    const now = Date.now();
    const oldSession = await prisma.moderatorSession.create({
      data: {
        moderatorId: cliModerator.id,
        ip: '127.0.0.1',
        userAgent: 'fixture-old-cli-device',
        reauthenticatedAt: new Date(now),
        idleExpiresAt: new Date(now + 30 * 60 * 1000),
        absoluteExpiresAt: new Date(now + 8 * 60 * 60 * 1000),
      },
      select: { id: true },
    });
    const oldChallenge = await prisma.moderatorMfaChallenge.create({
      data: {
        moderatorId: cliModerator.id,
        expiresAt: new Date(now + 5 * 60 * 1000),
      },
      select: { id: true },
    });
    const oldToken = generateModeratorToken(cliModerator.id, oldSession.id);
    const validBeforeRotation = await call('/moderation/me', { token: oldToken });
    assert.equal(validBeforeRotation.status, 200, 'the pre-rotation session token was not valid');

    // Force the transaction to fail after both revocation writes. Neither the
    // new password/MFA nor the revocations may become visible, and the exact
    // injected error must be observed rather than any unrelated CLI failure.
    await assert.rejects(
      () =>
        runModeratorCli({
          email: cliEmail,
          password: rotatedPassword,
          name: `Safety CLI moderator ${RUN_ID}`,
          rotateMfa: true,
          failBeforeCommit: true,
        }),
      /injected moderator credential transaction failure/
    );
    const afterFailedRotation = await prisma.moderator.findUniqueOrThrow({
      where: { id: cliModerator.id },
      select: { passwordHash: true, totpSecretEnc: true },
    });
    assert.equal(afterFailedRotation.passwordHash, oldPasswordHash);
    assert.equal(afterFailedRotation.totpSecretEnc, oldEncryptedSecret);
    assert.equal(
      (await prisma.moderatorSession.findUniqueOrThrow({ where: { id: oldSession.id } })).revokedAt,
      null,
      'a failed credential transaction revoked the old session'
    );
    assert.equal(
      (await prisma.moderatorMfaChallenge.findUniqueOrThrow({ where: { id: oldChallenge.id } })).usedAt,
      null,
      'a failed credential transaction consumed the old challenge'
    );

    const newOutput = await runModeratorCli({
      email: cliEmail,
      password: rotatedPassword,
      name: `Safety CLI moderator ${RUN_ID}`,
      rotateMfa: true,
    });
    const newEnrollment = parseEnrollmentOutput(newOutput);
    const rotated = await prisma.moderator.findUniqueOrThrow({
      where: { id: cliModerator.id },
      select: { totpSecretEnc: true },
    });
    assert.notEqual(rotated.totpSecretEnc, oldEncryptedSecret, 'the CLI did not rotate the TOTP secret');
    assert.notEqual(newEnrollment.secret, oldEnrollment.secret, 'the CLI reused the old TOTP secret');
    assert.notEqual(
      (await prisma.moderatorSession.findUniqueOrThrow({ where: { id: oldSession.id } })).revokedAt,
      null,
      'credential rotation left an old session active'
    );
    assert.notEqual(
      (await prisma.moderatorMfaChallenge.findUniqueOrThrow({ where: { id: oldChallenge.id } })).usedAt,
      null,
      'credential rotation left an old MFA challenge usable'
    );
    const revokedByRotation = await call('/moderation/me', { token: oldToken });
    assert.equal(
      revokedByRotation.status,
      401,
      'credential rotation did not invalidate the old session token'
    );

    const oldPasswordLogin = await call('/moderation/auth/login', {
      method: 'POST',
      body: { email: cliEmail, password: cliPassword },
    });
    assert.equal(oldPasswordLogin.status, 401, 'the old password still works after rotation');
    const newPasswordLogin = await call('/moderation/auth/login', {
      method: 'POST',
      body: { email: cliEmail, password: rotatedPassword },
    });
    assert.equal(newPasswordLogin.status, 200, JSON.stringify(newPasswordLogin.json));
    assert.ok(newPasswordLogin.json.data.challengeToken);
    const oldRecovery = await call('/moderation/auth/mfa', {
      method: 'POST',
      body: {
        challengeToken: newPasswordLogin.json.data.challengeToken,
        code: oldEnrollment.recoveryCodes[0],
      },
    });
    assert.equal(oldRecovery.status, 401, 'an old recovery code still works after rotation');
    const newMfa = await call('/moderation/auth/mfa', {
      method: 'POST',
      body: {
        challengeToken: newPasswordLogin.json.data.challengeToken,
        code: totpCode(newEnrollment.secret),
      },
    });
    assert.equal(newMfa.status, 200, JSON.stringify(newMfa.json));
    assert.ok(newMfa.json.data.session.id, 'the new credential did not create a session');
    check('moderator:create rotates credentials and revokes old sessions/challenges atomically');
  } finally {
    await prisma.moderatorAuthEvent.deleteMany({ where: { email: cliEmail } });
    if (cliModeratorId) {
      await prisma.moderationAction.deleteMany({ where: { moderatorId: cliModeratorId } });
      await prisma.moderator.delete({ where: { id: cliModeratorId } });
    }
  }

  // The console is served by the API itself, so the operator's browser calls
  // the API directly and the IP allowlist keeps working.
  const consolePage = await call('/moderation/console');
  assert.equal(consolePage.status, 200);
  assert.match(consolePage.text, /Moderation console/);
  // Copy is resolved once into the HTML shell; the browser script reads it
  // from data-copy instead of carrying a second English copy.
  assert.match(consolePage.text, /View evidence/);
  const consoleScript = await call('/moderation/console.js');
  assert.equal(consoleScript.status, 200);
  assert.match(consoleScript.text, /copy\('viewEvidence'\)/);
  // The shell's JavaScript is browser code, so `tsc` cannot see it. At least
  // prove it parses rather than trusting a substring check.
  assert.doesNotThrow(
    () => new Function(consoleScript.text),
    'the console browser script does not parse'
  );
  check('moderator sign-in is audited and the console is served by the API');

  const startsAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
  const makeEvent = async (
    joinPolicy: 'OPEN' | 'APPROVAL' | 'INVITE_ONLY',
    title: string,
    eventStart = startsAt
  ) => {
    const result = await call('/events', {
      method: 'POST',
      token: host.token,
      body: {
        title: `Safety ${title} ${RUN_ID}`,
        category: 'FIKA',
        startsAt: eventStart,
        endsAt: new Date(new Date(eventStart).getTime() + 3600_000).toISOString(),
        city: 'Stockholm',
        publicArea: 'Södermalm, near the station',
        venue: 'Södermalm, near the station',
        privateVenue: SECRET,
        privateDetails: 'Ring the bell marked 7.',
        joinPolicy,
        imageUrl: '/assets/images/event-placeholder.png',
        description: 'Safety acceptance fixture with no exact address in public copy.',
      },
    });
    assert.equal(result.status, 201, JSON.stringify(result.json));
    return result.json.data.id as string;
  };

  const eventId = await makeEvent('APPROVAL', 'approval');
  const publicDetail = await call(`/events/${eventId}?_=${Date.now()}`);
  assert.equal(publicDetail.status, 200);
  const hostDetail = await call(`/events/${eventId}?_=${Date.now()}`, { token: host.token });
  assert.equal(
    hostDetail.json.data.description,
    'Safety acceptance fixture with no exact address in public copy.',
    'the host lost their own public event description to redaction'
  );
  assert.equal(publicDetail.json.data.privateVenue, undefined, 'anonymous detail leaked privateVenue');
  assert.equal(publicDetail.json.data.privateDetails, undefined, 'anonymous detail leaked privateDetails');
  assert.equal(publicDetail.json.data.venue, 'Södermalm, near the station');
  assert.doesNotMatch(publicDetail.text, new RegExp(SECRET));
  const publicFeed = await call(`/events?limit=100&_=${Date.now()}`);
  assert.equal(publicFeed.text.includes(SECRET), false, 'anonymous feed leaked the private address');
  const publicIcs = await call(`/events/${eventId}/calendar.ics?_=${Date.now()}`);
  assert.equal(publicIcs.status, 200);
  assert.equal(publicIcs.text.includes(SECRET), false, 'anonymous ICS leaked the private address');
  check('anonymous detail, feed and ICS never expose the private venue or details');

  const pending = await call(`/events/${eventId}/rsvp`, { method: 'POST', token: guest.token });
  assert.equal(pending.status, 200, JSON.stringify(pending.json));
  assert.equal(pending.json.data.rsvpStatus, 'PENDING');
  assert.equal(pending.json.data.isGoing, false);
  const pendingDetail = await call(`/events/${eventId}`, { token: guest.token });
  assert.equal(pendingDetail.json.data.privateVenue, undefined, 'a pending guest saw the address');
  assert.equal(pendingDetail.json.data.attendeeCount, 1, 'a pending row counted as approved');
  const pendingInviteAttempt = await call('/invites', {
    method: 'POST',
    token: guest.token,
    body: { recipientId: outsider.id, type: 'EVENT', eventId },
  });
  assert.equal(pendingInviteAttempt.status, 403, 'a PENDING guest could invite for the event');
  check('APPROVAL RSVP is pending, not an immediate join, and hides the private location');

  // Phase-1 host context must use facts the schema actually owns. Build a
  // guest history matrix with independent expected values, then inspect only
  // the host's detail response.
  const directEvent = async (hostId: string, title: string, start: Date, end: Date) =>
    prisma.event.create({
      data: {
        title: `Safety ${title} ${RUN_ID}`,
        category: 'FIKA',
        startsAt: start,
        endsAt: end,
        city: 'Stockholm',
        venue: 'Södermalm',
        imageUrl: '/assets/images/event-placeholder.png',
        description: 'Safety host-context matrix fixture.',
        hostId,
        joinPolicy: 'OPEN',
      },
      select: { id: true },
    });
  const sharedEventId = await makeEvent('OPEN', 'shared context');
  const sharedJoin = await call(`/events/${sharedEventId}/rsvp`, {
    method: 'POST',
    token: guest.token,
  });
  assert.equal(sharedJoin.status, 200, JSON.stringify(sharedJoin.json));
  assert.equal(sharedJoin.json.data.rsvpStatus, 'APPROVED');
  const ongoingShared = await directEvent(
    host.id,
    'ongoing shared',
    new Date(Date.now() - 10 * 60 * 1000),
    new Date(Date.now() + 50 * 60 * 1000)
  );
  const mutual = await directEvent(
    other.id,
    'third-party mutual',
    new Date(startsAt),
    new Date(new Date(startsAt).getTime() + 60 * 60 * 1000)
  );
  const selfHosted = await directEvent(
    guest.id,
    'self hosted',
    new Date(startsAt),
    new Date(new Date(startsAt).getTime() + 60 * 60 * 1000)
  );
  await prisma.eventAttendee.createMany({
    data: [
      { eventId: ongoingShared.id, userId: guest.id, status: 'APPROVED' },
      { eventId: mutual.id, userId: guest.id, status: 'APPROVED' },
      { eventId: mutual.id, userId: host.id, status: 'APPROVED' },
      { eventId: selfHosted.id, userId: guest.id, status: 'APPROVED' },
      // The guest hosts this one and the viewing host attends it: the other
      // direction of a mutual current event.
      { eventId: selfHosted.id, userId: host.id, status: 'APPROVED' },
    ],
  });
  const guestProfile = {
    bio: `Profile context ${RUN_ID}`,
    interests: 'Coffee,Poetry',
    languages: 'FA,SV',
    city: 'Stockholm',
  };
  await prisma.user.update({ where: { id: guest.id }, data: guestProfile });
  const guestRow = await prisma.user.findUnique({
    where: { id: guest.id },
    select: { createdAt: true },
  });
  const pendingHostDetail = await call(`/events/${eventId}?_=${Date.now()}`, {
    token: host.token,
  });
  assert.equal(pendingHostDetail.status, 200, JSON.stringify(pendingHostDetail.json));
  assert.equal(
    pendingDetail.json.data.attendees,
    undefined,
    'a pending guest received the host-only guest list'
  );
  const pendingGuest = pendingHostDetail.json.data.attendees.find(
    (attendee: any) => attendee.id === guest.id
  );
  assert.ok(pendingGuest?.context, 'the host did not receive decision context for a pending guest');
  assert.equal(pendingGuest.context.bio, guestProfile.bio);
  assert.deepEqual(pendingGuest.context.interests, ['Coffee', 'Poetry']);
  assert.deepEqual(pendingGuest.context.languages, ['FA', 'SV']);
  assert.equal(pendingGuest.context.city, guestProfile.city);
  assert.equal(
    pendingGuest.context.memberSince,
    guestRow!.createdAt.toISOString(),
    'member since was not the account creation instant'
  );
  assert.equal(
    pendingGuest.context.hostedEventCount,
    1,
    'hosted-event count should count only the guest-owned event'
  );
  assert.equal(
    pendingGuest.context.approvedRsvpCount,
    3,
    'approved RSVP count should be current, non-self-hosted attendance'
  );
  const sharedIds = pendingGuest.context.sharedEvents.map((shared: any) => shared.id);
  assert.ok(sharedIds.includes(sharedEventId), 'the host-owned shared event was missing');
  assert.ok(sharedIds.includes(ongoingShared.id), 'an ongoing shared event was missing');
  assert.ok(sharedIds.includes(mutual.id), 'a third-party mutual event was missing');
  assert.ok(
    sharedIds.includes(selfHosted.id),
    'a current event hosted by the guest with the host approved was missing'
  );
  assert.equal(
    pendingGuest.context.sharedEventCount,
    4,
    'the total shared-event count did not match the four mutual current events'
  );
  assert.equal(
    sharedIds.includes(eventId),
    false,
    'the current pending event was counted as a shared approved event'
  );
  check('host sees phase-1 profile, hosting, RSVP and shared-event context only');

  const tooLongReason = await call(`/events/${eventId}/attendees/${guest.id}/approve`, {
    method: 'POST',
    token: host.token,
    body: { reason: 'x'.repeat(501) },
  });
  assert.equal(tooLongReason.status, 400, 'an overlong decision reason was accepted');
  const approvalReason = `Bring a photo ID (${RUN_ID})`;
  const foreignApprove = await call(`/events/${eventId}/attendees/${guest.id}/approve`, {
    method: 'POST',
    token: other.token,
  });
  assert.equal(foreignApprove.status, 403);
  const approvedSocket = newSocket(guest.token);
  await connectSocket(approvedSocket);
  const approvedChange = waitForSocket(approvedSocket, 'event_changed');
  const approved = await call(`/events/${eventId}/attendees/${guest.id}/approve`, {
    method: 'POST',
    token: host.token,
    body: { reason: approvalReason },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  const approvedChangeFrame = await approvedChange;
  assertEventChangedKeys(approvedChangeFrame, 'approval event_changed');
  assert.equal(approvedChangeFrame.eventId, eventId);
  assert.equal(approvedChangeFrame.kind, 'EVENT_RSVP_APPROVED');
  approvedSocket.close();
  const approvedDetail = await call(`/events/${eventId}`, { token: guest.token });
  assert.equal(approvedDetail.json.data.isGoing, true);
  assert.equal(approvedDetail.json.data.privateVenue, SECRET);
  assert.equal(approvedDetail.json.data.privateDetails, 'Ring the bell marked 7.');
  assert.equal(
    approvedDetail.json.data.description,
    'Safety acceptance fixture with no exact address in public copy.',
    'an approved guest lost the public event description to redaction'
  );
  const approvedIcs = await call(`/events/${eventId}/calendar.ics`, { token: guest.token });
  assert.equal(approvedIcs.status, 200);
  assert.ok(approvedIcs.text.includes(SECRET), 'an approved guest did not get the private ICS location');
  const approvedNotifications = await call('/notifications', { token: guest.token });
  const approvedNotice = approvedNotifications.json.data.find(
    (n: any) => n.type === 'EVENT_RSVP_APPROVED' && n.data.eventId === eventId
  );
  assert.ok(approvedNotice, 'approval did not notify the guest');
  assert.equal(
    approvedNotice.data.reason,
    approvalReason,
    'the host decision reason was missing from the approval notification'
  );
  const approvedRow = await prisma.eventAttendee.findUnique({
    where: { eventId_userId: { eventId, userId: guest.id } },
    select: { status: true, decisionReason: true },
  });
  assert.equal(approvedRow?.status, 'APPROVED');
  assert.equal(
    approvedRow?.decisionReason,
    approvalReason,
    'the approval reason was not kept on the current attendee row'
  );
  check('only the host can approve; approved guests get the private venue, details, ICS and notice');

  // An approved attendee may invite someone, but cannot approve their guest
  // when the host chose APPROVAL. This was a real live bypass.
  const attendeeInvite = await call('/invites', {
    method: 'POST',
    token: guest.token,
    body: { recipientId: outsider.id, type: 'EVENT', eventId },
  });
  assert.equal(attendeeInvite.status, 201, JSON.stringify(attendeeInvite.json));
  const outsiderAccept = await call(`/invites/${attendeeInvite.json.data.id}/accept`, {
    method: 'PATCH',
    token: outsider.token,
  });
  assert.equal(outsiderAccept.status, 200, JSON.stringify(outsiderAccept.json));
  const outsiderDetail = await call(`/events/${eventId}`, { token: outsider.token });
  assert.equal(outsiderDetail.json.data.rsvpStatus, 'PENDING', 'attendee invitation auto-approved a guest');
  assert.equal(outsiderDetail.json.data.privateVenue, undefined, 'attendee invitation leaked the address');
  const outsiderRow = await prisma.eventAttendee.findUnique({
    where: { eventId_userId: { eventId, userId: outsider.id } },
    select: { status: true },
  });
  assert.equal(outsiderRow?.status, 'PENDING');
  check('an attendee invitation cannot bypass the host APPROVAL queue');

  const rejectedEvent = await makeEvent('APPROVAL', 'reject');
  const otherPending = await call(`/events/${rejectedEvent}/rsvp`, {
    method: 'POST',
    token: other.token,
  });
  assert.equal(otherPending.json.data.rsvpStatus, 'PENDING');
  const declineReason = `Not a fit for this table (${RUN_ID})`;
  const declined = await call(`/events/${rejectedEvent}/attendees/${other.id}/decline`, {
    method: 'POST',
    token: host.token,
    body: { reason: declineReason },
  });
  assert.equal(declined.status, 200);
  const rejectedNotices = await call('/notifications', { token: other.token });
  const rejectedNotice = rejectedNotices.json.data.find(
    (n: any) => n.type === 'EVENT_RSVP_REJECTED' && n.data.eventId === rejectedEvent
  );
  assert.ok(rejectedNotice, 'decline did not notify the guest');
  assert.equal(
    rejectedNotice.data.reason,
    declineReason,
    'the host decision reason was missing from the decline notification'
  );
  const rejectedRow = await prisma.eventAttendee.findUnique({
    where: { eventId_userId: { eventId: rejectedEvent, userId: other.id } },
    select: { status: true, decisionReason: true },
  });
  assert.equal(rejectedRow?.status, 'REJECTED');
  assert.equal(
    rejectedRow?.decisionReason,
    declineReason,
    'the decline reason was not kept on the current attendee row'
  );
  const retryDeclined = await call(`/events/${rejectedEvent}/rsvp`, {
    method: 'POST',
    token: other.token,
  });
  assert.equal(retryDeclined.status, 409, 'a declined guest could spam the host again');
  const rejectedInviteAttempt = await call('/invites', {
    method: 'POST',
    token: other.token,
    body: { recipientId: outsider.id, type: 'EVENT', eventId: rejectedEvent },
  });
  assert.equal(rejectedInviteAttempt.status, 403, 'a REJECTED guest could invite for the event');

  const reasonLeak = await call(`/events/${rejectedEvent}`, {
    method: 'DELETE',
    token: host.token,
    body: { reason: `Meet at ${SECRET}` },
  });
  assert.equal(reasonLeak.status, 400, 'the private address was accepted in a public cancellation reason');

  const inviteOnly = await makeEvent('INVITE_ONLY', 'invite-only');
  const inviteOnlyJoin = await call(`/events/${inviteOnly}/rsvp`, {
    method: 'POST',
    token: guest.token,
  });
  assert.equal(inviteOnlyJoin.status, 403, 'INVITE_ONLY accepted an open RSVP');
  check('decline is durable and INVITE_ONLY rejects open RSVPs');

  const leak = await call('/events', {
    method: 'POST',
    token: host.token,
    body: {
      title: `Leak check ${RUN_ID}`,
      category: 'FIKA',
      startsAt,
      city: 'Stockholm',
      publicArea: 'Södermalm',
      venue: 'Södermalm',
      privateVenue: SECRET,
      description: `The exact place is ${SECRET}, come in.`,
      imageUrl: '/assets/images/event-placeholder.png',
    },
  });
  assert.equal(leak.status, 400, 'public description containing the private address was accepted');
  const persianLeak = await call('/events', {
    method: 'POST',
    token: host.token,
    body: {
      title: `Persian leak check ${RUN_ID}`,
      persianTitle: `نشانی ${SECRET}`,
      category: 'FIKA',
      startsAt,
      city: 'Stockholm',
      publicArea: 'Södermalm',
      venue: 'Södermalm',
      privateVenue: SECRET,
      imageUrl: '/assets/images/event-placeholder.png',
    },
  });
  assert.equal(persianLeak.status, 400, 'a public Persian title leaked the private address');
  const areaLeak = await call('/events', {
    method: 'POST',
    token: host.token,
    body: {
      title: `Public area leak check ${RUN_ID}`,
      category: 'FIKA',
      startsAt,
      city: 'Stockholm',
      publicArea: SECRET,
      venue: 'Södermalm',
      privateVenue: SECRET,
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'A regular public description.',
    },
  });
  assert.equal(areaLeak.status, 400, 'a public area leaked the private address');
  const nullPrivate = await call('/events', {
    method: 'POST',
    token: host.token,
    body: {
      title: `No private fields ${RUN_ID}`,
      category: 'FIKA',
      startsAt,
      city: 'Stockholm',
      publicArea: 'Södermalm',
      venue: 'Södermalm',
      privateVenue: null,
      privateDetails: null,
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'An ordinary event with no private fields, as the web form sends it.',
    },
  });
  assert.equal(nullPrivate.status, 201, JSON.stringify(nullPrivate.json));
  // A legacy row can predate the validation above. The serializers and ICS are
  // still responsible for never serving its private venue in public copy.
  const legacyEvent = await prisma.event.create({
    data: {
      title: `Legacy ${SECRET} ${RUN_ID}`,
      persianTitle: `قدیمی ${SECRET}`,
      category: 'FIKA',
      startsAt: new Date(startsAt),
      endsAt: new Date(new Date(startsAt).getTime() + 3600_000),
      city: 'Stockholm',
      venue: SECRET,
      publicArea: SECRET,
      privateVenue: SECRET,
      privateDetails: `Private ${SECRET}`,
      description: `Legacy description ${SECRET}`,
      cancelledReason: `Legacy cancellation ${SECRET}`,
      imageUrl: '/assets/images/event-placeholder.png',
      hostId: host.id,
      attendees: { create: { userId: host.id, status: 'APPROVED' } },
    },
  });
  const legacyPublic = await call(`/events/${legacyEvent.id}`);
  assert.equal(legacyPublic.status, 200);
  assert.equal(legacyPublic.text.includes(SECRET), false, 'legacy public detail leaked the private address');
  assert.equal(legacyPublic.json.data.privateVenue, undefined);
  const legacyFeed = await call(`/events?limit=100&_=${Date.now()}`);
  assert.equal(legacyFeed.text.includes(SECRET), false, 'legacy feed leaked the private address');
  const legacyIcs = await call(`/events/${legacyEvent.id}/calendar.ics`);
  assert.equal(legacyIcs.status, 200);
  assert.equal(legacyIcs.text.includes(SECRET), false, 'legacy ICS leaked the private address');
  const legacyHost = await call(`/events/${legacyEvent.id}`, { token: host.token });
  assert.equal(legacyHost.json.data.privateVenue, SECRET);
  const legacyProfile = await call(`/users/${host.id}`, { token: victim.token });
  assert.equal(legacyProfile.json.data.comingUpEvent?.id, legacyEvent.id);
  assert.equal(
    JSON.stringify(legacyProfile.json).includes(SECRET),
    false,
    'a member profile summary leaked a legacy private address'
  );
  const legacyInvite = await call('/invites', {
    method: 'POST',
    token: host.token,
    body: { recipientId: victim.id, type: 'EVENT', eventId: legacyEvent.id },
  });
  assert.equal(legacyInvite.status, 201, JSON.stringify(legacyInvite.json));
  assert.equal(
    legacyInvite.text.includes(SECRET),
    false,
    'an invitation response leaked a legacy private address'
  );
  const legacyInviteList = await call('/invites?type=received', { token: victim.token });
  assert.equal(
    legacyInviteList.text.includes(SECRET),
    false,
    'an invitation list leaked a legacy private address'
  );
  check('legacy public copy is redacted from detail/feed/ICS and only the host sees the private venue');

  // Changing the private meeting point must also reject the *previous* exact
  // address in public copy, not only the new one.
  const oldPrivateVenue = `Old Hemliggatan ${RUN_ID} 9`;
  const newPrivateVenue = `New Torget ${RUN_ID} 3`;
  const venueChangeEvent = await call('/events', {
    method: 'POST',
    token: host.token,
    body: {
      title: `Venue change ${RUN_ID}`,
      category: 'FIKA',
      startsAt,
      city: 'Stockholm',
      publicArea: 'Södermalm',
      venue: 'Södermalm',
      privateVenue: oldPrivateVenue,
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'A clean public description before the venue change.',
    },
  });
  assert.equal(venueChangeEvent.status, 201, JSON.stringify(venueChangeEvent.json));
  const venueChangeId = venueChangeEvent.json.data.id as string;
  const oldVenueLeak = await call(`/events/${venueChangeId}`, {
    method: 'PATCH',
    token: host.token,
    body: {
      privateVenue: newPrivateVenue,
      description: `Still public after the move: ${oldPrivateVenue}`,
    },
  });
  assert.equal(
    oldVenueLeak.status,
    400,
    'a venue change accepted the previous exact address in public copy'
  );
  const safeVenueChange = await call(`/events/${venueChangeId}`, {
    method: 'PATCH',
    token: host.token,
    body: { privateVenue: newPrivateVenue },
  });
  assert.equal(safeVenueChange.status, 200, JSON.stringify(safeVenueChange.json));
  const movedRow = await prisma.event.findUnique({
    where: { id: venueChangeId },
    select: { privateVenue: true, privateVenueHistory: true },
  });
  assert.equal(movedRow?.privateVenue, newPrivateVenue);
  assert.deepEqual(
    movedRow?.privateVenueHistory,
    [oldPrivateVenue],
    'the replaced private venue was not retained in history'
  );
  // Simulate a pre-fix row that kept the old address in public copy after the
  // move. The stored history must still redact it.
  await prisma.event.update({
    where: { id: venueChangeId },
    data: { description: `Stale public copy from before the move: ${oldPrivateVenue}` },
  });
  const movedDetail = await call(`/events/${venueChangeId}`);
  assert.equal(movedDetail.text.includes(oldPrivateVenue), false, 'the old private venue remained public');
  assert.equal(movedDetail.text.includes(newPrivateVenue), false, 'the new private venue became public');
  const movedIcs = await call(`/events/${venueChangeId}/calendar.ics`);
  assert.equal(movedIcs.text.includes(oldPrivateVenue), false, 'the old private venue remained in ICS');
  assert.equal(movedIcs.text.includes(newPrivateVenue), false, 'the new private venue became public in ICS');
  // A row created before history existed has no recorded old value. The
  // defensive address-shape redaction must still keep it out of public copy.
  const unrecordedHistory = await prisma.event.create({
    data: {
      title: `Unrecorded venue ${RUN_ID}`,
      category: 'FIKA',
      startsAt: new Date(startsAt),
      endsAt: new Date(new Date(startsAt).getTime() + 3600_000),
      city: 'Stockholm',
      venue: 'Södermalm',
      publicArea: 'Södermalm',
      privateVenue: newPrivateVenue,
      description: `Old unrecorded address ${oldPrivateVenue}`,
      imageUrl: '/assets/images/event-placeholder.png',
      hostId: host.id,
    },
  });
  const unrecordedDetail = await call(`/events/${unrecordedHistory.id}`);
  assert.equal(
    unrecordedDetail.text.includes(oldPrivateVenue),
    false,
    'a private address with no history record leaked from public copy'
  );
  const unrecordedIcs = await call(`/events/${unrecordedHistory.id}/calendar.ics`);
  assert.equal(
    unrecordedIcs.text.includes(oldPrivateVenue),
    false,
    'a private address with no history record leaked from ICS'
  );
  // Concurrent edits must not lose a venue that was current between them. Both
  // requests take the per-event advisory lock, so the final history must contain
  // the original and the value the other request replaced.
  const raceOld = `Race Old Torget ${RUN_ID} 1`;
  const raceA = `Race A Torget ${RUN_ID} 2`;
  const raceB = `Race B Torget ${RUN_ID} 3`;
  const raceEvent = await call('/events', {
    method: 'POST',
    token: host.token,
    body: {
      title: `Venue race ${RUN_ID}`,
      category: 'FIKA',
      startsAt,
      city: 'Stockholm',
      publicArea: 'Södermalm',
      venue: 'Södermalm',
      privateVenue: raceOld,
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'A public description that remains clean through the race.',
    },
  });
  assert.equal(raceEvent.status, 201, JSON.stringify(raceEvent.json));
  const raceId = raceEvent.json.data.id as string;
  const [raceFirst, raceSecond] = await Promise.all([
    call(`/events/${raceId}`, {
      method: 'PATCH',
      token: host.token,
      body: { privateVenue: raceA },
    }),
    call(`/events/${raceId}`, {
      method: 'PATCH',
      token: host.token,
      body: { privateVenue: raceB },
    }),
  ]);
  assert.equal(raceFirst.status, 200, JSON.stringify(raceFirst.json));
  assert.equal(raceSecond.status, 200, JSON.stringify(raceSecond.json));
  const raced = await prisma.event.findUnique({
    where: { id: raceId },
    select: { privateVenue: true, privateVenueHistory: true },
  });
  assert.ok(raced?.privateVenue);
  const raceSecrets = new Set([raced!.privateVenue!, ...raced!.privateVenueHistory]);
  assert.deepEqual(
    [...raceSecrets].sort(),
    [raceOld, raceA, raceB].sort(),
    'a concurrent venue edit lost a previous private address'
  );
  check('a private-venue change cannot leave the previous address in public detail or ICS');

  // Report evidence is captured before the target can be deleted.
  const invite = await call('/invites', {
    method: 'POST',
    token: guest.token,
    body: {
      recipientId: host.id,
      type: 'PLAN',
      planType: 'Fika',
      planWhen: 'Next week',
      planLocation: 'Stockholm',
    },
  });
  assert.equal(invite.status, 201, JSON.stringify(invite.json));
  const accepted = await call(`/invites/${invite.json.data.id}/accept`, {
    method: 'PATCH',
    token: host.token,
  });
  assert.equal(accepted.status, 200);
  const conversationId = accepted.json.data.conversationId as string;
  const sent = await call(`/chat/conversations/${conversationId}/messages`, {
    method: 'POST',
    token: guest.token,
    body: { text: `Reported evidence ${RUN_ID}` },
  });
  assert.equal(sent.status, 201);
  const report = await call('/reports', {
    method: 'POST',
    token: host.token,
    body: { targetType: 'MESSAGE', targetId: sent.json.data.id, reason: 'HARASSMENT' },
  });
  assert.equal(report.status, 201, JSON.stringify(report.json));
  await prisma.message.delete({ where: { id: sent.json.data.id } });
  const modReport = await mod(`/reports/${report.json.data.id}`);
  assert.equal(modReport.status, 200);
  assert.equal(
    modReport.json.data.evidence,
    undefined,
    'the report detail exposed evidence without an audited evidence read'
  );
  assert.equal(
    modReport.json.data.readAt,
    null,
    'opening a report marked it read before the operator asked to'
  );
  assert.equal(
    await prisma.moderationAction.count({
      where: {
        moderatorId: moderator.id,
        action: 'REPORT_READ',
        targetId: report.json.data.id,
      },
    }),
    0,
    'opening a report wrote a read audit row before the operator asked to'
  );
  const markedRead = await mod(`/reports/${report.json.data.id}/read`, { method: 'POST' });
  assert.equal(markedRead.status, 200, JSON.stringify(markedRead.json));
  assert.ok(markedRead.json.data.readAt, 'Mark read did not populate readAt');
  assert.equal(
    await prisma.moderationAction.count({
      where: {
        moderatorId: moderator.id,
        action: 'REPORT_READ',
        targetId: report.json.data.id,
      },
    }),
    1,
    'Mark read did not create exactly one read audit row'
  );
  const evidenceOne = await mod(`/reports/${report.json.data.id}/evidence`);
  assert.equal(evidenceOne.status, 200, JSON.stringify(evidenceOne.json));
  assert.match(
    JSON.stringify(evidenceOne.json.data.evidence),
    new RegExp(`Reported evidence ${RUN_ID}`),
    'the evidence endpoint did not return the snapshot'
  );
  const evidenceAuditOne = await prisma.moderationAction.count({
    where: {
      moderatorId: moderator.id,
      action: 'EVIDENCE_VIEWED',
      targetId: report.json.data.id,
    },
  });
  assert.equal(evidenceAuditOne, 1, 'viewing evidence did not create an actor row');
  const evidenceTwo = await mod(`/reports/${report.json.data.id}/evidence`);
  assert.equal(evidenceTwo.status, 200);
  const evidenceAuditTwo = await prisma.moderationAction.count({
    where: {
      moderatorId: moderator.id,
      action: 'EVIDENCE_VIEWED',
      targetId: report.json.data.id,
    },
  });
  assert.equal(evidenceAuditTwo, 2, 'a second evidence view reused the previous actor row');
  const reportList = await mod('/reports');
  const listedReport = reportList.json.data.find((row: any) => row.id === report.json.data.id);
  assert.ok(listedReport, 'the pending report was missing from the queue');
  assert.equal(
    listedReport.evidence,
    undefined,
    'the queue list exposed evidence without an audited single-report read'
  );
  const resolved = await mod(`/reports/${report.json.data.id}/resolve`, {
    method: 'POST',
    body: { note: 'Evidence reviewed', hideTarget: false },
  });
  assert.equal(resolved.status, 200);
  const audit = await prisma.moderationAction.count({
    where: { moderatorId: moderator.id, action: 'REPORT_RESOLVED', targetId: report.json.data.id },
  });
  assert.equal(audit, 1, 'resolving a report did not create exactly one audit row');
  const resolvedNotice = await prisma.notification.findFirst({
    where: { userId: host.id, type: 'REPORT_RESOLVED', data: { contains: report.json.data.id } },
  });
  assert.ok(resolvedNotice, 'resolving a report did not notify the reporter in-app');
  const resolvedOutcomeMail = await prisma.emailOutbox.findFirst({
    where: {
      kind: 'report_outcome',
      dedupeKey: `report-outcome:${report.json.data.id}`,
    },
  });
  assert.ok(resolvedOutcomeMail, 'resolving a report did not queue the reporter outcome email');
  assert.ok(
    !/moderator|note|hid|suspend|reason/i.test(resolvedOutcomeMail.subject),
    'the reporter outcome email leaked action details in its subject'
  );

  const slaBefore = await mod('/stats');
  const oldReadReport = await prisma.report.create({
    data: {
      reporterId: host.id,
      targetType: 'PROFILE',
      targetId: guest.id,
      targetUserId: guest.id,
      reason: 'OTHER',
      status: 'PENDING',
      readAt: new Date(),
      createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    },
  });
  const slaAfter = await mod('/stats');
  assert.equal(
    slaAfter.json.data.overdueReports,
    slaBefore.json.data.overdueReports,
    'an already-read report counted as an overdue first response'
  );
  const dismissed = await mod(`/reports/${oldReadReport.id}/dismiss`, {
    method: 'POST',
    body: { note: 'Duplicate of a reviewed report' },
  });
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.json));
  const dismissAudit = await prisma.moderationAction.count({
    where: {
      moderatorId: moderator.id,
      action: 'REPORT_DISMISSED',
      targetId: oldReadReport.id,
    },
  });
  assert.equal(dismissAudit, 1, 'dismissing a report did not create exactly one audit row');
  const dismissedNotice = await prisma.notification.findFirst({
    where: { userId: host.id, type: 'REPORT_DISMISSED', data: { contains: oldReadReport.id } },
  });
  assert.ok(dismissedNotice, 'dismissing a report did not notify the reporter in-app');
  const dismissedMail = await prisma.emailOutbox.findFirst({
    where: { kind: 'report_outcome', dedupeKey: `report-outcome:${oldReadReport.id}` },
  });
  assert.ok(dismissedMail, 'dismissing a report did not queue the reporter outcome email');
  await prisma.report.delete({ where: { id: oldReadReport.id } });
  check('report evidence survives message deletion and resolve creates an audit row');

  // A message hide must remove the content from every member-facing chat
  // surface (preview, unread count, history) while keeping the row for
  // moderation, and the socket frame must carry ids only.
  const hiddenMessageText = `Hidden message ${RUN_ID}`;
  const hiddenMessageSend = await call(`/chat/conversations/${conversationId}/messages`, {
    method: 'POST',
    token: guest.token,
    body: { text: hiddenMessageText },
  });
  assert.equal(hiddenMessageSend.status, 201, JSON.stringify(hiddenMessageSend.json));
  const hiddenMessageId = hiddenMessageSend.json.data.id as string;
  const beforeMessageHide = await call('/chat/conversations', { token: host.token });
  const beforeMessageConversation = beforeMessageHide.json.data.find(
    (conversation: any) => conversation.id === conversationId
  );
  assert.ok(beforeMessageConversation, 'the conversation disappeared from the list');
  assert.equal(beforeMessageConversation.lastMessage, hiddenMessageText);
  const unreadBeforeHide = Number(beforeMessageConversation.unreadCount);
  assert.ok(unreadBeforeHide >= 1, 'the hidden message was not counted as unread');

  const messageHideSocket = newSocket(host.token);
  await connectSocket(messageHideSocket);
  messageHideSocket.emit('join_conversation', conversationId);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const messageHiddenFramePromise = waitForSocket(messageHideSocket, 'message_hidden');
  const messageHide = await mod(`/messages/${hiddenMessageId}/hide`, {
    method: 'POST',
    body: { reason: 'message visibility probe' },
  });
  assert.equal(messageHide.status, 200, JSON.stringify(messageHide.json));
  const messageHiddenFrame = await messageHiddenFramePromise;
  assert.deepEqual(
    Object.keys(messageHiddenFrame || {}).sort(),
    ['conversationId', 'messageId'].sort(),
    'message_hidden carried unexpected fields'
  );
  assert.equal(messageHiddenFrame.messageId, hiddenMessageId);
  assert.equal(messageHiddenFrame.conversationId, conversationId);

  const afterMessageHide = await call('/chat/conversations', { token: host.token });
  const afterMessageConversation = afterMessageHide.json.data.find(
    (conversation: any) => conversation.id === conversationId
  );
  assert.ok(afterMessageConversation, 'the conversation disappeared after hiding its message');
  assert.equal(
    JSON.stringify(afterMessageConversation).includes(hiddenMessageText),
    false,
    'the conversation preview retained a hidden message'
  );
  assert.equal(
    Number(afterMessageConversation.unreadCount),
    unreadBeforeHide - 1,
    'a hidden message still counted as unread'
  );
  const hiddenHistory = await call(`/chat/conversations/${conversationId}/messages`, {
    token: host.token,
  });
  assert.equal(hiddenHistory.status, 200);
  assert.equal(
    hiddenHistory.json.data.messages.some((message: any) => message.id === hiddenMessageId),
    false,
    'a hidden message remained in chat history'
  );
  const messageHiddenAudit = await prisma.moderationAction.count({
    where: {
      moderatorId: moderator.id,
      action: 'MESSAGE_HIDDEN',
      targetId: hiddenMessageId,
    },
  });
  assert.equal(messageHiddenAudit, 1, 'hiding a message did not create exactly one audit row');
  const hiddenExport = await call('/users/me/export', { token: host.token });
  assert.equal(
    hiddenExport.text.includes(hiddenMessageText),
    false,
    'the member data export retained a hidden message'
  );

  const messageRestoredFramePromise = waitForSocket(messageHideSocket, 'message_restored');
  const messageRestore = await mod(`/messages/${hiddenMessageId}/restore`, { method: 'POST' });
  assert.equal(messageRestore.status, 200, JSON.stringify(messageRestore.json));
  const messageRestoredFrame = await messageRestoredFramePromise;
  assert.deepEqual(
    Object.keys(messageRestoredFrame || {}).sort(),
    ['conversationId', 'messageId'].sort(),
    'message_restored carried unexpected fields'
  );
  assert.equal(messageRestoredFrame.messageId, hiddenMessageId);
  const restoredHistory = await call(`/chat/conversations/${conversationId}/messages`, {
    token: host.token,
  });
  const restoredMessage = restoredHistory.json.data.messages.find(
    (message: any) => message.id === hiddenMessageId
  );
  assert.ok(restoredMessage, 'restoring a message did not return it to history');
  assert.equal(restoredMessage.text, hiddenMessageText);
  const messageRestoredAudit = await prisma.moderationAction.count({
    where: {
      moderatorId: moderator.id,
      action: 'MESSAGE_RESTORED',
      targetId: hiddenMessageId,
    },
  });
  assert.equal(messageRestoredAudit, 1, 'restoring a message did not create exactly one audit row');
  messageHideSocket.close();
  check(
    'a hidden message disappears from preview, unread and history, emits ids only, and restore is audited'
  );

  // Warm the exact public-cache keys before moderation; the hide must make
  // them unreachable immediately, not after the 15-second TTL.
  const warmFeed = await call('/events?limit=100');
  assert.ok(warmFeed.text.includes(eventId), 'cache warm-up did not include the event');
  const warmDetail = await call(`/events/${eventId}`);
  assert.equal(warmDetail.status, 200);
  const hidden = await mod(`/events/${eventId}/hide`, { method: 'POST', body: { reason: 'safety' } });
  assert.equal(hidden.status, 200);
  const hiddenEdit = await call(`/events/${eventId}`, {
    method: 'PATCH',
    token: host.token,
    body: { title: `Changed after hide ${RUN_ID}` },
  });
  assert.equal(hiddenEdit.status, 409, 'a hidden event could still be edited');
  const hiddenCancel = await call(`/events/${eventId}`, { method: 'DELETE', token: host.token });
  assert.equal(hiddenCancel.status, 409, 'a hidden event could still be cancelled');
  const hiddenDetail = await call(`/events/${eventId}`);
  assert.equal(hiddenDetail.status, 404, 'a hidden event remained readable');
  const hiddenFeed = await call('/events?limit=100');
  assert.equal(hiddenFeed.text.includes(eventId), false, 'a hidden event remained in the feed');
  const hiddenIcs = await call(`/events/${eventId}/calendar.ics?_=${Date.now()}`);
  assert.equal(hiddenIcs.status, 404, 'a hidden event remained in ICS');
  const restored = await mod(`/events/${eventId}/restore`, { method: 'POST' });
  assert.equal(restored.status, 200);
  const restoreAudit = await prisma.moderationAction.count({
    where: { moderatorId: moderator.id, action: 'EVENT_RESTORED', targetId: eventId },
  });
  assert.equal(restoreAudit, 1, 'restoring an event did not create exactly one audit row');
  check('moderation hide blocks host edits/cancels, clears cached feed/detail/ICS and restore reverses it');

  // A connected attendee must learn about hide/restore live; an anonymous
  // socket must receive neither the signal nor any event payload.
  const hostSocket = newSocket(host.token);
  const memberSocket = newSocket(other.token);
  const anonymousSocket = newSocket();
  await Promise.all([
    connectSocket(hostSocket),
    connectSocket(memberSocket),
    connectSocket(anonymousSocket),
  ]);
  const anonymousSignals: any[] = [];
  anonymousSocket.on('event_changed', (payload) => anonymousSignals.push(payload));
  anonymousSocket.on('event_notification', (payload) => anonymousSignals.push(payload));
  anonymousSocket.on('notification', (payload) => anonymousSignals.push(payload));
  const hiddenSignal = waitForSocket(hostSocket, 'event_changed');
  const memberSignal = waitForSocket(memberSocket, 'event_changed');
  const hiddenAgain = await mod(`/events/${eventId}/hide`, {
    method: 'POST',
    body: { reason: 'socket visibility check' },
  });
  assert.equal(hiddenAgain.status, 200);
  const hiddenPayload = await hiddenSignal;
  assertEventChangedKeys(hiddenPayload, 'hide event_changed');
  assert.equal(hiddenPayload.eventId, eventId);
  assert.equal(hiddenPayload.kind, 'EVENT_HIDDEN');
  const memberPayload = await memberSignal;
  assertEventChangedKeys(memberPayload, 'member event_changed');
  assert.equal(memberPayload.eventId, eventId);
  assert.equal(memberPayload.kind, 'EVENT_HIDDEN');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(
    anonymousSignals.some((payload) => payload?.eventId === eventId),
    false,
    'an anonymous socket received an event visibility signal'
  );
  assert.equal(
    anonymousSignals.length,
    0,
    'an anonymous socket received event data from the moderation channel'
  );
  const restoredSignal = waitForSocket(hostSocket, 'event_changed');
  const restoredAgain = await mod(`/events/${eventId}/restore`, { method: 'POST' });
  assert.equal(restoredAgain.status, 200);
  const restoredPayload = await restoredSignal;
  assertEventChangedKeys(restoredPayload, 'restore event_changed');
  assert.equal(restoredPayload.eventId, eventId);
  assert.equal(restoredPayload.kind, 'EVENT_RESTORED');
  hostSocket.close();
  memberSocket.close();
  anonymousSocket.close();
  check(
    'hide and restore reach a connected attendee and an unrelated member live, while an anonymous socket receives nothing'
  );

  // A hidden title must disappear from every member-facing surface, while the
  // immutable report snapshot keeps it for moderators.
  const hiddenEvent = await makeEvent('OPEN', 'surface scrub');
  const hiddenTitle = `Safety surface scrub ${RUN_ID}`;
  const joinHiddenEvent = await call(`/events/${hiddenEvent}/rsvp`, {
    method: 'POST',
    token: guest.token,
  });
  assert.equal(joinHiddenEvent.status, 200, JSON.stringify(joinHiddenEvent.json));
  const eventInvite = await call('/invites', {
    method: 'POST',
    token: guest.token,
    body: { recipientId: victim.id, type: 'EVENT', eventId: hiddenEvent },
  });
  assert.equal(eventInvite.status, 201, JSON.stringify(eventInvite.json));
  const eventInviteAccepted = await call(`/invites/${eventInvite.json.data.id}/accept`, {
    method: 'PATCH',
    token: victim.token,
  });
  assert.equal(eventInviteAccepted.status, 200, JSON.stringify(eventInviteAccepted.json));
  const eventConversationId = eventInviteAccepted.json.data.conversationId as string;
  // Simulate a greeting written by the pre-fix code, which embedded the event
  // title in chat history. Hiding must scrub this persisted row too.
  const legacyGreeting = await prisma.message.updateMany({
    where: {
      conversationId: eventConversationId,
      senderId: guest.id,
      clientMessageId: `greeting:${eventInvite.json.data.id}`,
    },
    data: { text: `Legacy greeting: ${hiddenTitle}` },
  });
  assert.equal(legacyGreeting.count, 1, 'the event auto-greeting was not created');
  const greetingRow = await prisma.message.findFirst({
    where: {
      conversationId: eventConversationId,
      senderId: guest.id,
      clientMessageId: `greeting:${eventInvite.json.data.id}`,
    },
    select: { isSystem: true },
  });
  assert.equal(greetingRow?.isSystem, true, 'the server greeting was not marked as system-owned');
  // `clientMessageId` is user-controlled. A participant who is not the invite
  // sender must not be able to spoof the greeting key and have their own
  // evidence silently rewritten by a later hide.
  const protectedMessageText = `Participant evidence ${RUN_ID}`;
  await prisma.message.create({
    data: {
      conversationId: eventConversationId,
      senderId: victim.id,
      text: protectedMessageText,
      clientMessageId: `greeting:${eventInvite.json.data.id}`,
    },
  });

  await prisma.emailOutbox.createMany({
    data: [
      {
        to: victim.email,
        subject: hiddenTitle,
        text: `Invitation to ${hiddenTitle}`,
        kind: 'invite_received',
        dedupeKey: `invite-received:${hiddenEvent}:queued`,
        nextAttemptAt: new Date(Date.now() + 60 * 60 * 1000),
      },
      {
        to: host.email,
        subject: hiddenTitle,
        text: `Accepted ${hiddenTitle}`,
        kind: 'invite_accepted',
        dedupeKey: `invite-accepted:${hiddenEvent}:queued`,
        nextAttemptAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    ],
  });
  const eventReport = await call('/reports', {
    method: 'POST',
    token: victim.token,
    body: { targetType: 'EVENT', targetId: hiddenEvent, reason: 'HARASSMENT' },
  });
  assert.equal(eventReport.status, 201, JSON.stringify(eventReport.json));

  const hiddenSurfaceHide = await mod(`/events/${hiddenEvent}/hide`, {
    method: 'POST',
    body: { reason: 'surface scrub check' },
  });
  assert.equal(hiddenSurfaceHide.status, 200);
  const surfaceFeed = await call(`/events?limit=100&_=${Date.now()}`);
  assert.equal(surfaceFeed.text.includes(hiddenTitle), false, 'feed retained a hidden title');
  const surfaceDetail = await call(`/events/${hiddenEvent}`);
  assert.equal(surfaceDetail.status, 404);
  const surfaceIcs = await call(`/events/${hiddenEvent}/calendar.ics`);
  assert.equal(surfaceIcs.status, 404);

  const surfaceConversations = await call('/chat/conversations', { token: victim.token });
  assert.equal(
    JSON.stringify(surfaceConversations.json).includes(hiddenTitle),
    false,
    'chat conversation list retained a hidden title'
  );
  const surfaceMessages = await call(`/chat/conversations/${eventConversationId}/messages`, {
    token: victim.token,
  });
  assert.equal(
    JSON.stringify(surfaceMessages.json).includes(hiddenTitle),
    false,
    'chat history retained a hidden title'
  );
  assert.ok(
    surfaceMessages.json.data.messages.some(
      (message: any) => message.text === protectedMessageText
    ),
    'hide rewrote another participant\'s user-authored message through a spoofed clientMessageId'
  );
  const hiddenEventExport = await call('/users/me/export', { token: host.token });
  assert.equal(
    hiddenEventExport.text.includes(hiddenTitle),
    false,
    'the member data export retained a hidden event title'
  );
  const victimProfile = await call(`/users/${host.id}`, { token: victim.token });
  assert.equal(
    JSON.stringify(victimProfile.json).includes(hiddenTitle),
    false,
    'upcoming-event summary retained a hidden title'
  );
  for (const token of [guest.token, victim.token]) {
    const notices = await call('/notifications', { token });
    assert.equal(
      JSON.stringify(notices.json).includes(hiddenTitle),
      false,
      'notification payload retained a hidden title'
    );
  }
  const queuedSurfaceMails = await prisma.emailOutbox.count({
    where: {
      status: { in: ['PENDING', 'FAILED'] },
      text: { contains: hiddenTitle },
    },
  });
  assert.equal(queuedSurfaceMails, 0, 'a queued email retained a hidden title');
  const evidenceReport = await mod(`/reports/${eventReport.json.data.id}/evidence`);
  assert.equal(evidenceReport.status, 200);
  assert.equal(
    JSON.stringify(evidenceReport.json.data.evidence).includes(hiddenTitle),
    true,
    'moderator report evidence lost the original hidden title'
  );
  check('a hidden title is scrubbed from feed/ICS/chat/upcoming/notification/email, while report evidence retains it');
  const surfaceRestore = await mod(`/events/${hiddenEvent}/restore`, { method: 'POST' });
  assert.equal(surfaceRestore.status, 200);
  const restoredConversations = await call('/chat/conversations', { token: victim.token });
  assert.equal(
    JSON.stringify(restoredConversations.json).includes(hiddenTitle),
    true,
    'restoring an event did not restore its chat context title'
  );

  // Realtime is an invalidation signal, never a copy of the event. These
  // probes cover the three title-bearing emit paths: lifecycle notices, RSVP
  // requests and invitation/acceptance notices. No frame may contain event
  // copy, so the check does not depend on hide/emit scheduling.
  const NOTIFICATION_KEYS = ['id', 'type', 'createdAt'];
  const INVITE_RECEIVED_KEYS = ['inviteId', 'type', 'senderName', 'eventId', 'planType'];
  const INVITE_ACCEPTED_KEYS = ['inviteId', 'acceptedByName', 'conversationId'];
  const MESSAGE_NOTIFICATION_KEYS = ['conversationId', 'senderId', 'messageId'];

  const assertNoEventCopy = (
    frame: any,
    allowedKeySets: string[][],
    eventCopy: string[],
    label: string
  ) => {
    const actual = Object.keys(frame || {}).sort();
    const matchesExpectedKeys = allowedKeySets.some((expected) => {
      const wanted = [...expected].sort();
      return (
        actual.length === wanted.length &&
        actual.every((key, index) => key === wanted[index])
      );
    });
    assert.ok(
      matchesExpectedKeys,
      `${label} carried unexpected fields: ${actual.join(', ')}`
    );
    const serialized = JSON.stringify(frame || {});
    for (const copy of eventCopy) {
      assert.equal(serialized.includes(copy), false, `${label} carried event copy`);
    }
  };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // The auxiliary chat frame is an invalidation signal; the actual message is
  // delivered by `receive_message` to the two participants. A member can type
  // any hidden Event title into a private message, so the guarantee is scoped
  // to system-derived Event copy, not user-authored chat. This probe pins that
  // boundary: the notification frame is text-free, hide does not re-emit chat
  // content, and user-authored history is preserved rather than silently
  // rewritten (which would destroy evidence).
  const chatBoundaryEvent = await makeEvent('OPEN', 'chat boundary');
  const chatBoundaryTitle = `Safety chat boundary ${RUN_ID}`;
  const boundaryDetail = await call(`/events/${chatBoundaryEvent}`, { token: host.token });
  assert.equal(boundaryDetail.status, 200, JSON.stringify(boundaryDetail.json));
  const eventCopyFields = [
    boundaryDetail.json.data.description,
    boundaryDetail.json.data.privateDetails,
    boundaryDetail.json.data.privateVenue,
    boundaryDetail.json.data.venue,
    boundaryDetail.json.data.publicArea,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  assert.ok(
    eventCopyFields.includes(boundaryDetail.json.data.description),
    'the event fixture did not include its description'
  );
  assert.ok(
    eventCopyFields.includes(boundaryDetail.json.data.privateDetails),
    'the event fixture did not include its private details'
  );
  const boundaryCopy = [chatBoundaryTitle, ...eventCopyFields];
  // Use a pair without an existing PLAN thread: one conversation per pair is a
  // product invariant, and an older PLAN thread would (correctly) keep its own
  // plan context title rather than the hidden event title.
  const boundaryInvite = await call('/invites', {
    method: 'POST',
    token: host.token,
    body: { recipientId: other.id, type: 'EVENT', eventId: chatBoundaryEvent },
  });
  assert.equal(boundaryInvite.status, 201, JSON.stringify(boundaryInvite.json));
  const boundaryAccepted = await call(`/invites/${boundaryInvite.json.data.id}/accept`, {
    method: 'PATCH',
    token: other.token,
  });
  assert.equal(boundaryAccepted.status, 200, JSON.stringify(boundaryAccepted.json));
  const boundaryConversationId = boundaryAccepted.json.data.conversationId as string;
  const hostChatSocket = newSocket(host.token);
  await connectSocket(hostChatSocket);
  hostChatSocket.emit('join_conversation', boundaryConversationId);
  await pause(200);
  const chatFrames: any[] = [];
  const chatNotifications: any[] = [];
  hostChatSocket.on('receive_message', (frame) => chatFrames.push(frame));
  hostChatSocket.on('new_message_notification', (frame) => chatNotifications.push(frame));

  const beforeHideText = `Before hide, the user wrote: ${chatBoundaryTitle}`;
  const beforeHideSend = await call(`/chat/conversations/${boundaryConversationId}/messages`, {
    method: 'POST',
    token: other.token,
    body: { text: beforeHideText },
  });
  assert.equal(beforeHideSend.status, 201, JSON.stringify(beforeHideSend.json));
  const sentMessageId = beforeHideSend.json.data.id as string;
  await waitUntil(() => chatFrames.some((frame) => frame.text === beforeHideText));
  await waitUntil(() =>
    chatNotifications.some((frame) => frame.conversationId === boundaryConversationId)
  );
  const beforeHideFrame = chatFrames.find((frame) => frame.text === beforeHideText);
  assert.equal(beforeHideFrame?.text, beforeHideText);
  const beforeHideNotice = chatNotifications.find(
    (frame) => frame.conversationId === boundaryConversationId
  );
  assertNoEventCopy(
    beforeHideNotice,
    [MESSAGE_NOTIFICATION_KEYS],
    boundaryCopy,
    'new_message_notification'
  );
  assert.equal(
    beforeHideNotice.messageId,
    sentMessageId,
    'the pre-hide notification was not correlated to its message'
  );

  const framesBeforeHide = chatFrames.length;
  const noticesBeforeHide = chatNotifications.length;
  const chatBoundaryHide = await mod(`/events/${chatBoundaryEvent}/hide`, {
    method: 'POST',
    body: { reason: 'chat boundary' },
  });
  assert.equal(chatBoundaryHide.status, 200);
  await pause(150);
  assert.equal(chatFrames.length, framesBeforeHide, 'hide re-emitted a chat message');
  assert.equal(
    chatNotifications.length,
    noticesBeforeHide,
    'hide re-emitted a chat notification'
  );

  const boundaryConversations = await call('/chat/conversations', { token: host.token });
  const boundaryConversation = boundaryConversations.json.data.find(
    (conversation: any) => conversation.id === boundaryConversationId
  );
  assert.ok(boundaryConversation, 'the event conversation disappeared from the list');
  // Hide replaces the title with a word-free generic label so the thread works
  // in either participant's language. The hidden title must not survive.
  assert.equal(
    boundaryConversation.contextTitle,
    '🎉',
    'the event-linked conversation context did not have the scrubbed value'
  );

  const boundaryHistory = await call(`/chat/conversations/${boundaryConversationId}/messages`, {
    token: host.token,
  });
  assert.equal(boundaryHistory.status, 200);
  assert.equal(
    boundaryHistory.json.data.contextTitle,
    '🎉',
    'the event-linked conversation history did not have the scrubbed context title'
  );
  const survivingMessage = boundaryHistory.json.data.messages.find(
    (message: any) => message.id === sentMessageId
  );
  assert.ok(survivingMessage, 'the user-authored message disappeared from history');
  assert.equal(
    survivingMessage.text,
    beforeHideText,
    'user-authored chat history was silently rewritten'
  );

  const afterHideText = `After hide, the user wrote: ${chatBoundaryTitle}`;
  const afterHideSend = await call(`/chat/conversations/${boundaryConversationId}/messages`, {
    method: 'POST',
    token: other.token,
    body: { text: afterHideText },
  });
  assert.equal(afterHideSend.status, 201, JSON.stringify(afterHideSend.json));
  const afterHideMessageId = afterHideSend.json.data.id as string;
  await waitUntil(() => chatFrames.some((frame) => frame.text === afterHideText));
  await waitUntil(() =>
    chatNotifications.some((frame) => frame.messageId === afterHideMessageId)
  );
  const afterHideNotice = chatNotifications.find(
    (frame) => frame.messageId === afterHideMessageId
  );
  assertNoEventCopy(
    afterHideNotice,
    [MESSAGE_NOTIFICATION_KEYS],
    boundaryCopy,
    'new_message_notification after hide'
  );

  // Cover the socket `send_message` path too: both emit sites must use the
  // same text-free notification contract.
  const otherChatSocket = newSocket(other.token);
  await connectSocket(otherChatSocket);
  otherChatSocket.emit('join_conversation', boundaryConversationId);
  await pause(200);
  const socketText = `Socket user note: ${chatBoundaryTitle}`;
  otherChatSocket.emit('send_message', { conversationId: boundaryConversationId, text: socketText });
  await waitUntil(() => chatFrames.some((frame) => frame.text === socketText));
  const socketFrame = chatFrames.find((frame) => frame.text === socketText);
  assert.ok(socketFrame, 'the socket message was not delivered');
  assert.equal(socketFrame.text, socketText);
  await waitUntil(() =>
    chatNotifications.some((frame) => frame.messageId === socketFrame.id)
  );
  const socketNotice = chatNotifications.find(
    (frame) => frame.messageId === socketFrame.id
  );
  assert.ok(socketNotice, 'the socket notification was not delivered');
  assert.equal(socketNotice.conversationId, boundaryConversationId);
  assert.equal(
    socketNotice.messageId,
    socketFrame.id,
    'socket new_message_notification lost its messageId'
  );
  assertNoEventCopy(
    socketNotice,
    [MESSAGE_NOTIFICATION_KEYS],
    boundaryCopy,
    'socket new_message_notification'
  );
  otherChatSocket.close();
  hostChatSocket.close();
  check(
    'user-authored chat text reaches only its conversation participant; new_message_notification is text-free and hide never re-emits chat content'
  );

  const lifecycleEvent = await makeEvent('OPEN', 'realtime lifecycle');
  const lifecycleTitle = `Realtime lifecycle ${RUN_ID}`;
  const lifecycleCopy = [
    lifecycleTitle,
    `Safety realtime lifecycle ${RUN_ID}`,
    ...eventCopyFields,
  ];
  const lifecycleRsvp = await call(`/events/${lifecycleEvent}/rsvp`, {
    method: 'POST',
    token: guest.token,
  });
  assert.equal(lifecycleRsvp.json.data.rsvpStatus, 'APPROVED');
  const lifecycleSocket = newSocket(guest.token);
  await connectSocket(lifecycleSocket);
  const lifecycleFrames: any[] = [];
  const lifecycleOnNotice = (payload: any) => lifecycleFrames.push(payload);
  lifecycleSocket.on('event_notification', lifecycleOnNotice);
  lifecycleSocket.on('notification', lifecycleOnNotice);
  lifecycleSocket.on('event_changed', lifecycleOnNotice);
  const lifecycleNotice = waitForSocket(lifecycleSocket, 'event_notification');
  const lifecycleChange = waitForSocket(lifecycleSocket, 'event_changed');
  const lifecycleEdit = await call(`/events/${lifecycleEvent}`, {
    method: 'PATCH',
    token: host.token,
    body: { title: lifecycleTitle },
  });
  assert.equal(lifecycleEdit.status, 200, JSON.stringify(lifecycleEdit.json));
  const lifecycleFrame = await lifecycleNotice;
  const lifecycleChangeFrame = await lifecycleChange;
  assertNoEventCopy(
    lifecycleFrame,
    [NOTIFICATION_KEYS],
    lifecycleCopy,
    'lifecycle frame'
  );
  assertNoEventCopy(
    lifecycleChangeFrame,
    [EVENT_CHANGED_KEYS],
    lifecycleCopy,
    'lifecycle event_changed'
  );
  await pause(120);
  assertHasFrames(lifecycleFrames, 'lifecycle probe');
  lifecycleFrames.forEach((frame) =>
    assertNoEventCopy(
      frame,
      [NOTIFICATION_KEYS, EVENT_CHANGED_KEYS],
      lifecycleCopy,
      'lifecycle frame'
    )
  );
  const lifecycleApi = await call('/notifications', { token: guest.token });
  const lifecycleRow = lifecycleApi.json.data.find((row: any) => row.id === lifecycleFrame.id);
  assert.ok(lifecycleRow, 'the lifecycle signal had no authoritative notification row');
  assert.equal(
    JSON.stringify(lifecycleRow).includes(lifecycleTitle),
    true,
    'the authoritative lifecycle notification lost its title'
  );
  await mod(`/events/${lifecycleEvent}/hide`, { method: 'POST', body: { reason: 'emit probe' } });
  await pause(120);
  assertHasFrames(lifecycleFrames, 'lifecycle probe');
  lifecycleFrames.forEach((frame) =>
    assertNoEventCopy(
      frame,
      [NOTIFICATION_KEYS, EVENT_CHANGED_KEYS],
      lifecycleCopy,
      'lifecycle frame'
    )
  );
  lifecycleSocket.close();

  const rsvpEvent = await makeEvent('APPROVAL', 'realtime rsvp');
  const rsvpTitle = `Safety realtime rsvp ${RUN_ID}`;
  const rsvpCopy = [rsvpTitle, ...eventCopyFields];
  const hostRsvpSocket = newSocket(host.token);
  await connectSocket(hostRsvpSocket);
  const rsvpFrames: any[] = [];
  const rsvpOnNotice = (payload: any) => rsvpFrames.push(payload);
  hostRsvpSocket.on('event_notification', rsvpOnNotice);
  hostRsvpSocket.on('notification', rsvpOnNotice);
  hostRsvpSocket.on('event_changed', rsvpOnNotice);
  const rsvpNotice = waitForSocket(hostRsvpSocket, 'event_notification');
  const rsvpChange = waitForSocket(hostRsvpSocket, 'event_changed');
  const rsvpRequest = await call(`/events/${rsvpEvent}/rsvp`, {
    method: 'POST',
    token: guest.token,
  });
  assert.equal(rsvpRequest.json.data.rsvpStatus, 'PENDING');
  const rsvpFrame = await rsvpNotice;
  const rsvpChangeFrame = await rsvpChange;
  assertNoEventCopy(rsvpFrame, [NOTIFICATION_KEYS], rsvpCopy, 'RSVP frame');
  assertNoEventCopy(
    rsvpChangeFrame,
    [EVENT_CHANGED_KEYS],
    rsvpCopy,
    'RSVP event_changed'
  );
  await pause(120);
  assertHasFrames(rsvpFrames, 'RSVP probe');
  rsvpFrames.forEach((frame) =>
    assertNoEventCopy(
      frame,
      [NOTIFICATION_KEYS, EVENT_CHANGED_KEYS],
      rsvpCopy,
      'RSVP frame'
    )
  );
  const rsvpApi = await call('/notifications', { token: host.token });
  const rsvpRow = rsvpApi.json.data.find((row: any) => row.id === rsvpFrame.id);
  assert.ok(rsvpRow, 'the RSVP signal had no authoritative notification row');
  assert.equal(
    JSON.stringify(rsvpRow).includes(rsvpTitle),
    true,
    'the authoritative RSVP notification lost its title'
  );
  await mod(`/events/${rsvpEvent}/hide`, { method: 'POST', body: { reason: 'emit probe' } });
  await pause(120);
  assertHasFrames(rsvpFrames, 'RSVP probe');
  rsvpFrames.forEach((frame) =>
    assertNoEventCopy(
      frame,
      [NOTIFICATION_KEYS, EVENT_CHANGED_KEYS],
      rsvpCopy,
      'RSVP frame'
    )
  );
  hostRsvpSocket.close();

  // Force hide to be queued before the RSVP writer, then release the held
  // event lock. The notification path either waits and sees hidden, or (if it
  // wins the queue) still emits only a title-free invalidation signal.
  const windowEvent = await makeEvent('APPROVAL', 'realtime window');
  const windowTitle = `Safety realtime window ${RUN_ID}`;
  const windowCopy = [windowTitle, ...eventCopyFields];
  const windowSocket = newSocket(host.token);
  await connectSocket(windowSocket);
  const windowFrames: any[] = [];
  const windowOnNotice = (payload: any) => windowFrames.push(payload);
  windowSocket.on('event_notification', windowOnNotice);
  windowSocket.on('notification', windowOnNotice);
  windowSocket.on('event_changed', windowOnNotice);
  const windowLock = await holdEventLock(windowEvent);
  const windowWaiters = await advisoryWaiters();
  const windowHide = mod(`/events/${windowEvent}/hide`, {
    method: 'POST',
    body: { reason: 'deterministic emit window' },
  });
  await waitForAdvisoryWaiter(windowWaiters);
  const windowRsvp = call(`/events/${windowEvent}/rsvp`, {
    method: 'POST',
    token: guest.token,
  });
  await waitForAdvisoryWaiter(windowWaiters + 1);
  windowLock.release();
  await windowLock.done;
  const [windowHideResult, windowRsvpResult] = await Promise.all([windowHide, windowRsvp]);
  assert.equal(windowHideResult.status, 200, JSON.stringify(windowHideResult.json));
  assert.equal(windowRsvpResult.status, 409, JSON.stringify(windowRsvpResult.json));
  await pause(150);
  assert.equal(
    windowFrames.some((frame) => JSON.stringify(frame).includes(windowTitle)),
    false,
    'a hide that committed before the emit still delivered the hidden title'
  );
  assertHasFrames(windowFrames, 'hide-before-RSVP window');
  windowFrames.forEach((frame) =>
          assertNoEventCopy(
        frame,
        [NOTIFICATION_KEYS, EVENT_CHANGED_KEYS],
        windowCopy,
        'window frame'
      )
  );
  windowSocket.close();

  const lifecycleWindowEvent = await makeEvent('OPEN', 'realtime lifecycle window');
  const lifecycleWindowTitle = `Safety realtime lifecycle window ${RUN_ID}`;
  const lifecycleWindowCopy = [lifecycleWindowTitle, ...eventCopyFields];
  const lifecycleWindowRsvp = await call(`/events/${lifecycleWindowEvent}/rsvp`, {
    method: 'POST',
    token: guest.token,
  });
  assert.equal(lifecycleWindowRsvp.json.data.rsvpStatus, 'APPROVED');
  const lifecycleWindowSocket = newSocket(guest.token);
  await connectSocket(lifecycleWindowSocket);
  const lifecycleWindowFrames: any[] = [];
  const lifecycleWindowOnNotice = (payload: any) => lifecycleWindowFrames.push(payload);
  lifecycleWindowSocket.on('event_notification', lifecycleWindowOnNotice);
  lifecycleWindowSocket.on('notification', lifecycleWindowOnNotice);
  lifecycleWindowSocket.on('event_changed', lifecycleWindowOnNotice);
  const lifecycleWindowLock = await holdEventLock(lifecycleWindowEvent);
  const lifecycleWindowWaiters = await advisoryWaiters();
  const lifecycleWindowHide = mod(`/events/${lifecycleWindowEvent}/hide`, {
    method: 'POST',
    body: { reason: 'deterministic lifecycle emit window' },
  });
  await waitForAdvisoryWaiter(lifecycleWindowWaiters);
  const lifecycleWindowEdit = call(`/events/${lifecycleWindowEvent}`, {
    method: 'PATCH',
    token: host.token,
    body: { title: lifecycleWindowTitle },
  });
  await waitForAdvisoryWaiter(lifecycleWindowWaiters + 1);
  lifecycleWindowLock.release();
  await lifecycleWindowLock.done;
  const [lifecycleWindowHideResult, lifecycleWindowEditResult] = await Promise.all([
    lifecycleWindowHide,
    lifecycleWindowEdit,
  ]);
  assert.equal(lifecycleWindowHideResult.status, 200, JSON.stringify(lifecycleWindowHideResult.json));
  assert.equal(
    lifecycleWindowEditResult.status,
    409,
    JSON.stringify(lifecycleWindowEditResult.json)
  );
  await pause(150);
  assertHasFrames(lifecycleWindowFrames, 'hide-before-edit window');
  lifecycleWindowFrames.forEach((frame) =>
    assertNoEventCopy(
      frame,
      [NOTIFICATION_KEYS, EVENT_CHANGED_KEYS],
      lifecycleWindowCopy,
      'lifecycle window frame'
    )
  );
  lifecycleWindowSocket.close();

  const inviteWindowEvent = await makeEvent('OPEN', 'realtime invite window');
  const inviteWindowTitle = `Safety realtime invite window ${RUN_ID}`;
  const inviteWindowCopy = [inviteWindowTitle, ...eventCopyFields];
  const inviteWindowSocket = newSocket(guest.token);
  await connectSocket(inviteWindowSocket);
  const inviteWindowFrames: any[] = [];
  const inviteWindowOnNotice = (payload: any) => inviteWindowFrames.push(payload);
  inviteWindowSocket.on('invite_received', inviteWindowOnNotice);
  inviteWindowSocket.on('notification', inviteWindowOnNotice);
  inviteWindowSocket.on('event_changed', inviteWindowOnNotice);
  const inviteWindowLock = await holdEventLock(inviteWindowEvent);
  const inviteWindowWaiters = await advisoryWaiters();
  const inviteWindowHide = mod(`/events/${inviteWindowEvent}/hide`, {
    method: 'POST',
    body: { reason: 'deterministic invite emit window' },
  });
  await waitForAdvisoryWaiter(inviteWindowWaiters);
  const inviteWindowSend = call('/invites', {
    method: 'POST',
    token: host.token,
    body: { recipientId: guest.id, type: 'EVENT', eventId: inviteWindowEvent },
  });
  await waitForAdvisoryWaiter(inviteWindowWaiters + 1);
  inviteWindowLock.release();
  await inviteWindowLock.done;
  const [inviteWindowHideResult, inviteWindowSendResult] = await Promise.all([
    inviteWindowHide,
    inviteWindowSend,
  ]);
  assert.equal(inviteWindowHideResult.status, 200, JSON.stringify(inviteWindowHideResult.json));
  assert.equal(inviteWindowSendResult.status, 404, JSON.stringify(inviteWindowSendResult.json));
  await pause(150);
  assertHasFrames(inviteWindowFrames, 'hide-before-invite window');
  inviteWindowFrames.forEach((frame) =>
    assertNoEventCopy(
      frame,
      [NOTIFICATION_KEYS, INVITE_RECEIVED_KEYS, EVENT_CHANGED_KEYS],
      inviteWindowCopy,
      'invite window frame'
    )
  );
  inviteWindowSocket.close();

  const inviteEvent = await makeEvent('OPEN', 'realtime invite');
  const inviteTitle = `Safety realtime invite ${RUN_ID}`;
  const inviteCopy = [inviteTitle, ...eventCopyFields];
  const inviteSocket = newSocket(guest.token);
  await connectSocket(inviteSocket);
  const inviteFrames: any[] = [];
  const inviteOnNotice = (payload: any) => inviteFrames.push(payload);
  inviteSocket.on('invite_received', inviteOnNotice);
  inviteSocket.on('notification', inviteOnNotice);
  const inviteFramePromise = waitForSocket(inviteSocket, 'invite_received');
  const inviteSend = await call('/invites', {
    method: 'POST',
    token: host.token,
    body: { recipientId: guest.id, type: 'EVENT', eventId: inviteEvent },
  });
  assert.equal(inviteSend.status, 201, JSON.stringify(inviteSend.json));
  const inviteFrame = await inviteFramePromise;
  assertNoEventCopy(inviteFrame, [INVITE_RECEIVED_KEYS], inviteCopy, 'invite frame');
  await pause(120);
  assertHasFrames(inviteFrames, 'invite probe');
  inviteFrames.forEach((frame) =>
    assertNoEventCopy(
      frame,
      [NOTIFICATION_KEYS, INVITE_RECEIVED_KEYS],
      inviteCopy,
      'invite frame'
    )
  );
  const inviteApi = await call('/invites?type=received', { token: guest.token });
  assert.equal(
    JSON.stringify(inviteApi.json).includes(inviteTitle),
    true,
    'the authoritative invite list lost its title'
  );

  const acceptSocket = newSocket(host.token);
  await connectSocket(acceptSocket);
  const acceptFrames: any[] = [];
  const acceptOnNotice = (payload: any) => acceptFrames.push(payload);
  acceptSocket.on('notification', acceptOnNotice);
  acceptSocket.on('event_notification', acceptOnNotice);
  acceptSocket.on('invite_accepted', acceptOnNotice);
  const acceptNotice = waitForSocket(acceptSocket, 'notification');
  const acceptedInviteNotice = waitForSocket(acceptSocket, 'invite_accepted');
  const accept = await call(`/invites/${inviteSend.json.data.id}/accept`, {
    method: 'PATCH',
    token: guest.token,
  });
  assert.equal(accept.status, 200, JSON.stringify(accept.json));
  const acceptFrame = await acceptNotice;
  const acceptedInviteFrame = await acceptedInviteNotice;
  assertNoEventCopy(acceptFrame, [NOTIFICATION_KEYS], inviteCopy, 'accept frame');
  assertNoEventCopy(
    acceptedInviteFrame,
    [INVITE_ACCEPTED_KEYS],
    inviteCopy,
    'invite accepted frame'
  );
  await pause(120);
  assertHasFrames(acceptFrames, 'accept probe');
  acceptFrames.forEach((frame) =>
    assertNoEventCopy(
      frame,
      [NOTIFICATION_KEYS, INVITE_ACCEPTED_KEYS],
      inviteCopy,
      'accept frame'
    )
  );
  const acceptApi = await call('/notifications', { token: host.token });
  assert.equal(
    JSON.stringify(acceptApi.json).includes(inviteTitle),
    true,
    'the authoritative acceptance notification lost its title'
  );
  await mod(`/events/${inviteEvent}/hide`, { method: 'POST', body: { reason: 'emit probe' } });
  await pause(120);
  assertHasFrames(inviteFrames, 'invite probe');
  inviteFrames.forEach((frame) =>
    assertNoEventCopy(
      frame,
      [NOTIFICATION_KEYS, INVITE_RECEIVED_KEYS],
      inviteCopy,
      'invite frame'
    )
  );
  assertHasFrames(acceptFrames, 'accept probe');
  acceptFrames.forEach((frame) =>
    assertNoEventCopy(
      frame,
      [NOTIFICATION_KEYS, INVITE_ACCEPTED_KEYS],
      inviteCopy,
      'accept frame'
    )
  );
  inviteSocket.close();
  acceptSocket.close();
  check(
    'lifecycle, RSVP and invite/accept frames are title-free invalidation signals; a hide-before-emit probe delivers no hidden title and authoritative APIs still return the visible title'
  );

  // Deterministic interleaving, not timing luck: hold the exact advisory lock
  // the write takes, start the HTTP write, wait until PostgreSQL reports it as
  // waiting, then change the row and release the lock.
  const raceHidden = await makeEvent('APPROVAL', 'race hidden approval');
  const raceHiddenRsvp = await call(`/events/${raceHidden}/rsvp`, {
    method: 'POST',
    token: guest.token,
  });
  assert.equal(raceHiddenRsvp.json.data.rsvpStatus, 'PENDING');
  const approvedNoticesBefore = await prisma.notification.count({
    where: { userId: guest.id, type: 'EVENT_RSVP_APPROVED' },
  });
  const hiddenLock = await holdEventLock(raceHidden);
  const hiddenWaiters = await advisoryWaiters();
  const hiddenApprove = call(`/events/${raceHidden}/attendees/${guest.id}/approve`, {
    method: 'POST',
    token: host.token,
  });
  await waitForAdvisoryWaiter(hiddenWaiters);
  await prisma.event.update({ where: { id: raceHidden }, data: { hiddenAt: new Date() } });
  hiddenLock.release();
  await hiddenLock.done;
  const hiddenApproveResult = await hiddenApprove;
  assert.equal(hiddenApproveResult.status, 404, JSON.stringify(hiddenApproveResult.json));
  assert.equal(
    await prisma.notification.count({ where: { userId: guest.id, type: 'EVENT_RSVP_APPROVED' } }),
    approvedNoticesBefore,
    'an approval notified after a hide won the interleaving'
  );
  assert.equal(
    (
      await prisma.eventAttendee.findUnique({
        where: { eventId_userId: { eventId: raceHidden, userId: guest.id } },
        select: { status: true },
      })
    )?.status,
    'PENDING',
    'a hidden event approved a pending attendee'
  );

  const raceCapacity = await makeEvent('APPROVAL', 'race capacity approval');
  const raceCapacityRsvp = await call(`/events/${raceCapacity}/rsvp`, {
    method: 'POST',
    token: guest.token,
  });
  assert.equal(raceCapacityRsvp.json.data.rsvpStatus, 'PENDING');
  const capacityNoticesBefore = await prisma.notification.count({
    where: { userId: guest.id, type: 'EVENT_RSVP_APPROVED' },
  });
  const capacityLock = await holdEventLock(raceCapacity);
  const capacityWaiters = await advisoryWaiters();
  const capacityApprove = call(`/events/${raceCapacity}/attendees/${guest.id}/approve`, {
    method: 'POST',
    token: host.token,
  });
  await waitForAdvisoryWaiter(capacityWaiters);
  await prisma.event.update({ where: { id: raceCapacity }, data: { spotsLeft: 1 } });
  capacityLock.release();
  await capacityLock.done;
  const capacityApproveResult = await capacityApprove;
  assert.equal(capacityApproveResult.status, 409, JSON.stringify(capacityApproveResult.json));
  assert.equal(capacityApproveResult.json?.code, 'EVENT_FULL');
  assert.equal(
    await prisma.notification.count({ where: { userId: guest.id, type: 'EVENT_RSVP_APPROVED' } }),
    capacityNoticesBefore,
    'a full event still notified an approval'
  );

  const raceInviteHidden = await makeEvent('OPEN', 'race hidden invite');
  const raceInvite = await call('/invites', {
    method: 'POST',
    token: host.token,
    body: { recipientId: outsider.id, type: 'EVENT', eventId: raceInviteHidden },
  });
  assert.equal(raceInvite.status, 201, JSON.stringify(raceInvite.json));
  const inviteNoticesBefore = await prisma.notification.count({
    where: { userId: host.id, type: 'INVITE_ACCEPTED' },
  });
  const inviteHiddenLock = await holdEventLock(raceInviteHidden);
  const inviteHiddenWaiters = await advisoryWaiters();
  const acceptHiddenInvite = call(`/invites/${raceInvite.json.data.id}/accept`, {
    method: 'PATCH',
    token: outsider.token,
  });
  await waitForAdvisoryWaiter(inviteHiddenWaiters);
  await prisma.event.update({ where: { id: raceInviteHidden }, data: { hiddenAt: new Date() } });
  inviteHiddenLock.release();
  await inviteHiddenLock.done;
  const acceptHiddenResult = await acceptHiddenInvite;
  assert.equal(acceptHiddenResult.status, 409, JSON.stringify(acceptHiddenResult.json));
  assert.equal(
    (
      await prisma.invite.findUnique({
        where: { id: raceInvite.json.data.id },
        select: { status: true },
      })
    )?.status,
    'PENDING',
    'a hidden event accepted an invitation'
  );
  assert.equal(
    await prisma.eventAttendee.count({ where: { eventId: raceInviteHidden, userId: outsider.id } }),
    0,
    'a hidden event gained an attendee from an invitation'
  );
  assert.equal(
    await prisma.notification.count({ where: { userId: host.id, type: 'INVITE_ACCEPTED' } }),
    inviteNoticesBefore,
    'a hidden event sent an accepted-invite notification'
  );

  const raceInviteCapacity = await makeEvent('OPEN', 'race full invite');
  await prisma.event.update({ where: { id: raceInviteCapacity }, data: { spotsLeft: 2 } });
  const capacityInvite = await call('/invites', {
    method: 'POST',
    token: host.token,
    body: { recipientId: guest.id, type: 'EVENT', eventId: raceInviteCapacity },
  });
  assert.equal(capacityInvite.status, 201, JSON.stringify(capacityInvite.json));
  const capacityInviteNoticesBefore = await prisma.notification.count({
    where: { userId: host.id, type: 'INVITE_ACCEPTED' },
  });
  const capacityInviteLock = await holdEventLock(raceInviteCapacity);
  const capacityInviteWaiters = await advisoryWaiters();
  const acceptFullInvite = call(`/invites/${capacityInvite.json.data.id}/accept`, {
    method: 'PATCH',
    token: guest.token,
  });
  await waitForAdvisoryWaiter(capacityInviteWaiters);
  await prisma.event.update({ where: { id: raceInviteCapacity }, data: { spotsLeft: 1 } });
  capacityInviteLock.release();
  await capacityInviteLock.done;
  const acceptFullResult = await acceptFullInvite;
  assert.equal(acceptFullResult.status, 409, JSON.stringify(acceptFullResult.json));
  assert.equal(acceptFullResult.json?.code, 'EVENT_FULL');
  assert.equal(
    (
      await prisma.invite.findUnique({
        where: { id: capacityInvite.json.data.id },
        select: { status: true },
      })
    )?.status,
    'PENDING',
    'a full event accepted an invitation'
  );
  assert.equal(
    await prisma.eventAttendee.count({ where: { eventId: raceInviteCapacity, userId: guest.id } }),
    0,
    'a full event gained an attendee from an invitation'
  );
  assert.equal(
    await prisma.notification.count({ where: { userId: host.id, type: 'INVITE_ACCEPTED' } }),
    capacityInviteNoticesBefore,
    'a full event sent an accepted-invite notification'
  );
  assert.equal(
    await prisma.emailOutbox.count({
      where: { dedupeKey: { startsWith: `invite-accepted:${raceInviteCapacity}:` } },
    }),
    0,
    'a full event queued an acceptance email'
  );
  check('deterministic hide/capacity interleavings cannot approve, accept, notify or add an attendee');

  const dueStartsAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const dueEvent = await makeEvent('OPEN', 'hidden reminder', dueStartsAt.toISOString());
  const dueRsvp = await call(`/events/${dueEvent}/rsvp`, { method: 'POST', token: guest.token });
  assert.equal(dueRsvp.status, 200, JSON.stringify(dueRsvp.json));
  // Queue a real reminder before the hide. The reminder writer uses a hyphen
  // in its dedupe key; hide must delete that exact queued row, not a lookalike
  // key with an underscore. This is the acceptance test for that boundary.
  const queuedReminderKey = `event-reminder:${dueEvent}:${guest.id}:${dueStartsAt.getTime()}`;
  await prisma.emailOutbox.create({
    data: {
      to: guest.email,
      subject: `Reminder ${RUN_ID}`,
      text: `Hidden reminder ${RUN_ID}`,
      kind: 'event_reminder',
      userId: guest.id,
      dedupeKey: queuedReminderKey,
      nextAttemptAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  const sendingReminderKey = `${queuedReminderKey}:sending`;
  await prisma.emailOutbox.create({
    data: {
      to: guest.email,
      subject: `Sending reminder ${RUN_ID}`,
      text: `Sending hidden reminder ${RUN_ID}`,
      kind: 'event_reminder',
      userId: guest.id,
      dedupeKey: sendingReminderKey,
      status: 'SENDING',
      nextAttemptAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  await mod(`/events/${dueEvent}/hide`, { method: 'POST', body: { reason: 'hidden reminder test' } });
  assert.equal(
    await prisma.emailOutbox.count({ where: { dedupeKey: queuedReminderKey } }),
    0,
    'hide left a queued reminder for the hidden event'
  );
  assert.equal(
    await prisma.emailOutbox.count({ where: { dedupeKey: sendingReminderKey } }),
    0,
    'hide left a claimed reminder for the hidden event'
  );
  await prisma.emailOutbox.deleteMany({
    where: {
      kind: 'event_reminder',
      dedupeKey: { startsWith: `event-reminder:${dueEvent}:` },
    },
  });
  await createDueEventReminders();
  const hiddenReminderRows = await prisma.emailOutbox.count({
    where: {
      kind: 'event_reminder',
      dedupeKey: { startsWith: `event-reminder:${dueEvent}:` },
    },
  });
  assert.equal(hiddenReminderRows, 0, 'a hidden event still queued a reminder email');
  check('a hidden event cannot recreate a reminder containing its private venue');

  // Give the account a real conversation before suspension, so the socket
  // probe can prove that a suspended access token cannot join or write even
  // to a thread it legitimately belongs to.
  const suspendedInvite = await call('/invites', {
    method: 'POST',
    token: other.token,
    body: { recipientId: victim.id, type: 'PLAN', planType: 'Fika' },
  });
  assert.equal(suspendedInvite.status, 201, JSON.stringify(suspendedInvite.json));
  const suspendedAccept = await call(`/invites/${suspendedInvite.json.data.id}/accept`, {
    method: 'PATCH',
    token: victim.token,
  });
  assert.equal(suspendedAccept.status, 200, JSON.stringify(suspendedAccept.json));
  const suspendedConversationId = suspendedAccept.json.data.conversationId as string;

  const suspend = await mod(`/users/${other.id}/suspend`, {
    method: 'POST',
    body: { days: 90, reason: 'Safety test suspension' },
  });
  assert.equal(suspend.status, 200, JSON.stringify(suspend.json));
  const suspendedMe = await call('/users/me', { token: other.token });
  assert.equal(suspendedMe.status, 401, 'a suspended access token still worked');
  const suspendedLogin = await call('/auth/login', {
    method: 'POST',
    body: { email: other.email, password: PASSWORD },
  });
  assert.notEqual(suspendedLogin.status, 200, 'a suspended account could log in');
  const suspendedRefresh = await call('/auth/refresh', {
    method: 'POST',
    body: { refreshToken: other.refreshToken },
  });
  assert.equal(suspendedRefresh.status, 401, 'a suspended account could refresh its session');
  const suspendedWrite = await call('/reports', {
    method: 'POST',
    token: other.token,
    body: { targetType: 'PROFILE', targetId: host.id, reason: 'HARASSMENT' },
  });
  assert.equal(suspendedWrite.status, 401, 'a suspended access token could write');

  // The suspension notice carries the reason, the end date and a signed appeal
  // link. Filing an appeal must work with no session at all, because
  // suspension revoked every session.
  const suspensionMail = await prisma.emailOutbox.findFirst({
    where: { to: other.email, kind: 'account_suspended' },
    orderBy: { createdAt: 'desc' },
  });
  assert.ok(suspensionMail, 'suspension did not queue a notice email');
  assert.match(suspensionMail.text, /Safety test suspension/);
  assert.match(suspensionMail.text, /\d{4}-\d{2}-\d{2}/, 'the suspension email has no end date');
  const appealToken = suspensionMail.text.match(/appeals\?token=([A-Za-z0-9_.-]+)/)?.[1];
  assert.ok(appealToken, 'the suspension email has no signed appeal link');
  const appealPayload = JSON.parse(
    Buffer.from(appealToken.split('.')[0], 'base64url').toString('utf8')
  ) as { exp: number };
  assert.ok(
    appealPayload.exp > Date.now() + 30 * 24 * 60 * 60 * 1000,
    'an appeal link expires before a long suspension ends'
  );
  const appealFormPage = await call(`/appeals?token=${encodeURIComponent(appealToken)}`);
  assert.equal(appealFormPage.status, 200, 'the appeal page did not open for a suspended member');
  assert.match(appealFormPage.text, /<textarea/);
  // Filing is serialized per member in the database. Five concurrent
  // submissions with one signed link must still create exactly one appeal,
  // otherwise one leaked link is a spam channel against the queue.
  const appealAttempts = await Promise.all(
    Array.from({ length: 5 }, () =>
      call('/appeals', {
        method: 'POST',
        body: {
          token: appealToken,
          message: 'I believe this suspension was a mistake and would like a review.',
        },
      })
    )
  );
  assert.equal(
    appealAttempts.filter((result) => result.status === 201).length,
    1,
    'concurrent filing bypassed the daily appeal limit'
  );
  assert.equal(
    appealAttempts.filter((result) => result.status === 429).length,
    4,
    'concurrent filing did not rate-limit the other attempts'
  );
  const appealId = appealAttempts.find((result) => result.status === 201)!.json.data.id as string;
  const appealQueue = await mod('/appeals');
  const queuedAppeal = appealQueue.json.data.find((row: any) => row.id === appealId);
  assert.ok(queuedAppeal, 'the appeal was missing from the moderator queue');
  // Two moderators deciding the same PENDING appeal at once: one conditional
  // transition wins, the other gets 409 and must not unsuspend, audit, or email.
  const decisionAttempts = await Promise.all([
    mod(`/appeals/${appealId}/reject`, {
      method: 'POST',
      body: { note: 'Reviewed on appeal, decision stands' },
    }),
    mod(`/appeals/${appealId}/reject`, {
      method: 'POST',
      body: { note: 'Second concurrent decision' },
    }),
  ]);
  assert.equal(
    decisionAttempts.filter((result) => result.status === 200).length,
    1,
    'two concurrent appeal decisions both committed'
  );
  assert.equal(
    decisionAttempts.filter((result) => result.status === 409).length,
    1,
    'the losing concurrent appeal decision did not return 409'
  );
  const appealAudit = await prisma.moderationAction.count({
    where: { moderatorId: moderator.id, action: 'APPEAL_REJECTED', targetId: appealId },
  });
  assert.equal(appealAudit, 1, 'the appeal decision was not audited exactly once');
  assert.equal(
    await prisma.emailOutbox.count({
      where: { to: other.email, kind: 'appeal_outcome', dedupeKey: `appeal-outcome:${appealId}` },
    }),
    1,
    'the appeal outcome email was not queued exactly once'
  );
  check(
    'a suspended member can appeal from the signed link, with a concurrent-safe rate limit, queue and audit'
  );

  // The accept branch is the riskier one: it must unsuspend the member, write
  // USER_UNSUSPENDED and APPEAL_ACCEPTED, and send exactly one outcome mail.
  // Cover it with the same signed-link/queue/audit fixture as reject.
  const acceptSuspend = await mod(`/users/${victim.id}/suspend`, {
    method: 'POST',
    body: { days: 2, reason: 'Safety accept suspension' },
  });
  assert.equal(acceptSuspend.status, 200, JSON.stringify(acceptSuspend.json));
  const acceptMail = await prisma.emailOutbox.findFirst({
    where: { to: victim.email, kind: 'account_suspended' },
    orderBy: { createdAt: 'desc' },
  });
  assert.ok(acceptMail, 'the accept fixture did not queue a suspension email');
  const acceptToken = acceptMail.text.match(/appeals\?token=([A-Za-z0-9_.-]+)/)?.[1];
  assert.ok(acceptToken, 'the accept fixture suspension email has no signed appeal link');
  const acceptAppeal = await call('/appeals', {
    method: 'POST',
    body: {
      token: acceptToken,
      message: 'Please review this suspension, I believe it is a mistake.',
    },
  });
  assert.equal(acceptAppeal.status, 201, JSON.stringify(acceptAppeal.json));
  const acceptAppealId = acceptAppeal.json.data.id as string;
  const acceptQueue = await mod('/appeals');
  assert.ok(
    acceptQueue.json.data.some((row: any) => row.id === acceptAppealId),
    'the accepted appeal was missing from the moderator queue'
  );
  const acceptedAppeal = await mod(`/appeals/${acceptAppealId}/accept`, {
    method: 'POST',
    body: { note: 'Accepted after review' },
  });
  assert.equal(acceptedAppeal.status, 200, JSON.stringify(acceptedAppeal.json));
  const victimAfterAccept = await prisma.user.findUnique({
    where: { id: victim.id },
    select: { suspendedAt: true, suspendedUntil: true, suspensionReason: true },
  });
  assert.equal(victimAfterAccept?.suspendedAt, null, 'accepting an appeal did not unsuspend');
  assert.equal(victimAfterAccept?.suspendedUntil, null, 'accepting an appeal left an end date');
  assert.equal(
    victimAfterAccept?.suspensionReason,
    null,
    'accepting an appeal left the suspension reason'
  );
  const acceptedRow = await prisma.moderationAppeal.findUnique({
    where: { id: acceptAppealId },
    select: { status: true, decidedBy: true },
  });
  assert.equal(acceptedRow?.status, 'ACCEPTED');
  assert.equal(acceptedRow?.decidedBy, moderator.id);
  assert.equal(
    await prisma.moderationAction.count({
      where: { moderatorId: moderator.id, action: 'APPEAL_ACCEPTED', targetId: acceptAppealId },
    }),
    1,
    'accepting an appeal was not audited exactly once'
  );
  assert.equal(
    await prisma.moderationAction.count({
      where: { moderatorId: moderator.id, action: 'USER_UNSUSPENDED', targetId: victim.id },
    }),
    1,
    'accepting an appeal did not write exactly one unsuspension audit'
  );
  assert.equal(
    await prisma.emailOutbox.count({
      where: {
        to: victim.email,
        kind: 'appeal_outcome',
        dedupeKey: `appeal-outcome:${acceptAppealId}`,
      },
    }),
    1,
    'accepting an appeal did not queue exactly one outcome email'
  );
  check('accepting an appeal unsuspends, audits both rows and sends one outcome email');

  // An appeal belongs to the suspension it was filed against. If the member
  // is suspended again after filing, an accept must not clear the newer one.
  const staleFirst = await mod(`/users/${host.id}/suspend`, {
    method: 'POST',
    body: { days: 2, reason: 'Safety stale first suspension' },
  });
  assert.equal(staleFirst.status, 200, JSON.stringify(staleFirst.json));
  const staleMail = await prisma.emailOutbox.findFirst({
    where: { to: host.email, kind: 'account_suspended' },
    orderBy: { createdAt: 'desc' },
  });
  assert.ok(staleMail, 'the stale fixture did not queue a suspension email');
  const staleToken = staleMail.text.match(/appeals\?token=([A-Za-z0-9_.-]+)/)?.[1];
  assert.ok(staleToken, 'the stale fixture suspension email has no signed appeal link');
  const staleAppeal = await call('/appeals', {
    method: 'POST',
    body: { token: staleToken, message: 'Please review this first suspension.' },
  });
  assert.equal(staleAppeal.status, 201, JSON.stringify(staleAppeal.json));
  const staleAppealId = staleAppeal.json.data.id as string;
  const staleUnsuspend = await mod(`/users/${host.id}/unsuspend`, { method: 'POST' });
  assert.equal(staleUnsuspend.status, 200, JSON.stringify(staleUnsuspend.json));
  await pause(25);
  const staleSecond = await mod(`/users/${host.id}/suspend`, {
    method: 'POST',
    body: { days: 5, reason: 'Safety newer suspension' },
  });
  assert.equal(staleSecond.status, 200, JSON.stringify(staleSecond.json));
  const staleAccept = await mod(`/appeals/${staleAppealId}/accept`, {
    method: 'POST',
    body: { note: 'Stale acceptance must not clear the new suspension' },
  });
  assert.equal(
    staleAccept.status,
    409,
    'an old appeal accepted a newer, unrelated suspension'
  );
  assert.match(
    String(staleAccept.json.message),
    /suspension changed after this appeal was filed/i,
    'the stale accept did not explain that the suspension changed'
  );
  const stillSuspended = await prisma.user.findUnique({
    where: { id: host.id },
    select: { suspendedAt: true, suspendedUntil: true, suspensionReason: true },
  });
  assert.ok(stillSuspended?.suspendedAt, 'the stale accept lifted the newer suspension');
  assert.equal(stillSuspended?.suspensionReason, 'Safety newer suspension');
  assert.equal(
    await prisma.moderationAction.count({
      where: { action: 'APPEAL_ACCEPTED', targetId: staleAppealId },
    }),
    0,
    'the stale accept wrote an APPEAL_ACCEPTED audit row'
  );
  assert.equal(
    await prisma.emailOutbox.count({
      where: { kind: 'appeal_outcome', dedupeKey: `appeal-outcome:${staleAppealId}` },
    }),
    0,
    'the stale accept queued an outcome email'
  );
  const staleRow = await prisma.moderationAppeal.findUnique({
    where: { id: staleAppealId },
    select: { status: true },
  });
  assert.equal(staleRow?.status, 'PENDING', 'the stale accept changed the appeal status');
  await mod(`/users/${host.id}/unsuspend`, { method: 'POST' });
  check('an old appeal cannot accept and clear a newer suspension');

  // A suspended access token must not authenticate the socket. The socket may
  // connect as a guest, but it cannot join a member conversation or write.
  const suspendedSocketText = `Suspended socket ${RUN_ID}`;
  const suspendedSocket = newSocket(other.token);
  await connectSocket(suspendedSocket);
  const suspendedSocketFrames: any[] = [];
  suspendedSocket.on('receive_message', (frame) => suspendedSocketFrames.push(frame));
  suspendedSocket.emit('join_conversation', suspendedConversationId);
  suspendedSocket.emit('send_message', {
    conversationId: suspendedConversationId,
    text: suspendedSocketText,
  });
  await pause(400);
  assert.equal(
    await prisma.message.count({
      where: { conversationId: suspendedConversationId, text: suspendedSocketText },
    }),
    0,
    'a suspended socket token wrote a message'
  );
  assert.equal(suspendedSocketFrames.length, 0, 'a suspended socket joined a conversation room');
  suspendedSocket.close();

  const guestFeed = await call(`/events?limit=1&_=${Date.now()}`);
  assert.equal(guestFeed.status, 200, 'suspension blocked the public guest feed');
  const suspendedGuestFeed = await call(`/events?limit=1&_=${Date.now()}`, {
    token: other.token,
  });
  assert.equal(
    suspendedGuestFeed.status,
    200,
    'a suspended access token could not browse the public feed as a guest'
  );
  assert.equal(
    suspendedGuestFeed.json.data.some((event: any) => event.isGoing === true),
    false,
    'a suspended token was personalized as an active member'
  );
  await mod(`/users/${other.id}/unsuspend`, { method: 'POST' });
  const afterUnsuspendLogin = await call('/auth/login', {
    method: 'POST',
    body: { email: other.email, password: PASSWORD },
  });
  assert.equal(afterUnsuspendLogin.status, 200, 'an unsuspended account could not log in again');
  const afterUnsuspendMe = await call('/users/me', {
    token: afterUnsuspendLogin.json.data.token,
  });
  assert.equal(afterUnsuspendMe.status, 200, 'the new session after unsuspension did not work');
  check(
    'suspension revokes access, refresh and socket writes, blocks login, and unsuspension restores sign-in while the public feed stays open to guests'
  );

  // Dual ordering at scale: with 200 PENDING reports, the newest and the
  // overdue queues must both be usable without reading rows from an offset
  // that shifts under new reports.
  // The queue must use the first-response window it displays. Probe around the
  // number in /stats instead of hard-coding 24h, so the displayed SLA and the
  // enforced cutoff cannot drift apart (a legacy 24h cutoff with a 2h banner
  // would fail the oldProbe assertion below).
  const slaStats = await mod('/stats');
  assert.equal(slaStats.status, 200, JSON.stringify(slaStats.json));
  const slaHours = slaStats.json.data.sla.firstResponseHours as number;
  const urgentHours = slaStats.json.data.sla.urgentHours as number;
  assert.ok(slaHours >= 1, 'the stats endpoint did not expose a first-response window');
  assert.ok(urgentHours >= 1, 'the stats endpoint did not expose an urgent window');

  const bulkMarker = `bulk-${RUN_ID}`;
  const bulkNow = Date.now();
  const bulkRows: any[] = [];
  for (let index = 0; index < 100; index += 1) {
    bulkRows.push({
      reporterId: host.id,
      targetType: 'PROFILE',
      targetId: bulkMarker,
      targetUserId: guest.id,
      reason: 'OTHER',
      status: 'PENDING',
      createdAt: new Date(bulkNow - index * 60_000),
    });
  }
  for (let index = 0; index < 100; index += 1) {
    bulkRows.push({
      reporterId: host.id,
      targetType: 'PROFILE',
      targetId: bulkMarker,
      targetUserId: guest.id,
      reason: 'OTHER',
      status: 'PENDING',
      createdAt: new Date(
        bulkNow - (slaHours + 2) * 60 * 60 * 1000 - index * 60_000
      ),
    });
  }
  await prisma.report.createMany({ data: bulkRows });
  const probeMarker = `sla-probe-${RUN_ID}`;
  const probeNow = Date.now();
  const oldProbe = await prisma.report.create({
    data: {
      reporterId: host.id,
      targetType: 'PROFILE',
      targetId: probeMarker,
      targetUserId: guest.id,
      reason: 'OTHER',
      status: 'PENDING',
      // Older than every bulk row so the probe stays on the first page.
      createdAt: new Date(probeNow - (slaHours + 11) * 60 * 60 * 1000),
    },
    select: { id: true },
  });
  const freshProbe = await prisma.report.create({
    data: {
      reporterId: host.id,
      targetType: 'PROFILE',
      targetId: probeMarker,
      targetUserId: guest.id,
      reason: 'OTHER',
      status: 'PENDING',
      createdAt: new Date(probeNow - (slaHours / 2) * 60 * 60 * 1000),
    },
    select: { id: true },
  });
  const urgentProbe = await prisma.report.create({
    data: {
      reporterId: host.id,
      targetType: 'PROFILE',
      targetId: probeMarker,
      targetUserId: guest.id,
      reason: 'SAFETY_RISK',
      status: 'PENDING',
      createdAt: new Date(probeNow - (urgentHours + 1) * 60 * 60 * 1000),
    },
    select: { id: true },
  });

  const unreadPage = await mod('/reports?queue=unread&limit=100');
  assert.equal(unreadPage.status, 200, JSON.stringify(unreadPage.json));
  assert.equal(unreadPage.json.data.length, 100, 'the unread queue was not usable at scale');
  assert.ok(
    unreadPage.json.data.every((row: any) => row.readAt === null),
    'the unread queue included an already-read report'
  );
  const unreadStats = await mod('/stats');
  assert.equal(unreadStats.status, 200);
  assert.ok(
    unreadStats.json.data.unreadReports >= 200,
    'the unread stats did not count the 200-report backlog'
  );

  const newestPage = await mod('/reports?queue=newest&limit=20');
  assert.equal(newestPage.status, 200);
  assert.equal(newestPage.json.data.length, 20);
  assert.equal(newestPage.json.hasMore, true);
  assert.ok(
    new Date(newestPage.json.data[0].createdAt).getTime() > bulkNow - 5 * 60 * 1000,
    'the newest queue did not start with the newest report'
  );
  const newestPageTwo = await mod(
    `/reports?queue=newest&limit=20&cursor=${encodeURIComponent(newestPage.json.nextCursor)}`
  );
  assert.equal(newestPageTwo.status, 200, JSON.stringify(newestPageTwo.json));
  const overlap = newestPageTwo.json.data.filter((row: any) =>
    newestPage.json.data.some((first: any) => first.id === row.id)
  );
  assert.equal(overlap.length, 0, 'the newest cursor repeated a row');
  const overduePage = await mod('/reports?queue=overdue&limit=100');
  assert.equal(overduePage.status, 200);
  assert.ok(overduePage.json.data.length >= 100, 'the overdue queue hid overdue reports');
  const slaCutoff = Date.now() - slaHours * 60 * 60 * 1000;
  assert.ok(
    overduePage.json.data.every(
      (row: any) => !row.readAt && new Date(row.createdAt).getTime() < slaCutoff
    ),
    'the overdue queue contained a fresh or already-read report'
  );
  assert.ok(
    new Date(overduePage.json.data[0].createdAt).getTime() <=
      new Date(overduePage.json.data[1].createdAt).getTime(),
    'the overdue queue is not oldest-first'
  );
  assert.ok(
    overduePage.json.data.some((row: any) => row.id === oldProbe.id),
    'the overdue queue did not use the first-response window it displays'
  );

  // Remove the 100 bulk rows and re-check the fresh probe: with the displayed
  // window it must not be overdue, while a shorter legacy cutoff would make it
  // overdue and expose the drift.
  await prisma.report.deleteMany({ where: { targetId: bulkMarker } });
  const overdueAfterDelete = await mod('/reports?queue=overdue&limit=100');
  assert.equal(
    overdueAfterDelete.json.data.some((row: any) => row.id === freshProbe.id),
    false,
    'the overdue cutoff does not match the displayed first-response window'
  );

  // SAFETY_RISK has its own urgent window (default 4h), so it must not wait
  // behind the 24h first-response queue.
  const urgentPage = await mod('/reports?queue=urgent&limit=100');
  assert.equal(urgentPage.status, 200, JSON.stringify(urgentPage.json));
  assert.ok(
    urgentPage.json.data.some((row: any) => row.id === urgentProbe.id),
    'the urgent queue hid a SAFETY_RISK report past the urgent window'
  );
  const urgentStats = await mod('/stats');
  assert.equal(urgentStats.status, 200);
  assert.ok(
    urgentStats.json.data.urgentReports >= 1,
    'the stats endpoint did not count urgent reports'
  );

  await prisma.report.deleteMany({
    where: { targetId: { in: [bulkMarker, probeMarker] } },
  });
  check(
    '200 pending reports keep newest, unread, urgent and overdue visible through a stable cursor and the displayed SLA'
  );

  const hostReview = await call('/users/me/host-review', {
    method: 'POST',
    token: guest.token,
    body: { note: 'Safety approval test' },
  });
  assert.equal(hostReview.status, 202, JSON.stringify(hostReview.json));
  const unverifiedHostEvent = await call('/events', {
    method: 'POST',
    token: guest.token,
    body: {
      title: `Unapproved host ${RUN_ID}`,
      category: 'FIKA',
      startsAt,
      city: 'Stockholm',
      venue: 'Södermalm',
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'Must be rejected until host approval.',
    },
  });
  assert.equal(unverifiedHostEvent.status, 403, 'an unverified host could create an event');
  assert.equal(unverifiedHostEvent.json?.code, 'HOST_VERIFICATION_REQUIRED');
  const reviewList = await mod('/host-reviews');
  assert.equal(reviewList.status, 200);
  const review = reviewList.json.data.find((row: any) => row.userId === guest.id);
  assert.ok(review, 'the host review was not queued');
  const approvedReview = await mod(`/host-reviews/${review.id}/approve`, { method: 'POST' });
  assert.equal(approvedReview.status, 200);
  const approvedHostEvent = await call('/events', {
    method: 'POST',
    token: guest.token,
    body: {
      title: `Approved host ${RUN_ID}`,
      category: 'FIKA',
      startsAt,
      city: 'Stockholm',
      venue: 'Södermalm',
      imageUrl: '/assets/images/event-placeholder.png',
      description: 'Approved host fixture.',
    },
  });
  assert.equal(approvedHostEvent.status, 201, 'the approved host could not create an event');
  const hostAudit = await prisma.moderationAction.count({
    where: { moderatorId: moderator.id, action: 'HOST_REVIEW_APPROVED', targetId: review.id },
  });
  assert.equal(hostAudit, 1, 'host approval was not audited');
  assert.ok(
    await prisma.notification.findFirst({
      where: { userId: guest.id, type: 'HOST_REVIEW_APPROVED' },
    }),
    'host approval did not notify the member in-app'
  );
  assert.ok(
    await prisma.emailOutbox.findFirst({
      where: {
        to: guest.email,
        kind: 'host_review_outcome',
        dedupeKey: `host-review-outcome:${review.id}`,
      },
    }),
    'host approval did not queue the outcome email'
  );

  // A later rejection must not revoke an override the account already holds
  // for an unrelated reason (here: the earlier approval). The request never
  // owned the flag, so it may only grant it.
  const secondReview = await prisma.hostReviewRequest.create({
    data: { userId: guest.id, note: 'Second review after an unrelated override' },
  });
  const rejectedReview = await mod(`/host-reviews/${secondReview.id}/reject`, { method: 'POST' });
  assert.equal(rejectedReview.status, 200, JSON.stringify(rejectedReview.json));
  const afterReject = await prisma.user.findUnique({
    where: { id: guest.id },
    select: { canHostOverride: true },
  });
  assert.equal(
    afterReject?.canHostOverride,
    true,
    'a rejected request cleared an unrelated hosting override'
  );
  assert.ok(
    await prisma.notification.findFirst({
      where: { userId: guest.id, type: 'HOST_REVIEW_REJECTED' },
    }),
    'host rejection did not notify the member in-app'
  );
  check('host review approval is audited, notifies, and a rejection cannot clear an unrelated override');

  const beforeResend = await prisma.emailOutbox.findMany({
    where: { to: guest.email, kind: 'auth_verify' },
    select: { dedupeKey: true },
  });
  const resendOne = await call('/auth/resend-verification', {
    method: 'POST',
    token: guest.token,
    body: { lang: 'en' },
  });
  const resendTwo = await call('/auth/resend-verification', {
    method: 'POST',
    token: guest.token,
    body: { lang: 'en' },
  });
  assert.equal(resendOne.status, 200, JSON.stringify(resendOne.json));
  assert.equal(resendTwo.status, 200, JSON.stringify(resendTwo.json));
  const afterResend = await prisma.emailOutbox.findMany({
    where: { to: guest.email, kind: 'auth_verify' },
    select: { dedupeKey: true },
  });
  const newKeys = afterResend
    .map((row) => row.dedupeKey)
    .filter((key) => !beforeResend.some((old) => old.dedupeKey === key));
  assert.equal(newKeys.length, 2, 'resend reused an old enqueue dedupe key');
  assert.equal(new Set(newKeys).size, 2, 'resend produced duplicate dedupe keys');
  check('each resend creates a fresh token/dedupe key and the outbox never silently dedupes it away');

  const cleanupEvents = await prisma.event.findMany({
    where: { title: { contains: RUN_ID } },
    select: { id: true },
  });
  await prisma.event.deleteMany({ where: { id: { in: cleanupEvents.map((e) => e.id) } } });
  await prisma.moderationAction.deleteMany({ where: { moderatorId: moderator.id } });
  await prisma.moderatorAuthEvent.deleteMany({ where: { email: modEmail } });
  await prisma.moderator.delete({ where: { id: moderator.id } });
  // Two concurrent report decisions must not both enforce. The conditional
  // claim and the hide/suspend now live in one transaction, so the losing
  // resolve cannot suspend the member it named while returning 409.
  const resolveRace = await prisma.report.create({
    data: {
      reporterId: host.id,
      targetType: 'PROFILE',
      targetId: `resolve-race-${RUN_ID}`,
      targetUserId: guest.id,
      reason: 'OTHER',
      status: 'PENDING',
    },
    select: { id: true },
  });
  // The shared moderator fixture is already removed by the cleanup above, so
  // this decision race uses its own moderator and removes it afterwards.
  const raceModEmail = `safety.race.moderator.${RUN_ID}@example.test`;
  const raceEnrollment = createEnrollment(raceModEmail);
  const raceModerator = await prisma.moderator.create({
    data: {
      email: raceModEmail,
      passwordHash: await bcrypt.hash(moderatorPassword, 4),
      name: `Safety race moderator ${RUN_ID}`,
      mfaEnabled: true,
      totpSecretEnc: raceEnrollment.encryptedSecret,
      recoveryCodeHashes: raceEnrollment.recoveryCodeHashes,
      mfaEnrolledAt: new Date(),
    },
  });
  const raceLogin = await call('/moderation/auth/login', {
    method: 'POST',
    body: { email: raceModEmail, password: moderatorPassword },
  });
  assert.equal(raceLogin.status, 200, JSON.stringify(raceLogin.json));
  const raceMfa = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: { challengeToken: raceLogin.json.data.challengeToken, code: totpCode(raceEnrollment.secret) },
  });
  assert.equal(raceMfa.status, 200, JSON.stringify(raceMfa.json));
  const raceToken = raceMfa.json.data.token as string;
  const raceReauth = await call('/moderation/auth/reauth', {
    method: 'POST',
    token: raceToken,
    body: { password: moderatorPassword, code: raceEnrollment.recoveryCodes[0] },
  });
  assert.equal(raceReauth.status, 200, JSON.stringify(raceReauth.json));
  const raceMod = async (path: string, init: { method?: string; body?: unknown } = {}) =>
    call(`/moderation${path}`, { ...init, token: raceToken });
  const resolveRaceAttempts = await Promise.all([
    raceMod(`/reports/${resolveRace.id}/resolve`, {
      method: 'POST',
      body: {
        note: 'Resolve race A',
        suspendUserId: outsider.id,
        suspensionDays: 1,
        suspensionReason: 'Concurrent resolve suspension A',
      },
    }),
    raceMod(`/reports/${resolveRace.id}/resolve`, {
      method: 'POST',
      body: {
        note: 'Resolve race B',
        suspendUserId: victim.id,
        suspensionDays: 1,
        suspensionReason: 'Concurrent resolve suspension B',
      },
    }),
  ]);
  assert.equal(
    resolveRaceAttempts.filter((result) => result.status === 200).length,
    1,
    'two concurrent report resolutions both committed: ' +
      JSON.stringify(resolveRaceAttempts.map((result) => result.status))
  );
  assert.equal(
    resolveRaceAttempts.filter((result) => result.status === 409).length,
    1,
    'the losing concurrent report resolution did not return 409'
  );
  assert.equal(
    await prisma.user.count({
      where: { id: { in: [outsider.id, victim.id] }, suspendedAt: { not: null } },
    }),
    1,
    'the losing report resolution still suspended the member it named'
  );
  assert.equal(
    await prisma.moderationAction.count({
      where: { action: 'REPORT_RESOLVED', targetId: resolveRace.id },
    }),
    1,
    'a concurrent report resolution wrote more than one audit row'
  );
  assert.equal(
    await prisma.notification.count({
      where: { userId: host.id, type: 'REPORT_RESOLVED', data: { contains: resolveRace.id } },
    }),
    1,
    'a concurrent report resolution notified the reporter more than once'
  );
  assert.equal(
    await prisma.emailOutbox.count({
      where: { kind: 'report_outcome', dedupeKey: `report-outcome:${resolveRace.id}` },
    }),
    1,
    'a concurrent report resolution queued the outcome email more than once'
  );
  await prisma.report.delete({ where: { id: resolveRace.id } });
  await prisma.user.updateMany({
    where: { id: { in: [outsider.id, victim.id] } },
    data: {
      suspendedAt: null,
      suspendedUntil: null,
      suspensionReason: null,
      suspendedBy: null,
    },
  });
  await prisma.moderationAction.deleteMany({ where: { moderatorId: raceModerator.id } });
  await prisma.moderatorAuthEvent.deleteMany({ where: { email: raceModEmail } });
  await prisma.moderator.delete({ where: { id: raceModerator.id } });
  check('concurrent report decisions cannot both enforce, notify or audit');

  // Erasing an account must also erase appeal text and the safety alert copy,
  // not only the profile fields. Both rows are member-authored free text.
  const hostPasswordRow = await prisma.user.findUnique({
    where: { id: host.id },
    select: { password: true },
  });
  const erasable = await prisma.user.create({
    data: {
      email: `erase.${RUN_ID}@example.test`,
      password: hostPasswordRow?.password ?? undefined,
      name: `Erasable ${RUN_ID}`,
      city: 'Stockholm',
      avatarUrl: '/assets/images/avatar-placeholder.png',
      isVerified: true,
    },
    select: { id: true, email: true },
  });
  try {
    const eraseLogin = await call('/auth/login', {
      method: 'POST',
      body: { email: erasable.email!, password: PASSWORD },
    });
    assert.equal(eraseLogin.status, 200, JSON.stringify(eraseLogin.json));
    const erasableAppeal = await prisma.moderationAppeal.create({
      data: {
        userId: erasable.id,
        suspensionReason: `Suspension note ${RUN_ID}`,
        message: `Appeal text ${RUN_ID}`,
      },
      select: { id: true },
    });
    const appealMailKey = `appeal:${erasableAppeal.id}`;
    await prisma.emailOutbox.create({
      data: {
        to: 'safety@example.test',
        subject: 'Appeal alert',
        text: `Appeal alert text ${RUN_ID}`,
        kind: 'safety_appeal',
        dedupeKey: appealMailKey,
      },
    });
    const erase = await call('/users/me', {
      method: 'DELETE',
      token: eraseLogin.json.data.token,
      body: { password: PASSWORD },
    });
    assert.equal(erase.status, 200, JSON.stringify(erase.json));
    assert.equal(
      await prisma.moderationAppeal.count({ where: { userId: erasable.id } }),
      0,
      'account erasure left the appeal text behind'
    );
    assert.equal(
      await prisma.emailOutbox.count({ where: { dedupeKey: appealMailKey } }),
      0,
      'account erasure left the safety appeal alert queued'
    );
  } finally {
    // Erasure is a soft delete and clears the email, so the prefix sweep
    // cannot own this row on a failed assertion. The fixture removes only
    // the account it created, in a finally, whether the test passed or failed.
    await deleteTestUsers(prisma, [erasable.id]);
  }
  check('account erasure removes appeal text and its safety alert email');

  // Authorization boundaries that are independent of the feature flows above.
  // A route can be functionally correct while another member's id still works,
  // so these checks target the negative paths directly. Earlier suspension
  // flows revoked the original sessions, so every principal logs in afresh.
  const loginToken = async (email: string): Promise<string> => {
    const result = await call('/auth/login', {
      method: 'POST',
      body: { email, password: PASSWORD },
    });
    assert.equal(result.status, 200, `fresh login for ${email}: ${result.text}`);
    return result.json.data.token as string;
  };
  const guestToken = await loginToken(guest.email);
  const hostToken = await loginToken(host.email);
  const otherToken = await loginToken(other.email);
  const outsiderToken = await loginToken(outsider.email);
  const victimToken = await loginToken(victim.email);
  const unauthenticatedPrivateRoutes: Array<{ method: string; path: string; body?: unknown }> = [
    { method: 'GET', path: '/users/me' },
    { method: 'GET', path: '/users/me/export' },
    { method: 'GET', path: '/users/me/sessions' },
    { method: 'GET', path: '/users/me/blocks' },
    { method: 'GET', path: '/users/nearby' },
    { method: 'GET', path: '/users/random' },
    { method: 'GET', path: '/notifications' },
    { method: 'GET', path: '/invites' },
    { method: 'GET', path: '/chat/conversations' },
    { method: 'POST', path: '/reports', body: {} },
  ];
  for (const route of unauthenticatedPrivateRoutes) {
    const denied = await call(route.path, {
      method: route.method,
      ...(route.body === undefined ? {} : { body: route.body }),
    });
    assert.equal(
      denied.status,
      401,
      `${route.method} ${route.path} without a session returned ${denied.status}`
    );
  }
  const memberOnModeration = await call('/moderation/reports', { token: guestToken });
  assert.ok(
    [401, 403].includes(memberOnModeration.status),
    'a member token authorized a moderator route'
  );
  const anonymousOnModeration = await call('/moderation/me');
  assert.ok(
    [401, 403].includes(anonymousOnModeration.status),
    'an anonymous request authorized a moderator route'
  );
  const moderatorOnMember = await call('/users/me', { token: modToken });
  assert.equal(moderatorOnMember.status, 401, 'a moderator token authorized a member route');
  check('private routes reject anonymous callers and the member/moderator principals do not cross');

  // Sessions and notifications are owner-scoped. The attacker's request must
  // not reveal whether another member's id exists, and the owner's row must
  // remain untouched.
  const victimSessionToken = victimToken;
  const victimSessions = await call('/users/me/sessions', { token: victimSessionToken });
  assert.equal(victimSessions.status, 200);
  const victimCurrentSession = victimSessions.json.data.find((row: any) => row.current === true);
  assert.ok(victimCurrentSession, 'the new member session was not listed as current');
  const foreignSessionRevoke = await call(`/users/me/sessions/${victimCurrentSession.id}`, {
    method: 'DELETE',
    token: guestToken,
  });
  assert.equal(foreignSessionRevoke.status, 404, 'another member revoked a session by id');
  const victimStillValid = await call('/users/me', { token: victimSessionToken });
  assert.equal(victimStillValid.status, 200, 'a foreign session revoke invalidated the owner session');

  const victimNotice = await prisma.notification.create({
    data: {
      userId: victim.id,
      type: 'EVENT_UPDATED',
      data: JSON.stringify({ fixture: `authorization-${RUN_ID}` }),
    },
    select: { id: true },
  });
  const foreignMarkRead = await call(`/notifications/${victimNotice.id}/read`, {
    method: 'PATCH',
    token: guestToken,
  });
  assert.equal(foreignMarkRead.status, 404, 'another member marked a notification read');
  const foreignReadAll = await call('/notifications/read-all', {
    method: 'POST',
    token: guestToken,
  });
  assert.equal(foreignReadAll.status, 200);
  const untouchedNotice = await prisma.notification.findUniqueOrThrow({
    where: { id: victimNotice.id },
    select: { readAt: true },
  });
  assert.equal(untouchedNotice.readAt, null, 'read-all touched another member notification');
  const ownerMarkRead = await call(`/notifications/${victimNotice.id}/read`, {
    method: 'PATCH',
    token: victimSessionToken,
  });
  assert.equal(ownerMarkRead.status, 200, 'the owner could not mark their notification read');
  // Revoke a disposable third session, leaving victimSessionToken available
  // for the invitation and re-auth checks below.
  const revocableToken = await loginToken(victim.email);
  const revocableSessions = await call('/users/me/sessions', { token: revocableToken });
  const revocableSession = revocableSessions.json.data.find((row: any) => row.current === true);
  assert.ok(revocableSession, 'the disposable member session was not listed');
  const ownerRevoke = await call(`/users/me/sessions/${revocableSession.id}`, {
    method: 'DELETE',
    token: revocableToken,
  });
  assert.equal(ownerRevoke.status, 200, 'the owner could not revoke their own session');
  check('session and notification mutations are scoped to the authenticated owner');

  // Participant/recipient/host checks. These rows already exist from the
  // feature flows above; the outsider never joined them.
  const outsiderConversations = await call('/chat/conversations', { token: outsiderToken });
  assert.equal(outsiderConversations.status, 200);
  assert.equal(
    outsiderConversations.json.data.some((row: any) => row.id === conversationId),
    false,
    'a foreign conversation appeared in the outsider list'
  );
  const foreignHistory = await call(`/chat/conversations/${conversationId}/messages`, {
    token: outsiderToken,
  });
  assert.equal(foreignHistory.status, 403, 'an outsider read a private conversation');
  const foreignSend = await call(`/chat/conversations/${conversationId}/messages`, {
    method: 'POST',
    token: outsiderToken,
    body: { text: `unauthorized ${RUN_ID}` },
  });
  assert.equal(foreignSend.status, 403, 'an outsider wrote into a private conversation');
  assert.equal(
    await prisma.message.count({ where: { conversationId, senderId: outsider.id } }),
    0,
    'the rejected message was persisted'
  );

  const receivedInvites = await call('/invites?type=received', { token: guestToken });
  assert.equal(receivedInvites.status, 200);
  assert.ok(
    receivedInvites.json.data.every((row: any) => row.recipientId === guest.id),
    'the received inbox contained an invitation for another member'
  );
  const sentInvites = await call('/invites?type=sent', { token: guestToken });
  assert.equal(sentInvites.status, 200);
  assert.ok(
    sentInvites.json.data.every((row: any) => row.sender.id === guest.id),
    'the sent inbox contained an invitation from another member'
  );

  const declineTarget = await call('/invites', {
    method: 'POST',
    token: victimSessionToken,
    body: { recipientId: outsider.id, type: 'PLAN', planType: 'Fika' },
  });
  assert.equal(declineTarget.status, 201, JSON.stringify(declineTarget.json));
  const foreignDecline = await call(`/invites/${declineTarget.json.data.id}/decline`, {
    method: 'PATCH',
    token: guestToken,
  });
  assert.equal(foreignDecline.status, 404, 'a non-recipient declined an invitation');
  assert.equal(
    (
      await prisma.invite.findUniqueOrThrow({
        where: { id: declineTarget.json.data.id },
        select: { status: true },
      })
    ).status,
    'PENDING',
    'a rejected decline changed the invitation'
  );
  const ownerDecline = await call(`/invites/${declineTarget.json.data.id}/decline`, {
    method: 'PATCH',
    token: outsiderToken,
  });
  assert.equal(ownerDecline.status, 200, 'the recipient could not decline their invitation');

  const acceptTarget = await call('/invites', {
    method: 'POST',
    token: hostToken,
    body: { recipientId: other.id, type: 'PLAN', planType: 'Fika' },
  });
  assert.equal(acceptTarget.status, 201, JSON.stringify(acceptTarget.json));
  const foreignAccept = await call(`/invites/${acceptTarget.json.data.id}/accept`, {
    method: 'PATCH',
    token: guestToken,
  });
  assert.equal(foreignAccept.status, 403, 'a non-recipient accepted an invitation');
  assert.equal(
    (
      await prisma.invite.findUniqueOrThrow({
        where: { id: acceptTarget.json.data.id },
        select: { status: true },
      })
    ).status,
    'PENDING',
    'a rejected accept unlocked the invitation'
  );
  const ownerAcceptTargetDecline = await call(`/invites/${acceptTarget.json.data.id}/decline`, {
    method: 'PATCH',
    token: otherToken,
  });
  assert.equal(ownerAcceptTargetDecline.status, 200);

  // The shared event fixtures were deleted mid-suite; create a disposable
  // host-owned event for the non-host and self-report checks.
  const authzEvent = await directEvent(
    host.id,
    'authorization boundary',
    new Date(Date.now() + 24 * 60 * 60 * 1000),
    new Date(Date.now() + 25 * 60 * 60 * 1000)
  );
  const foreignPatch = await call(`/events/${authzEvent.id}`, {
    method: 'PATCH',
    token: guestToken,
    body: {},
  });
  assert.equal(foreignPatch.status, 403, 'a non-host edited an event');
  const foreignCancel = await call(`/events/${authzEvent.id}`, {
    method: 'DELETE',
    token: guestToken,
    body: { reason: 'unauthorized' },
  });
  assert.equal(foreignCancel.status, 403, 'a non-host cancelled an event');

  const selfProfileReport = await call('/reports', {
    method: 'POST',
    token: guestToken,
    body: { targetType: 'PROFILE', targetId: guest.id, reason: 'HARASSMENT' },
  });
  assert.equal(selfProfileReport.status, 400, 'a member reported their own profile');
  const selfEventReport = await call('/reports', {
    method: 'POST',
    token: hostToken,
    body: { targetType: 'EVENT', targetId: authzEvent.id, reason: 'HARASSMENT' },
  });
  assert.equal(selfEventReport.status, 400, 'a host reported their own event');
  await prisma.event.delete({ where: { id: authzEvent.id } });
  check('chat, invitation, event and report mutations reject non-participants and self-targets');

  // The re-auth gate is applied per route, not only on the hide endpoint. A
  // fresh password+MFA login creates a session but must not authorize any
  // destructive action until /auth/reauth is called. The main fixture
  // moderator was removed by the earlier cleanup, so use a disposable one.
  const authzModEmail = `safety.authz.moderator.${RUN_ID}@example.test`;
  const authzModPassword = `Authz-${PASSWORD}`;
  const authzEnrollment = createEnrollment(authzModEmail);
  const authzModerator = await prisma.moderator.create({
    data: {
      email: authzModEmail,
      passwordHash: await bcrypt.hash(authzModPassword, 4),
      name: `Safety authz moderator ${RUN_ID}`,
      mfaEnabled: true,
      totpSecretEnc: authzEnrollment.encryptedSecret,
      recoveryCodeHashes: authzEnrollment.recoveryCodeHashes,
      mfaEnrolledAt: new Date(),
    },
  });
  const stepLogin = await call('/moderation/auth/login', {
    method: 'POST',
    body: { email: authzModEmail, password: authzModPassword },
  });
  assert.equal(stepLogin.status, 200, JSON.stringify(stepLogin.json));
  const stepMfa = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: {
      challengeToken: stepLogin.json.data.challengeToken,
      code: totpCode(authzEnrollment.secret),
    },
  });
  assert.equal(stepMfa.status, 200, JSON.stringify(stepMfa.json));
  const stepToken: string = stepMfa.json.data.token;
  const destructiveRoutes: Array<{ path: string; body: unknown }> = [
    { path: `/users/${victim.id}/suspend`, body: { days: 1, reason: 'reauth boundary probe' } },
    { path: `/reports/${report.json.data.id}/resolve`, body: {} },
    { path: `/host-reviews/${review.id}/approve`, body: {} },
    { path: `/appeals/${appealId}/reject`, body: {} },
  ];
  for (const route of destructiveRoutes) {
    const denied = await call(`/moderation${route.path}`, {
      method: 'POST',
      token: stepToken,
      body: route.body,
    });
    assert.equal(
      denied.status,
      403,
      `POST /moderation${route.path} without re-auth returned ${denied.status}`
    );
    assert.equal(denied.json?.code, 'REAUTH_REQUIRED');
  }
  assert.equal(
    (await call('/users/me', { token: victimSessionToken })).status,
    200,
    'a rejected destructive action suspended the member'
  );
  const stepLogout = await call('/moderation/auth/logout', {
    method: 'POST',
    token: stepToken,
  });
  assert.equal(stepLogout.status, 200);
  await prisma.moderatorAuthEvent.deleteMany({ where: { email: authzModEmail } });
  await prisma.moderationAction.deleteMany({ where: { moderatorId: authzModerator.id } });
  await prisma.moderator.delete({ where: { id: authzModerator.id } });
  check('every destructive moderator route requires a separate re-authentication');

  // Blocking is mutual for visibility, but the unblock write is scoped to the
  // member who created the block; a third party cannot clear it.
  const blockResult = await call(`/users/${outsider.id}/block`, {
    method: 'POST',
    token: otherToken,
  });
  assert.equal(blockResult.status, 201, JSON.stringify(blockResult.json));
  const blockedProfile = await call(`/users/${other.id}`, { token: outsiderToken });
  assert.equal(blockedProfile.status, 404, 'a blocked member still saw the blocker profile');
  const outsiderBlocks = await call('/users/me/blocks', { token: outsiderToken });
  assert.equal(
    outsiderBlocks.json.data.some((row: any) => row.user.id === other.id),
    false,
    'another member block appeared in the wrong block list'
  );
  const foreignUnblock = await call(`/users/${other.id}/block`, {
    method: 'DELETE',
    token: outsiderToken,
  });
  assert.equal(foreignUnblock.status, 200);
  assert.ok(
    await prisma.block.findUnique({
      where: { blockerId_blockedId: { blockerId: other.id, blockedId: outsider.id } },
    }),
    'a non-blocker removed another member block'
  );
  const ownerBlocks = await call('/users/me/blocks', { token: otherToken });
  assert.ok(
    ownerBlocks.json.data.some((row: any) => row.user.id === outsider.id),
    'the blocker could not see their own block'
  );
  const ownerUnblock = await call(`/users/${outsider.id}/block`, {
    method: 'DELETE',
    token: otherToken,
  });
  assert.equal(ownerUnblock.status, 200);
  assert.equal(
    (await call(`/users/${other.id}`, { token: outsiderToken })).status,
    200,
    'unblocking did not restore the profile'
  );
  check('blocking is mutual for visibility and only the blocker can remove it');

  // The provider webhook is a shared-secret boundary, not a member route. The
  // unconfigured test server must refuse it without writing a suppression row.
  const webhookEmail = `webhook.${RUN_ID}@example.test`;
  const suppressionBefore = await prisma.emailSuppression.count({
    where: { email: webhookEmail },
  });
  const unsignedWebhook = await call('/webhooks/email', {
    method: 'POST',
    body: { type: 'complaint', email: webhookEmail },
  });
  assert.ok(
    [401, 503].includes(unsignedWebhook.status),
    `an unsigned webhook returned ${unsignedWebhook.status}`
  );
  assert.equal(
    await prisma.emailSuppression.count({ where: { email: webhookEmail } }),
    suppressionBefore,
    'an unsigned webhook wrote a suppression row'
  );
  check('unsigned provider webhooks are rejected without side effects');

  const removed = await deleteTestUsers(prisma, [
    host.id,
    guest.id,
    other.id,
    outsider.id,
    victim.id,
  ]);
  console.log(`  Removed ${removed} safety fixture accounts.`);
  console.log(`\n✓ All ${checks.length} safety/access checks passed.`);
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error('\n✗ Safety/access suite failed:\n');
  console.error(err);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});