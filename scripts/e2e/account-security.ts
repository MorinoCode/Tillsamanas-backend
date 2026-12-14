/**
 * Phase 7 acceptance: account security and identity.
 *
 *   npm run test:e2e:security
 *
 * The wrapper (scripts/e2e/run-security-tests.sh) starts a disposable
 * PostgreSQL, applies every migration, then this file boots the real Express
 * app on a loopback port. It never touches the developer's database.
 *
 * Proves: password change keeps only the current session; member session
 * list/revoke/revoke-others; first-seen device alert and its 365-day window;
 * two-sided single-use email change; no account enumeration; member/moderation
 * route isolation; and the security audit trail. It also drives member MFA end
 * to end against the real database: TOTP enrollment/confirmation, challenge-only
 * login with no session, wrong-code rejection, TOTP replay, challenge lockout,
 * single-use recovery, a real WebAuthn registration/assertion (software
 * authenticator, real @simplewebauthn verification), and disable with session
 * revocation. A second app instance then repeats the factor gate in cookie mode
 * and proves the challenge sets no Set-Cookie. The wrapper's second process
 * (account-security-rate-limit.ts) proves the 10/hour boundary with the limiter
 * enabled; this suite disables rate limits so it can create many fixtures.
 * `.github/workflows/integration.yml` runs this wrapper nightly and on demand.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';
import { createApp } from '../../src/app';
import { config } from '../../src/config';
import { prisma } from '../../src/db/prisma';
import { deleteTestUsers } from '../cleanup-test-users';
import {
  assertionResponse,
  createSoftwarePasskey,
  registrationResponse,
} from './support/softwareWebauthn';
import { createEnrollment, hashRecoveryCodes, totpCode } from '../../src/services/moderatorMfa';
import { REFRESH_COOKIE_NAME } from '../../src/services/refreshCookie';
import {
  KNOWN_DEVICE_TTL_MS,
  pruneKnownDevices,
} from '../../src/services/devices';
import { pruneEmailChangeRequests } from '../../src/services/emailChange';
import {
  SECURITY_EVENT_RETENTION_MS,
  pruneSecurityEvents,
} from '../../src/services/securityAudit';

const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PASSWORD = 'Security-e2e-passw0rd!';
const NEW_PASSWORD = 'Security-e2e-new-passw0rd!';
const A_OLD = `security.a.${RUN_ID}@example.test`;
const A_NEW = `security.a.new.${RUN_ID}@example.test`;
const A_EXPIRED = `security.a.expired.${RUN_ID}@example.test`;
const A_CANCELLED = `security.a.cancelled.${RUN_ID}@example.test`;
const A_FRESH = `security.a.fresh.${RUN_ID}@example.test`;
const B_EMAIL = `security.b.${RUN_ID}@example.test`;
const R_EMAIL = `security.reset.${RUN_ID}@example.test`;
const R_NEW = `security.reset.new.${RUN_ID}@example.test`;
const C_EMAIL = `security.conflict.${RUN_ID}@example.test`;
const C_TARGET = `security.conflict.taken.${RUN_ID}@example.test`;
const Q_EMAIL = `security.race.${RUN_ID}@example.test`;
const Q_TARGET = `security.race.target.${RUN_ID}@example.test`;
const L_EMAIL = `security.legacy.${RUN_ID}@example.test`;
const L_MIXED = `Security.Legacy.${RUN_ID}@Example.Test`;
const L_NEW = `security.legacy.new.${RUN_ID}@example.test`;
const MOD_EMAIL = `security.mod.${RUN_ID}@example.test`;
const M_EMAIL = `security.mfa.${RUN_ID}@example.test`;
const M_LOCK_EMAIL = `security.mfa.lock.${RUN_ID}@example.test`;
const M_COOKIE_EMAIL = `security.mfa.cookie.${RUN_ID}@example.test`;

let checks = 0;
function pass(message: string): void {
  checks += 1;
  console.log(`PASS ${checks}: ${message}`);
}
function numbered(message: string): string {
  return `check ${checks + 1}: ${message}`;
}
function ok(value: unknown, message: string): asserts value {
  assert.ok(value, numbered(message));
  pass(message);
}
function equal<T>(actual: T, expected: T, message: string): void {
  assert.equal(actual, expected, numbered(`${message} (got ${JSON.stringify(actual)})`));
  pass(message);
}

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}

let origin = '';
let server: http.Server | undefined;

// Test seam: pause the confirmation transaction before its first statement so
// the harness can interleave a real password change. This lives only in the
// e2e process; production code has no sleep or test hook.
const originalTransaction = prisma.$transaction.bind(prisma);
let pauseNextTransaction = false;
let transactionPaused: (() => void) | null = null;
let transactionGate: Promise<void> | null = null;
(prisma as any).$transaction = async (...args: any[]) => {
  if (pauseNextTransaction) {
    pauseNextTransaction = false;
    transactionPaused?.();
    await transactionGate;
  }
  return (originalTransaction as (...a: any[]) => any)(...args);
};

function sleepUntilNextTotpStep(): Promise<void> {
  const now = Date.now();
  return sleep(30_000 - (now % 30_000) + 200);
}

function call(
  path: string,
  init: {
    method?: string;
    token?: string | null;
    body?: unknown;
    headers?: Record<string, string>;
  } = {}
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const payload = init.body === undefined ? undefined : JSON.stringify(init.body);
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(init.headers || {}),
    };
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }

    const req = http.request(
      {
        host: '127.0.0.1',
        port: (server!.address() as AddressInfo).port,
        path: `/api/v1${path}`,
        method: init.method || 'GET',
        headers,
        agent: false,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          let json: any = null;
          try {
            json = JSON.parse(body);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, body, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function register(
  email: string,
  deviceId: string
): Promise<{ id: string; token: string; refreshToken: string }> {
  const response = await call('/auth/register', {
    method: 'POST',
    headers: { 'x-device-id': deviceId },
    body: {
      email,
      password: PASSWORD,
      name: `Security ${RUN_ID}`,
      city: 'Stockholm',
      age: 30,
      acceptGuidelines: true,
      lang: 'en',
    },
  });
  equal(response.status, 201, `register ${email} -> 201`);
  return {
    id: response.json.data.user.id as string,
    token: response.json.data.token as string,
    refreshToken: response.json.data.refreshToken as string,
  };
}

async function login(
  email: string,
  password: string,
  deviceId: string
): Promise<HttpResponse> {
  return call('/auth/login', {
    method: 'POST',
    headers: { 'x-device-id': deviceId },
    body: { email, password, lang: 'en' },
  });
}

async function waitForOutbox(
  kind: string,
  to: string,
  since: number
): Promise<{ id: string; text: string }> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const row = await prisma.emailOutbox.findFirst({
      where: { kind, to, createdAt: { gte: new Date(since) } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, text: true },
    });
    if (row) return row;
    await sleep(100);
  }
  throw new Error(`No ${kind} outbox row for ${to} since ${new Date(since).toISOString()}`);
}

/** Legacy email rows may differ in case; the outbox `to` is not normalized. */
async function waitForOutboxForUser(
  kind: string,
  userId: string,
  since: number
): Promise<{ id: string; text: string }> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const row = await prisma.emailOutbox.findFirst({
      where: { kind, userId, createdAt: { gte: new Date(since) } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, text: true },
    });
    if (row) return row;
    await sleep(100);
  }
  throw new Error(`No ${kind} outbox row for user ${userId} since ${new Date(since).toISOString()}`);
}

function tokenFromText(text: string): string {
  const match = text.match(/[?&]token=([a-f0-9]{32,})/);
  assert.ok(match, 'confirmation email contains a token');
  return match[1];
}

async function outboxCount(kind: string, to: string, since: number): Promise<number> {
  return prisma.emailOutbox.count({
    where: { kind, to, createdAt: { gte: new Date(since) } },
  });
}

async function cleanup(): Promise<void> {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  try {
    const users = await prisma.user.findMany({
      where: {
        email: {
          in: [
            A_OLD, A_NEW, A_EXPIRED, A_CANCELLED, A_FRESH, B_EMAIL,
            R_EMAIL, R_NEW, C_EMAIL, C_TARGET, Q_EMAIL, Q_TARGET,
            L_EMAIL, L_MIXED, L_NEW, M_EMAIL, M_LOCK_EMAIL, M_COOKIE_EMAIL,
          ],
        },
      },
      select: { id: true },
    });
    if (users.length > 0) {
      await deleteTestUsers(prisma, users.map((user) => user.id));
    }
    await prisma.emailOutbox.deleteMany({
      where: {
        OR: [
          { to: A_OLD },
          { to: A_NEW },
          { to: A_EXPIRED },
          { to: A_CANCELLED },
          { to: A_FRESH },
          { to: B_EMAIL },
          { to: R_EMAIL },
          { to: R_NEW },
          { to: C_EMAIL },
          { to: C_TARGET },
          { to: Q_EMAIL },
          { to: Q_TARGET },
          { to: L_EMAIL },
          { to: L_MIXED },
          { to: L_NEW },
          { to: M_EMAIL },
          { to: M_LOCK_EMAIL },
          { to: M_COOKIE_EMAIL },
        ],
      },
    });
    const moderators = await prisma.moderator.findMany({
      where: { email: MOD_EMAIL },
      select: { id: true },
    });
    if (moderators.length > 0) {
      const ids = moderators.map((moderator) => moderator.id);
      await prisma.moderatorAuthEvent.deleteMany({ where: { moderatorId: { in: ids } } });
      await prisma.moderatorSession.deleteMany({ where: { moderatorId: { in: ids } } });
      await prisma.moderatorMfaChallenge.deleteMany({ where: { moderatorId: { in: ids } } });
      await prisma.moderator.deleteMany({ where: { id: { in: ids } } });
    }
  } finally {
    await prisma.$disconnect();
  }
}

async function run(): Promise<void> {
  // --- register / known device -------------------------------------------
  const a = await register(A_OLD, 'device-a-0001');
  equal(
    await prisma.knownDevice.count({ where: { userId: a.id } }),
    1,
    'registration seeds exactly one known device'
  );
  equal(
    await outboxCount('security_new_device', A_OLD, Date.now() - 60_000),
    0,
    'registration does not send a new-device alert for its own device'
  );

  const aSame = await login(A_OLD, PASSWORD, 'device-a-0001');
  equal(aSame.status, 200, 'login from the registration device succeeds');
  equal(
    await prisma.knownDevice.count({ where: { userId: a.id } }),
    1,
    'a known device is not duplicated'
  );
  const alertsBefore = await outboxCount('security_new_device', A_OLD, Date.now() - 60_000);

  const aDeviceB = await login(A_OLD, PASSWORD, 'device-b-0002');
  equal(aDeviceB.status, 200, 'login from a new device succeeds');
  const firstDeviceAlert = await waitForOutbox('security_new_device', A_OLD, Date.now() - 60_000);
  ok(firstDeviceAlert.text.includes('UTC'), 'new-device alert contains the detection time');
  equal(
    await prisma.knownDevice.count({ where: { userId: a.id } }),
    2,
    'the new device is recorded'
  );
  equal(
    await outboxCount('security_new_device', A_OLD, Date.now() - 60_000),
    alertsBefore + 1,
    'exactly one new-device alert is enqueued'
  );

  // --- member session list / password change -----------------------------
  const tokenA = a.token;
  const tokenB = aSame.json.data.token as string;
  const tokenC = aDeviceB.json.data.token as string;
  const list = await call('/users/me/sessions', { token: tokenB });
  equal(list.status, 200, 'member can list own sessions');
  equal(list.json.data.length, 3, 'all three live sessions are listed');
  equal(
    list.json.data.filter((session: any) => session.current).length,
    1,
    'exactly one listed session is current'
  );
  ok(
    list.json.data.every(
      (session: any) =>
        typeof session.id === 'string' &&
        typeof session.createdAt === 'string' &&
        typeof session.lastUsedAt === 'string' &&
        'userAgent' in session
    ),
    'session rows expose only the documented public fields'
  );
  equal(
    list.body.includes('tokenHash'),
    false,
    'session rows never expose a refresh-token hash'
  );

  const wrongCurrent = await call('/auth/change-password', {
    method: 'POST',
    token: tokenB,
    body: { currentPassword: 'wrong-password', newPassword: NEW_PASSWORD },
  });
  equal(wrongCurrent.status, 400, 'change-password rejects a wrong current password');
  const samePassword = await call('/auth/change-password', {
    method: 'POST',
    token: tokenB,
    body: { currentPassword: PASSWORD, newPassword: PASSWORD },
  });
  equal(samePassword.status, 400, 'change-password rejects reusing the same password');

  const wrongEmailPassword = await call('/users/me/email-change', {
    method: 'POST',
    token: tokenB,
    body: { newEmail: A_NEW, currentPassword: 'wrong-password', lang: 'en' },
  });
  equal(wrongEmailPassword.status, 400, 'email-change rejects a wrong current password');
  equal(
    await prisma.emailChangeRequest.count({ where: { userId: a.id } }),
    0,
    'a rejected email-change password does not create a request'
  );

  const cancelledStart = Date.now();
  const cancelledRequest = await call('/users/me/email-change', {
    method: 'POST',
    token: tokenB,
    body: { newEmail: A_CANCELLED, currentPassword: PASSWORD, lang: 'en' },
  });
  equal(cancelledRequest.status, 200, 'a pending request can be created before password rotation');
  const cancelledMail = await waitForOutboxForUser('security_email_change_old', a.id, cancelledStart);
  const cancelledToken = tokenFromText(cancelledMail.text);

  const changed = await call('/auth/change-password', {
    method: 'POST',
    token: tokenB,
    body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
  });
  equal(changed.status, 200, 'change-password succeeds with the current password');
  equal(changed.json.data.revokedOtherSessions, 2, 'change-password reports both other sessions revoked');
  equal((await call('/users/me', { token: tokenA })).status, 401, 'registration session is revoked');
  equal((await call('/users/me', { token: tokenC })).status, 401, 'other device session is revoked');
  equal((await call('/users/me', { token: tokenB })).status, 200, 'current session still works');
  equal(
    (await call('/auth/confirm-email-change', {
      method: 'POST',
      body: { token: cancelledToken },
    })).status,
    400,
    'password change invalidates a pending email-change link'
  );
  equal(
    await prisma.emailChangeRequest.count({ where: { userId: a.id } }),
    0,
    'password change removes the pending email-change row'
  );
  const oldRefresh = await call('/auth/refresh', {
    method: 'POST',
    body: { refreshToken: a.refreshToken },
  });
  equal(oldRefresh.status, 401, 'a revoked session cannot refresh');
  const afterChangeList = await call('/users/me/sessions', { token: tokenB });
  equal(afterChangeList.json.data.length, 1, 'only the current session remains after password change');
  equal(await outboxCount('security_new_device', A_OLD, Date.now() - 60_000), alertsBefore + 1, 'no extra device alert on password change');

  equal((await login(A_OLD, PASSWORD, 'device-b-0002')).status, 401, 'old password no longer signs in');
  const aNewPasswordLogin = await login(A_OLD, NEW_PASSWORD, 'device-b-0002');
  equal(aNewPasswordLogin.status, 200, 'new password signs in');
  const tokenD = aNewPasswordLogin.json.data.token as string;

  // --- single session revoke and ownership -------------------------------
  const aDeviceALogin = await login(A_OLD, NEW_PASSWORD, 'device-a-0001');
  equal(aDeviceALogin.status, 200, 'a second session can be created for revoke tests');
  const tokenE = aDeviceALogin.json.data.token as string;
  const beforeDelete = await call('/users/me/sessions', { token: tokenD });
  const sessionE = beforeDelete.json.data.find((session: any) => !session.current);
  ok(sessionE, 'a non-current session is available to revoke');
  const deleted = await call(`/users/me/sessions/${sessionE.id}`, {
    method: 'DELETE',
    token: tokenD,
  });
  equal(deleted.status, 200, 'member can revoke an owned session');
  equal((await call('/users/me', { token: tokenE })).status, 401, 'the revoked session gets 401');

  const b = await register(B_EMAIL, 'device-b-0002');
  const bSessions = await call('/users/me/sessions', { token: b.token });
  const foreignId = bSessions.json.data[0].id as string;
  equal(
    (await call(`/users/me/sessions/${foreignId}`, { method: 'DELETE', token: tokenD })).status,
    404,
    "revoking another member's session returns 404"
  );
  equal((await call('/users/me', { token: b.token })).status, 200, "another member's session is untouched");

  const aDeviceBLogin = await login(A_OLD, NEW_PASSWORD, 'device-b-0002');
  const tokenF = aDeviceBLogin.json.data.token as string;
  const revokeOthers = await call('/users/me/sessions/revoke-others', {
    method: 'POST',
    token: tokenD,
  });
  equal(revokeOthers.status, 200, 'revoke-others succeeds');
  equal(revokeOthers.json.data.revoked, 2, 'revoke-others reports both other sessions');
  equal((await call('/users/me', { token: tokenF })).status, 401, 'revoke-others closes the other session');
  equal((await call('/users/me', { token: tokenD })).status, 200, 'revoke-others keeps the current session');

  // --- route collision / moderation isolation ---------------------------
  equal(
    (await call('/users/me/sessions')).status,
    401,
    'member session list rejects an unauthenticated request'
  );
  const memberOnModeration = await call('/moderation/auth/sessions', { token: tokenD });
  equal(memberOnModeration.status, 401, 'a member token never authenticates the moderation router');

  const modPassword = `Mod-${RUN_ID}-passw0rd!`;
  const enrollment = createEnrollment(MOD_EMAIL);
  const moderator = await prisma.moderator.create({
    data: {
      email: MOD_EMAIL,
      passwordHash: await bcrypt.hash(modPassword, 4),
      name: `Security moderator ${RUN_ID}`,
      mfaEnabled: true,
      totpSecretEnc: enrollment.encryptedSecret,
      recoveryCodeHashes: enrollment.recoveryCodeHashes,
      mfaEnrolledAt: new Date(),
    },
  });
  const modLogin = await call('/moderation/auth/login', {
    method: 'POST',
    body: { email: MOD_EMAIL, password: modPassword },
  });
  equal(modLogin.status, 200, 'moderator password login issues only an MFA challenge');
  const modMfa = await call('/moderation/auth/mfa', {
    method: 'POST',
    body: {
      challengeToken: modLogin.json.data.challengeToken,
      code: totpCode(enrollment.secret),
    },
  });
  equal(modMfa.status, 200, 'moderator MFA completes');
  const modToken = modMfa.json.data.token as string;
  const modSessions = await call('/moderation/auth/sessions', { token: modToken });
  equal(modSessions.status, 200, 'the moderator session flow remains healthy after member routes are added');
  ok(Array.isArray(modSessions.json.data), 'moderator sessions response has its own shape');

  // --- email change: ownership / enumeration ----------------------------
  const ownedStart = Date.now();
  const owned = await call('/users/me/email-change', {
    method: 'POST',
    token: tokenD,
    body: { newEmail: B_EMAIL, currentPassword: NEW_PASSWORD, lang: 'en' },
  });
  equal(owned.status, 200, "requesting another member's email returns the generic 200");
  equal(
    await outboxCount('security_email_change_old', A_OLD, ownedStart),
    0,
    'an owned target does not enqueue an old-address link'
  );
  equal(
    await outboxCount('security_email_change_new', B_EMAIL, ownedStart),
    0,
    'an owned target does not enqueue a new-address link'
  );
  const unknownForgot = await call('/auth/forgot-password', {
    method: 'POST',
    body: { email: `missing.${RUN_ID}@example.test` },
  });
  equal(unknownForgot.status, 200, 'unknown forgot-password still returns 200');
  equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: a.id } })).email,
    A_OLD,
    'the rejected email-change request changed nothing'
  );

  // --- email change: two sides, single use ------------------------------
  const changeStart = Date.now();
  const requestChange = await call('/users/me/email-change', {
    method: 'POST',
    token: tokenD,
    body: { newEmail: A_NEW, currentPassword: NEW_PASSWORD, lang: 'en' },
  });
  equal(requestChange.status, 200, 'a valid email-change request returns the generic 200');
  const oldMail = await waitForOutbox('security_email_change_old', A_OLD, changeStart);
  const newMail = await waitForOutbox('security_email_change_new', A_NEW, changeStart);
  const oldToken = tokenFromText(oldMail.text);
  const newToken = tokenFromText(newMail.text);

  const pending = await call('/auth/confirm-email-change', {
    method: 'POST',
    body: { token: newToken },
  });
  equal(pending.status, 200, 'confirming only the new address is accepted');
  equal(pending.json.data.pending, true, 'one side leaves the request pending');
  equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: a.id } })).email,
    A_OLD,
    'one confirmed side does not change the email'
  );
  equal((await call('/users/me', { token: tokenD })).status, 200, 'sessions survive a pending request');
  equal(
    (await call('/auth/confirm-email-change', { method: 'POST', body: { token: newToken } })).status,
    400,
    'a confirmed side token cannot be reused'
  );

  const completed = await call('/auth/confirm-email-change', {
    method: 'POST',
    body: { token: oldToken },
  });
  equal(completed.status, 200, 'confirming both sides completes the change');
  equal(completed.json.data.changed, true, 'the completion response says changed');
  equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: a.id } })).email,
    A_NEW,
    'the account email is the confirmed new address'
  );
  equal(completed.json.data.sessionsRevoked, 1, 'email change reports the exact revoked session count');
  equal(
    await outboxCount('security_email_changed', A_OLD, changeStart),
    1,
    'the old address receives exactly one completion notice'
  );
  equal((await call('/users/me', { token: tokenD })).status, 401, 'email change revokes the old session');
  equal((await call('/users/me', { token: tokenB })).status, 401, 'email change revokes the older kept session');
  equal(
    (await call('/auth/confirm-email-change', { method: 'POST', body: { token: oldToken } })).status,
    400,
    'a consumed email-change token cannot be replayed'
  );
  equal((await login(A_OLD, NEW_PASSWORD, 'device-b-0002')).status, 401, 'old email no longer signs in');
  const newEmailLogin = await login(A_NEW, NEW_PASSWORD, 'device-b-0002');
  equal(newEmailLogin.status, 200, 'new email signs in with the new password');
  const tokenG = newEmailLogin.json.data.token as string;
  equal(await prisma.emailChangeRequest.count({ where: { userId: a.id } }), 0, 'the completed request is removed');

  // --- expiry ------------------------------------------------------------
  const expiredStart = Date.now();
  const expiredRequest = await call('/users/me/email-change', {
    method: 'POST',
    token: tokenG,
    body: { newEmail: A_EXPIRED, currentPassword: NEW_PASSWORD, lang: 'en' },
  });
  equal(expiredRequest.status, 200, 'an expiry test request is accepted');
  const expiredMail = await waitForOutbox('security_email_change_old', A_NEW, expiredStart);
  const expiredToken = tokenFromText(expiredMail.text);
  await prisma.emailChangeRequest.updateMany({
    where: { userId: a.id, newEmail: A_EXPIRED },
    // Older than the 1h link TTL and the 24h post-expiry grace, so the sweep
    // must remove exactly this row and leave a fresh request alone.
    data: { expiresAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
  });
  equal(
    (await call('/auth/confirm-email-change', { method: 'POST', body: { token: expiredToken } })).status,
    400,
    'an expired email-change token is rejected'
  );
  equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: a.id } })).email,
    A_NEW,
    'an expired request changed nothing'
  );
  const freshRequest = await prisma.emailChangeRequest.create({
    data: {
      userId: a.id,
      oldEmail: A_NEW,
      newEmail: A_FRESH,
      oldTokenHash: '1'.repeat(64),
      newTokenHash: '2'.repeat(64),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  equal(await pruneEmailChangeRequests(), 1, 'the sweep removes exactly one request past the grace period');
  equal(
    await prisma.emailChangeRequest.count({ where: { userId: a.id, newEmail: A_EXPIRED } }),
    0,
    'the expired request is gone after pruning'
  );
  equal(
    await prisma.emailChangeRequest.count({ where: { id: freshRequest.id } }),
    1,
    'a fresh request survives the pruning sweep'
  );
  await prisma.emailChangeRequest.delete({ where: { id: freshRequest.id } });

  // --- 365-day device window --------------------------------------------
  const deviceRows = await prisma.knownDevice.findMany({ where: { userId: a.id } });
  const deviceA = deviceRows.find((row) => row.lastSeenAt && row.deviceHash);
  ok(deviceA, 'the member still has a known device row');
  await prisma.knownDevice.update({
    where: { id: deviceA.id },
    data: { lastSeenAt: new Date(Date.now() - KNOWN_DEVICE_TTL_MS - 86_400_000) },
  });

  // Read-time stale branch: age the row but do NOT prune it first. The login
  // must still treat the device as new and send exactly one alert.
  const beforeStale = await outboxCount('security_new_device', A_NEW, Date.now() - 60_000);
  const staleLogin = await login(A_NEW, NEW_PASSWORD, 'device-a-0001');
  equal(staleLogin.status, 200, 'a stale but unpruned device signs in');
  await waitForOutbox('security_new_device', A_NEW, Date.now() - 60_000);
  equal(
    await outboxCount('security_new_device', A_NEW, Date.now() - 60_000),
    beforeStale + 1,
    'a stale device alerts on read even before the sweep'
  );
  const refreshed = await prisma.knownDevice.findUniqueOrThrow({ where: { id: deviceA.id } });
  ok(
    refreshed.lastSeenAt.getTime() > Date.now() - 60_000,
    'the stale device timestamp is refreshed after its alert'
  );

  // Sweep branch: age it again and prove the scheduled delete count is exact.
  await prisma.knownDevice.update({
    where: { id: deviceA.id },
    data: { lastSeenAt: new Date(Date.now() - KNOWN_DEVICE_TTL_MS - 86_400_000) },
  });
  equal(await pruneKnownDevices(), 1, 'the sweep removes exactly the one stale device');
  equal(
    await prisma.knownDevice.count({ where: { id: deviceA.id } }),
    0,
    'the pruned device row is gone'
  );

  const beforeReturning = await outboxCount('security_new_device', A_NEW, Date.now() - 60_000);
  const afterWindow = await login(A_NEW, NEW_PASSWORD, 'device-a-0001');
  equal(afterWindow.status, 200, 'a device returns successfully after pruning');
  await waitForOutbox('security_new_device', A_NEW, Date.now() - 60_000);
  equal(
    await outboxCount('security_new_device', A_NEW, Date.now() - 60_000),
    beforeReturning + 1,
    'a returning device after 365 days is treated as new'
  );

  // --- member MFA: enrollment, challenge gate, replay, lockout, recovery ---
  const m = await register(M_EMAIL, 'device-mfa-0001');
  // Count every row, not only live sessions: a created-then-revoked session
  // would still be a session the login path must never create.
  const sessionsBeforeFactor = await prisma.session.count({
    where: { userId: m.id },
  });
  const webauthn = { rpId: config.webauthn.rpId, origin: config.webauthn.origin };
  const statusOff = await call('/auth/mfa', { token: m.token });
  equal(statusOff.status, 200, 'a member can read MFA status');
  equal(statusOff.json.data.enabled, false, 'a fresh member has no MFA factor');

  const started = await call('/auth/mfa/totp/start', {
    method: 'POST',
    token: m.token,
  });
  equal(started.status, 200, 'TOTP enrollment starts for the member');
  const mfaSecret = started.json.data.secret as string;
  const recoveryCodes = started.json.data.recoveryCodes as string[];
  const expectedHashes = hashRecoveryCodes(recoveryCodes, config.memberMfaKey);
  equal(recoveryCodes.length, 10, 'TOTP enrollment returns ten recovery codes');
  ok(
    String(started.json.data.uri).startsWith('otpauth://totp/'),
    'TOTP enrollment returns an otpauth URI'
  );
  const storedMfa = await prisma.memberMfa.findUniqueOrThrow({
    where: { userId: m.id },
  });
  ok(
    Boolean(storedMfa.totpSecretEnc) &&
      storedMfa.totpSecretEnc !== mfaSecret &&
      !storedMfa.totpSecretEnc!.includes(mfaSecret),
    'the TOTP secret is encrypted at rest, not stored as plaintext'
  );
  equal(storedMfa.totpConfirmedAt, null, 'the factor stays inactive before confirmation');
  equal(
    storedMfa.recoveryCodeHashes.join(','),
    expectedHashes.join(','),
    'stored recovery codes are keyed hashes in enrollment order'
  );
  ok(
    storedMfa.recoveryCodeHashes.every((hash) => !recoveryCodes.includes(hash)),
    'no plaintext recovery code is stored'
  );

  const badConfirm = await call('/auth/mfa/totp/confirm', {
    method: 'POST',
    token: m.token,
    body: { code: '000000' },
  });
  equal(badConfirm.status, 400, 'a wrong enrollment code is rejected');
  const confirmed = await call('/auth/mfa/totp/confirm', {
    method: 'POST',
    token: m.token,
    body: { code: totpCode(mfaSecret) },
  });
  equal(confirmed.status, 200, 'a live code confirms TOTP enrollment');
  equal(confirmed.json.data.enabled, true, 'the confirmed account reports MFA enabled');

  // Confirmation consumes the current step, so wait for the next one before a
  // login proof. This keeps the replay check meaningful instead of racing the
  // 30-second TOTP window.
  await sleepUntilNextTotpStep();
  const gated = await login(M_EMAIL, PASSWORD, 'device-mfa-0002');
  equal(gated.status, 200, 'password login for a confirmed member returns a challenge');
  equal(gated.json.data.mfaRequired, true, 'the login response says a factor is required');
  equal(gated.json.data.token, undefined, 'the challenge response carries no access token');
  equal(gated.json.data.refreshToken, undefined, 'the challenge response carries no refresh token');
  equal(gated.json.data.user, undefined, 'the challenge response carries no user object');
  equal(gated.headers['set-cookie'], undefined, 'the challenge response sets no refresh cookie');
  equal(
    await prisma.session.count({ where: { userId: m.id } }),
    sessionsBeforeFactor,
    'no session row exists before the second factor'
  );
  ok(
    Array.isArray(gated.json.data.methods) && gated.json.data.methods.includes('totp'),
    'the challenge advertises TOTP'
  );

  const wrongFactor = await call('/auth/mfa/verify', {
    method: 'POST',
    body: { challengeId: gated.json.data.challengeId, code: '000000' },
  });
  equal(wrongFactor.status, 401, 'a wrong second-factor code is rejected');
  equal(wrongFactor.json.code, 'MFA_INVALID', 'a wrong code returns the documented code');
  equal(
    await prisma.session.count({ where: { userId: m.id } }),
    sessionsBeforeFactor,
    'a wrong code still creates no session'
  );

  const usedCode = totpCode(mfaSecret);
  const verified = await call('/auth/mfa/verify', {
    method: 'POST',
    body: { challengeId: gated.json.data.challengeId, code: usedCode },
  });
  equal(verified.status, 200, 'a live TOTP code completes the login');
  ok(
    typeof verified.json.data.token === 'string' && verified.json.data.token.length > 0,
    'successful verification issues an access token'
  );
  equal(verified.json.data.user.email, M_EMAIL, 'the verified session belongs to the member');
  equal(
    await prisma.session.count({ where: { userId: m.id } }),
    sessionsBeforeFactor + 1,
    'successful verification creates exactly one session'
  );

  const replayChallenge = await login(M_EMAIL, PASSWORD, 'device-mfa-0002');
  equal(replayChallenge.json.data.mfaRequired, true, 'a new login gets a new challenge');
  const replayed = await call('/auth/mfa/verify', {
    method: 'POST',
    body: { challengeId: replayChallenge.json.data.challengeId, code: usedCode },
  });
  equal(replayed.status, 401, 'an already-used TOTP step is rejected');
  equal(replayed.json.code, 'MFA_INVALID', 'the replay returns the documented code');
  equal(
    await prisma.session.count({ where: { userId: m.id } }),
    sessionsBeforeFactor + 1,
    'the replayed code creates no additional session'
  );

  // --- lockout after repeated failures -----------------------------------
  const lock = await register(M_LOCK_EMAIL, 'device-mfa-lock-0001');
  const lockStart = await call('/auth/mfa/totp/start', {
    method: 'POST',
    token: lock.token,
  });
  equal(lockStart.status, 200, 'the lockout fixture starts TOTP enrollment');
  const lockSecret = lockStart.json.data.secret as string;
  equal(
    (await call('/auth/mfa/totp/confirm', {
      method: 'POST',
      token: lock.token,
      body: { code: totpCode(lockSecret) },
    })).status,
    200,
    'the lockout fixture confirms TOTP'
  );
  const lockLogin = await login(M_LOCK_EMAIL, PASSWORD, 'device-mfa-lock-0002');
  equal(lockLogin.json.data.mfaRequired, true, 'the lockout fixture gets a challenge');
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const rejected = await call('/auth/mfa/verify', {
      method: 'POST',
      body: { challengeId: lockLogin.json.data.challengeId, code: '999999' },
    });
    equal(rejected.status, 401, `lockout attempt ${attempt} is rejected`);
  }
  const locked = await prisma.memberMfaChallenge.findUniqueOrThrow({
    where: { id: lockLogin.json.data.challengeId },
  });
  equal(locked.attempts, 5, 'five failures are recorded on the challenge');
  const afterLock = await call('/auth/mfa/verify', {
    method: 'POST',
    body: { challengeId: lockLogin.json.data.challengeId, code: totpCode(lockSecret) },
  });
  equal(afterLock.status, 401, 'a correct code cannot revive a locked challenge');
  equal(afterLock.json.code, 'MFA_CHALLENGE_INVALID', 'the locked challenge returns the documented code');
  equal(
    await prisma.session.count({ where: { userId: lock.id, revokedAt: null } }),
    1,
    'the locked account still has only its enrollment session'
  );

  // --- single-use recovery code ------------------------------------------
  const recoveryLogin = await login(M_EMAIL, PASSWORD, 'device-mfa-0003');
  const recoveryChallengeId = recoveryLogin.json.data.challengeId as string;
  const recoveryUsed = await call('/auth/mfa/verify', {
    method: 'POST',
    body: { challengeId: recoveryChallengeId, code: recoveryCodes[0] },
  });
  equal(recoveryUsed.status, 200, 'a recovery code completes the login');
  const hashesAfterRecovery = (
    await prisma.memberMfa.findUniqueOrThrow({ where: { userId: m.id } })
  ).recoveryCodeHashes;
  equal(hashesAfterRecovery.length, 9, 'using a recovery code removes exactly one hash');
  equal(
    hashesAfterRecovery.join(','),
    expectedHashes.slice(1).join(','),
    'the consumed hash is the one that was used, in enrollment order'
  );
  const reuseChallenge = await login(M_EMAIL, PASSWORD, 'device-mfa-0003');
  const reused = await call('/auth/mfa/verify', {
    method: 'POST',
    body: { challengeId: reuseChallenge.json.data.challengeId, code: recoveryCodes[0] },
  });
  equal(reused.status, 401, 'a consumed recovery code is rejected');
  equal(reused.json.code, 'MFA_INVALID', 'the consumed code returns the documented code');

  // --- real passkey registration and assertion ---------------------------
  const registration = await call('/auth/mfa/passkey/options', {
    method: 'POST',
    token: m.token,
  });
  equal(registration.status, 200, 'passkey registration options are issued');
  const passkeyA = createSoftwarePasskey();
  const passkeyB = createSoftwarePasskey();
  const registrationChallengeId = registration.json.data.challengeId as string;
  const registrationChallenge = registration.json.data.options.challenge as string;
  // Two valid attestations race for one challenge. The claim in the service
  // must let exactly one write a credential, even though both verify.
  const [attemptA, attemptB] = await Promise.all([
    call('/auth/mfa/passkey', {
      method: 'POST',
      token: m.token,
      body: {
        challengeId: registrationChallengeId,
        response: registrationResponse(passkeyA, registrationChallenge, webauthn),
        name: 'E2E laptop A',
      },
    }),
    call('/auth/mfa/passkey', {
      method: 'POST',
      token: m.token,
      body: {
        challengeId: registrationChallengeId,
        response: registrationResponse(passkeyB, registrationChallenge, webauthn),
        name: 'E2E laptop B',
      },
    }),
  ]);
  const registrationStatuses = [attemptA.status, attemptB.status].sort((a, b) => a - b);
  equal(
    registrationStatuses.join(','),
    '200,400',
    'two concurrent registrations for one challenge produce one success and one rejection'
  );
  const passkey = attemptA.status === 200 ? passkeyA : passkeyB;
  const losingAttempt = attemptA.status === 200 ? attemptB : attemptA;
  equal(losingAttempt.json.code, 'PASSKEY_REJECTED', 'the losing registration returns the documented code');
  const storedCredentials = await prisma.webAuthnCredential.findMany({
    where: { userId: m.id },
  });
  equal(storedCredentials.length, 1, 'one challenge can create at most one passkey');
  equal(storedCredentials[0].id, passkey.id, 'the stored passkey belongs to the winning response');
  equal(
    storedCredentials[0].name,
    attemptA.status === 200 ? 'E2E laptop A' : 'E2E laptop B',
    'the stored passkey name comes from the winning request'
  );
  ok(storedCredentials[0].publicKey.length > 0, 'the credential public key is stored');
  equal(Number(storedCredentials[0].counter), 0, 'a fresh credential starts at counter zero');

  const passkeyLogin = await login(M_EMAIL, PASSWORD, 'device-mfa-0004');
  equal(passkeyLogin.json.data.mfaRequired, true, 'passkey login still starts with a challenge');
  ok(
    Array.isArray(passkeyLogin.json.data.methods) &&
      passkeyLogin.json.data.methods.includes('passkey'),
    'the challenge advertises the registered passkey'
  );
  const passkeyVerified = await call('/auth/mfa/passkey/verify', {
    method: 'POST',
    body: {
      challengeId: passkeyLogin.json.data.challengeId,
      response: assertionResponse(
        passkey,
        passkeyLogin.json.data.passkey.options.challenge,
        1,
        webauthn
      ),
    },
  });
  equal(passkeyVerified.status, 200, 'a real ES256 assertion completes the login');
  ok(
    typeof passkeyVerified.json.data.token === 'string' &&
      passkeyVerified.json.data.token.length > 0,
    'the passkey login issues an access token only after verification'
  );
  equal(
    Number(
      (await prisma.webAuthnCredential.findUniqueOrThrow({ where: { id: passkey.id } })).counter
    ),
    1,
    'the signature counter advances after the assertion'
  );

  // --- disable requires a live factor and revokes other sessions ---------
  const secondSession = await login(M_EMAIL, PASSWORD, 'device-mfa-0005');
  const secondVerified = await call('/auth/mfa/verify', {
    method: 'POST',
    body: {
      challengeId: secondSession.json.data.challengeId,
      code: recoveryCodes[1],
    },
  });
  equal(secondVerified.status, 200, 'a second session is created for the revoke proof');
  const activeBeforeDisable = await prisma.session.count({
    where: { userId: m.id, revokedAt: null },
  });
  const noCode = await call('/auth/mfa/disable', {
    method: 'POST',
    token: passkeyVerified.json.data.token,
    body: { password: PASSWORD },
  });
  equal(noCode.status, 401, 'disable without a live second factor is refused');
  const wrongDisable = await call('/auth/mfa/disable', {
    method: 'POST',
    token: passkeyVerified.json.data.token,
    body: { password: PASSWORD, code: '999999' },
  });
  equal(wrongDisable.status, 401, 'disable with a wrong code is refused');
  equal(
    await prisma.session.count({ where: { userId: m.id, revokedAt: null } }),
    activeBeforeDisable,
    'a refused disable revokes no session'
  );
  const disabled = await call('/auth/mfa/disable', {
    method: 'POST',
    token: passkeyVerified.json.data.token,
    body: { password: PASSWORD, code: recoveryCodes[2] },
  });
  equal(disabled.status, 200, 'disable with a live recovery code succeeds');
  equal(disabled.json.data.enabled, false, 'the response confirms MFA is off');
  equal(await prisma.memberMfa.count({ where: { userId: m.id } }), 0, 'the TOTP row is deleted');
  equal(
    await prisma.webAuthnCredential.count({ where: { userId: m.id } }),
    0,
    'the passkey row is deleted'
  );
  equal(
    await prisma.memberMfaChallenge.count({ where: { userId: m.id } }),
    0,
    'pending member MFA challenges are deleted'
  );
  equal(
    (await call('/users/me', { token: passkeyVerified.json.data.token })).status,
    200,
    'disable keeps the caller session alive'
  );
  equal(
    (await call('/users/me', { token: secondVerified.json.data.token })).status,
    401,
    'disable revokes the other session token, not a different one'
  );
  equal(
    await prisma.session.count({ where: { userId: m.id, revokedAt: null } }),
    1,
    'disable leaves exactly one active session as a secondary count check'
  );
  const afterDisable = await login(M_EMAIL, PASSWORD, 'device-mfa-0006');
  equal(afterDisable.status, 200, 'password login works after MFA is disabled');
  ok(
    typeof afterDisable.json.data.token === 'string' &&
      !afterDisable.json.data.mfaRequired,
    'the post-disable login returns a session directly'
  );

  const mfaEvents = await prisma.securityEvent.findMany({
    where: { userId: m.id },
    select: { event: true },
  });
  const mfaEventNames = new Set(mfaEvents.map((event) => event.event));
  for (const event of [
    'MFA_ENABLED',
    'MFA_LOGIN_SUCCEEDED',
    'MFA_FAILED',
    'RECOVERY_CODE_USED',
    'PASSKEY_ADDED',
    'MFA_DISABLED',
  ]) {
    ok(mfaEventNames.has(event), `member MFA audit contains ${event}`);
  }

  // --- refresh-cookie mode: no cookie exists before the factor -----------
  // The suite normally runs in bearer mode. Boot one more app with the cookie
  // flag on and prove the challenge response still has no Set-Cookie; only the
  // verified response may set one. The flag is process config, so this is the
  // only way to exercise both transports without a second database.
  const previousCookieMode = config.authRefreshCookie;
  const previousServer = server;
  config.authRefreshCookie = true;
  const cookieServer = http.createServer(createApp());
  try {
    await new Promise<void>((resolve, reject) => {
      cookieServer.once('error', reject);
      cookieServer.listen(0, '127.0.0.1', () => resolve());
    });
    server = cookieServer;

    const cookieUser = await register(M_COOKIE_EMAIL, 'device-mfa-cookie-0001');
    const cookieSessionsBefore = await prisma.session.count({
      where: { userId: cookieUser.id },
    });
    const cookieStart = await call('/auth/mfa/totp/start', {
      method: 'POST',
      token: cookieUser.token,
    });
    equal(cookieStart.status, 200, 'cookie mode: TOTP enrollment starts');
    const cookieSecret = cookieStart.json.data.secret as string;
    const cookieRecovery = cookieStart.json.data.recoveryCodes as string[];
    equal(
      (await call('/auth/mfa/totp/confirm', {
        method: 'POST',
        token: cookieUser.token,
        body: { code: totpCode(cookieSecret) },
      })).status,
      200,
      'cookie mode: TOTP confirmation succeeds'
    );

    const cookieChallenge = await login(M_COOKIE_EMAIL, PASSWORD, 'device-mfa-cookie-0002');
    equal(cookieChallenge.json.data.mfaRequired, true, 'cookie mode: login stops at the factor');
    equal(
      cookieChallenge.headers['set-cookie'],
      undefined,
      'cookie mode: the challenge response sets no refresh cookie'
    );
    equal(
      cookieChallenge.json.data.refreshToken,
      undefined,
      'cookie mode: the challenge response carries no refresh token'
    );
    equal(
      await prisma.session.count({ where: { userId: cookieUser.id } }),
      cookieSessionsBefore,
      'cookie mode: the challenge creates no session row'
    );

    const cookieVerified = await call('/auth/mfa/verify', {
      method: 'POST',
      body: {
        challengeId: cookieChallenge.json.data.challengeId,
        code: cookieRecovery[0],
      },
    });
    equal(cookieVerified.status, 200, 'cookie mode: a recovery code completes the login');
    const setCookie = cookieVerified.headers['set-cookie'];
    ok(
      Array.isArray(setCookie) &&
        setCookie.some((value) => value.startsWith(`${REFRESH_COOKIE_NAME}=`)),
      'cookie mode: the verified response sets the refresh cookie'
    );
    equal(
      cookieVerified.json.data.refreshToken,
      undefined,
      'cookie mode: the verified response keeps the refresh token out of the body'
    );
  } finally {
    server = previousServer;
    config.authRefreshCookie = previousCookieMode;
    await new Promise<void>((resolve) => cookieServer.close(() => resolve()));
  }

  // --- audit trail -------------------------------------------------------
  const events = await prisma.securityEvent.findMany({
    where: { userId: a.id },
    select: { event: true },
  });
  const names = new Set(events.map((event) => event.event));
  for (const event of [
    'PASSWORD_CHANGED',
    'SESSION_REVOKED',
    'SESSIONS_REVOKED',
    'NEW_DEVICE',
    'EMAIL_CHANGE_REQUESTED',
    'EMAIL_CHANGE_CONFIRMED',
    'EMAIL_CHANGED',
  ]) {
    ok(names.has(event), `audit contains ${event}`);
  }

  // --- audit retention ----------------------------------------------------
  const oldAudit = await prisma.securityEvent.create({
    data: {
      userId: a.id,
      event: 'EMAIL_CHANGE_REQUESTED',
      createdAt: new Date(Date.now() - SECURITY_EVENT_RETENTION_MS - 86_400_000),
    },
  });
  equal(await pruneSecurityEvents(), 1, 'the audit sweep removes exactly the one event older than 365 days');
  equal(
    await prisma.securityEvent.findUnique({ where: { id: oldAudit.id } }),
    null,
    'the old audit event is gone'
  );
  ok(
    (await prisma.securityEvent.count({ where: { userId: a.id, event: 'PASSWORD_CHANGED' } })) >= 1,
    'fresh audit events survive the retention sweep'
  );

  // --- legacy mixed-case address -----------------------------------------
  const legacy = await register(L_EMAIL, 'device-l-0001');
  await prisma.user.update({ where: { id: legacy.id }, data: { email: L_MIXED } });
  const legacyStart = Date.now();
  const legacyRequest = await call('/users/me/email-change', {
    method: 'POST',
    token: legacy.token,
    body: { newEmail: L_NEW, currentPassword: PASSWORD, lang: 'en' },
  });
  equal(legacyRequest.status, 200, 'a legacy mixed-case account can request an email change');
  equal(
    (await prisma.emailChangeRequest.findFirstOrThrow({ where: { userId: legacy.id } })).oldEmail,
    L_MIXED,
    'the request preserves the exact stored old address'
  );
  const legacyOldMail = await waitForOutboxForUser('security_email_change_old', legacy.id, legacyStart);
  const legacyNewMail = await waitForOutboxForUser('security_email_change_new', legacy.id, legacyStart);
  const legacyOldToken = tokenFromText(legacyOldMail.text);
  const legacyNewToken = tokenFromText(legacyNewMail.text);
  equal(
    (await call('/auth/confirm-email-change', { method: 'POST', body: { token: legacyNewToken } })).json.data.pending,
    true,
    'one side of a legacy request is pending'
  );
  equal(
    (await call('/auth/confirm-email-change', { method: 'POST', body: { token: legacyOldToken } })).json.data.changed,
    true,
    'a legacy mixed-case request completes after both confirmations'
  );
  equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: legacy.id } })).email,
    L_NEW,
    'the legacy account email is swapped despite its original casing'
  );

  // --- password reset also invalidates a pending email-change ------------
  const resetUser = await register(R_EMAIL, 'device-r-0001');
  const resetStart = Date.now();
  equal(
    (await call('/users/me/email-change', {
      method: 'POST',
      token: resetUser.token,
      body: { newEmail: R_NEW, currentPassword: PASSWORD, lang: 'en' },
    })).status,
    200,
    'reset fixture creates a pending email-change request'
  );
  const resetOldMail = await waitForOutbox('security_email_change_old', R_EMAIL, resetStart);
  const resetLinkToken = tokenFromText(resetOldMail.text);
  const forgotStart = Date.now();
  equal(
    (await call('/auth/forgot-password', { method: 'POST', body: { email: R_EMAIL, lang: 'en' } })).status,
    200,
    'reset fixture requests a password-reset link'
  );
  const resetMail = await waitForOutbox('auth_reset', R_EMAIL, forgotStart);
  const resetToken = tokenFromText(resetMail.text);
  const resetResult = await call('/auth/reset-password', {
    method: 'POST',
    body: { token: resetToken, password: NEW_PASSWORD },
  });
  equal(resetResult.status, 200, 'password reset succeeds');
  const resetAfter = await call('/auth/confirm-email-change', {
    method: 'POST',
    body: { token: resetLinkToken },
  });
  equal(resetAfter.status, 400, 'password reset invalidates a pending email-change link');
  ok(
    String(resetAfter.json?.message || '').includes('invalid or has expired'),
    'the reset-invalidated link returns the documented invalid message'
  );
  equal(
    await prisma.emailChangeRequest.count({ where: { userId: resetUser.id } }),
    0,
    'password reset removes the pending email-change row'
  );
  equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: resetUser.id } })).email,
    R_EMAIL,
    'password reset does not change the account email'
  );

  // --- taken address between request and confirmation -------------------
  const conflictUser = await register(C_EMAIL, 'device-c-0001');
  const conflictStart = Date.now();
  equal(
    (await call('/users/me/email-change', {
      method: 'POST',
      token: conflictUser.token,
      body: { newEmail: C_TARGET, currentPassword: PASSWORD, lang: 'en' },
    })).status,
    200,
    'conflict fixture creates a request for a still-free address'
  );
  const conflictNewMail = await waitForOutbox('security_email_change_new', C_TARGET, conflictStart);
  const conflictOldMail = await waitForOutbox('security_email_change_old', C_EMAIL, conflictStart);
  const conflictNewToken = tokenFromText(conflictNewMail.text);
  const conflictOldToken = tokenFromText(conflictOldMail.text);
  ok(
    (await call('/auth/confirm-email-change', { method: 'POST', body: { token: conflictNewToken } })).json.data.pending,
    'the conflict fixture confirms one side'
  );
  const taker = await register(C_TARGET, 'device-taker-0001');
  const conflictResult = await call('/auth/confirm-email-change', {
    method: 'POST',
    body: { token: conflictOldToken },
  });
  equal(conflictResult.status, 400, 'an address taken mid-request returns a clean 400 conflict');
  ok(
    String(conflictResult.json?.message || '').includes('could not be completed'),
    'the conflict branch returns its documented message'
  );
  equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: conflictUser.id } })).email,
    C_EMAIL,
    'the conflict leaves the original account email unchanged'
  );
  equal(
    await prisma.emailChangeRequest.count({ where: { userId: conflictUser.id } }),
    0,
    'the conflicting request is removed'
  );
  ok(taker.id.length > 0, 'the taken-address fixture exists');

  // --- concurrent starts keep one pending request -----------------------
  const [concurrentA, concurrentB] = await Promise.all([
    call('/users/me/email-change', {
      method: 'POST',
      token: tokenG,
      body: { newEmail: A_CANCELLED, currentPassword: NEW_PASSWORD, lang: 'en' },
    }),
    call('/users/me/email-change', {
      method: 'POST',
      token: tokenG,
      body: { newEmail: A_FRESH, currentPassword: NEW_PASSWORD, lang: 'en' },
    }),
  ]);
  equal(concurrentA.status, 200, 'the first concurrent email-change start returns the generic 200');
  equal(concurrentB.status, 200, 'the second concurrent email-change start returns the generic 200');
  equal(
    await prisma.emailChangeRequest.count({ where: { userId: a.id } }),
    1,
    'concurrent starts leave exactly one pending email-change request'
  );

  // --- confirmation racing a password change stays a clean 4xx ----------
  const raceUser = await register(Q_EMAIL, 'device-q-0001');
  const raceStart = Date.now();
  equal(
    (await call('/users/me/email-change', {
      method: 'POST',
      token: raceUser.token,
      body: { newEmail: Q_TARGET, currentPassword: PASSWORD, lang: 'en' },
    })).status,
    200,
    'race fixture creates a pending email-change request'
  );
  const raceMail = await waitForOutbox('security_email_change_old', Q_EMAIL, raceStart);
  const raceToken = tokenFromText(raceMail.text);
  // Leave only the old side unconfirmed. The confirmation below is the call
  // that makes both sides true and reaches the final transaction.
  await prisma.emailChangeRequest.updateMany({
    where: { userId: raceUser.id },
    data: { newConfirmedAt: new Date() },
  });

  let pausedResolve: (() => void) | undefined;
  const paused = new Promise<void>((resolve) => {
    pausedResolve = resolve;
  });
  let releaseGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  transactionPaused = pausedResolve ?? null;
  transactionGate = gate;
  pauseNextTransaction = true;
  const racingConfirm = call('/auth/confirm-email-change', {
    method: 'POST',
    body: { token: raceToken },
  });
  try {
    await Promise.race([
      paused,
      sleep(3_000).then(() => {
        throw new Error('confirmation never reached its final transaction');
      }),
    ]);
    const racePassword = await call('/auth/change-password', {
      method: 'POST',
      token: raceUser.token,
      body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    });
    equal(racePassword.status, 200, 'the racing password change succeeds');
  } finally {
    releaseGate?.();
    pauseNextTransaction = false;
    (prisma as any).$transaction = originalTransaction;
  }
  const raceResult = await racingConfirm;
  equal(
    raceResult.status,
    400,
    'confirmation racing a password change returns a documented 400, never a P2025 500'
  );
  ok(
    String(raceResult.json?.message || '').includes('could not be completed'),
    'the racing confirmation returns the documented conflict message'
  );
  equal(
    await prisma.emailChangeRequest.count({ where: { userId: raceUser.id } }),
    0,
    'the raced request is gone after the clean conflict'
  );
  equal(
    (await prisma.user.findUniqueOrThrow({ where: { id: raceUser.id } })).email,
    Q_EMAIL,
    'the racing password change does not change the account email'
  );

  // The moderator fixture is cleaned up with the member fixtures.
  ok(moderator.id.length > 0, 'moderator fixture was created for the collision test');
}

async function main(): Promise<void> {
  const instance = http.createServer(createApp());
  server = instance;
  await new Promise<void>((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', () => resolve());
  });
  origin = `http://127.0.0.1:${(instance.address() as AddressInfo).port}`;
  console.log(`[security] app listening on ${origin}`);
  try {
    await run();
    console.log(`[security] all ${checks} checks passed`);
    console.log('RESULT=PASS');
  } catch (err) {
    console.error('[security] FAILED:', err);
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

void main();
