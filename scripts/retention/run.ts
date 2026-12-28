/**
 * Phase 5 retention acceptance suite.
 *
 *   cd backend && npm run test:retention
 *
 * The wrapper starts a disposable PostgreSQL, applies every migration and then
 * runs this file. It proves, on real SQL rather than mocks:
 *  - dry-run counts exactly the rows a real run would delete, and deletes none;
 *  - the exact cutoff boundary is kept for every class (strict `<`);
 *  - a real run is idempotent and leaves younger rows untouched;
 *  - two processes racing for the run: the advisory-lock holder wins, the
 *    other reports `locked` and deletes nothing; after release the work runs;
 *  - `EmailComplaint` is untouched by retention and still pruned by
 *    `pruneOldComplaints()` (one owner, no regression);
 *  - `Report` evidence, `EmailSuppression`, `ModeratorAuthEvent` and PENDING/
 *    SENDING outbox rows are not deleted by this worker;
 *  - `RETENTION_DRY_RUN=1`, explicit `0`, unset and invalid values are parsed
 *    from the environment, not only through in-process options;
 *  - the operator `cli.ts --apply` path exits 0 and really deletes;
 *  - the no-override `--report` path applies from env=0 and keeps the exact
 *    cutoff row;
 *  - a forced database failure rolls back and does not mark the daily timer.
 *
 * The worker modes (`--report`, `--hold-lock`, `--config-check`) exist only for
 * this harness; they are not used by the API process.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { config } from '../../src/config';
import { prisma } from '../../src/db/prisma';
import {
  RETENTION_LOCK_KEY,
  runRetention,
  type RetentionClass,
  type RetentionReport,
  type RetentionWindows,
} from '../../src/services/retention';
import { pruneOldComplaints } from '../../src/services/opsMonitor';

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOWS: RetentionWindows = {
  sessionDays: 30,
  authTokenDays: 7,
  readNotificationDays: 90,
  unreadNotificationDays: 365,
  sentEmailDays: 90,
  failedEmailDays: 180,
};
const EXPECTED: Record<RetentionClass, number> = {
  sessions: 2,
  authTokens: 2,
  readNotifications: 1,
  unreadNotifications: 1,
  sentEmail: 2,
  failedEmail: 1,
  deletedEventMessages: 1,
};
const EXPECTED_TOTAL = 10;
const TEST_DB_PREFIX = 'tillsamanas_retention';
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const EMAIL_PREFIX = `retention.${RUN_ID}`;
const OUTBOX_PREFIX = `${RUN_ID}:outbox:`;
const AUTH_EVENT_PREFIX = `retention.${RUN_ID}.`;

type Worker = ChildProcessByStdio<null, Readable, Readable>;

let checks = 0;

function pass(condition: unknown, message: string): void {
  assert.ok(condition, message);
  checks += 1;
  console.log(`PASS ${checks}: ${message}`);
}

function assertSameIds(
  rows: { id: string }[],
  expectedLabels: string[],
  ids: Record<string, string>,
  label: string
): void {
  for (const fixture of expectedLabels) {
    assert.ok(ids[fixture], `${label}: fixture '${fixture}' was never created`);
  }
  const actual = [...new Set(rows.map((row) => row.id))].sort();
  const expected = [...new Set(expectedLabels.map((fixture) => ids[fixture]))].sort();
  assert.deepStrictEqual(actual, expected, `${label}: the wrong rows remain`);
  pass(true, `${label}: exactly ${expectedLabels.length} boundary/younger rows remain`);
}

function spawnScript(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv = {}
): Worker {
  return spawn(process.execPath, ['--import', 'tsx', script, ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as Worker;
}

function spawnWorker(args: string[], env: NodeJS.ProcessEnv = {}): Worker {
  return spawnScript(path.join('scripts', 'retention', 'run.ts'), args, env);
}

function waitForOutput(child: Worker, needle: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => {
      reject(new Error(`timed out waiting for '${needle}'; output: ${output}`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      output += String(chunk);
      if (output.includes(needle)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => {
      if (!output.includes(needle)) {
        clearTimeout(timer);
        reject(new Error(`worker exited ${code} before '${needle}'; output: ${output}`));
      }
    });
  });
}

function waitForExit(child: Worker, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    const timer = setTimeout(() => reject(new Error('worker did not exit in time')), timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function runScript(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv = {}
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawnScript(script, args, env);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer | string) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk: Buffer | string) => {
    stderr += String(chunk);
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`worker timed out; stdout: ${stdout}\nstderr: ${stderr}`));
    }, 30_000);
    child.once('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  return { code, stdout, stderr };
}

async function runWorker(
  args: string[],
  env: NodeJS.ProcessEnv = {}
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return runScript(path.join('scripts', 'retention', 'run.ts'), args, env);
}

async function dropFailureTrigger(): Promise<void> {
  await prisma
    .$executeRawUnsafe('DROP TRIGGER IF EXISTS retention_test_fail_session_delete ON "Session"')
    .catch(() => undefined);
  await prisma
    .$executeRawUnsafe('DROP FUNCTION IF EXISTS retention_test_fail_session_delete()')
    .catch(() => undefined);
}

function parseReport(stdout: string): RetentionReport {
  // Worker reports are compact; the operator CLI pretty-prints. Parse the
  // outermost object so both paths are covered without a second parser.
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  assert.ok(start >= 0 && end > start, `worker printed no JSON report; stdout: ${stdout}`);
  return JSON.parse(stdout.slice(start, end + 1)) as RetentionReport;
}

async function main(): Promise<void> {
  if (process.env.RETENTION_TEST_DATABASE !== '1') {
    throw new Error('refusing to run: set RETENTION_TEST_DATABASE=1 for the disposable test database');
  }
  const databaseUrl = process.env.DATABASE_URL || '';
  assert.ok(databaseUrl, 'DATABASE_URL is required');
  const databaseName = new URL(databaseUrl).pathname.replace(/^\//, '');
  assert.ok(
    databaseName.startsWith(TEST_DB_PREFIX),
    `refusing to prune '${databaseName}': the test database name must start with '${TEST_DB_PREFIX}'`
  );

  const now = Date.now();
  const cutoff = (days: number) => new Date(now - days * DAY_MS);
  const sessionCutoff = cutoff(WINDOWS.sessionDays);
  const authCutoff = cutoff(WINDOWS.authTokenDays);
  const readCutoff = cutoff(WINDOWS.readNotificationDays);
  const unreadCutoff = cutoff(WINDOWS.unreadNotificationDays);
  const sentCutoff = cutoff(WINDOWS.sentEmailDays);
  const failedCutoff = cutoff(WINDOWS.failedEmailDays);

  let testUserId: string | null = null;
  const sessionIds: Record<string, string> = {};
  const authIds: Record<string, string> = {};
  const notificationIds: Record<string, string> = {};
  const outboxIds: Record<string, string> = {};
  let reportId: string | null = null;
  let moderatorId: string | null = null;
  let moderationActionId: string | null = null;

  try {
    const user = await prisma.user.create({
      data: {
        email: `${EMAIL_PREFIX}@example.test`,
        name: 'Retention Test',
        avatarUrl: '',
      },
    });
    testUserId = user.id;
    const userId = user.id;

    const addSession = async (
      label: string,
      data: { revokedAt: Date | null; expiresAt: Date }
    ) => {
      const row = await prisma.session.create({
        data: {
          userId,
          tokenHash: `${RUN_ID}:session:${label}`,
          idleExpiresAt: new Date(now + 10 * DAY_MS),
          absoluteExpiresAt: new Date(now + 10 * DAY_MS),
          ...data,
        },
      });
      sessionIds[label] = row.id;
    };
    await addSession('old-revoked', {
      revokedAt: new Date(sessionCutoff.getTime() - 1000),
      expiresAt: new Date(now + 10 * DAY_MS),
    });
    await addSession('exact-revoked', {
      revokedAt: sessionCutoff,
      expiresAt: new Date(now + 10 * DAY_MS),
    });
    await addSession('recent-revoked', {
      revokedAt: new Date(sessionCutoff.getTime() + 1000),
      expiresAt: new Date(now + 10 * DAY_MS),
    });
    await addSession('expired-old', {
      revokedAt: null,
      expiresAt: new Date(sessionCutoff.getTime() - 1000),
    });
    await addSession('expired-exact', { revokedAt: null, expiresAt: sessionCutoff });
    await addSession('active', { revokedAt: null, expiresAt: new Date(now + 10 * DAY_MS) });
    // A recent revocation must win over an old expiry: security evidence is
    // kept for the retention window even if the token itself is long dead.
    await addSession('recent-revoke-old-expiry', {
      revokedAt: new Date(now - 1000),
      expiresAt: new Date(sessionCutoff.getTime() - 1000),
    });

    const addAuthToken = async (
      label: string,
      data: { usedAt: Date | null; expiresAt: Date }
    ) => {
      const row = await prisma.authToken.create({
        data: {
          userId,
          type: 'PASSWORD_RESET',
          tokenHash: `${RUN_ID}:auth:${label}`,
          ...data,
        },
      });
      authIds[label] = row.id;
    };
    await addAuthToken('used-old', {
      usedAt: new Date(authCutoff.getTime() - 1000),
      expiresAt: new Date(now + DAY_MS),
    });
    await addAuthToken('used-exact', { usedAt: authCutoff, expiresAt: new Date(now + DAY_MS) });
    await addAuthToken('used-recent', {
      usedAt: new Date(authCutoff.getTime() + 1000),
      expiresAt: new Date(now + DAY_MS),
    });
    await addAuthToken('expired-old', {
      usedAt: null,
      expiresAt: new Date(authCutoff.getTime() - 1000),
    });
    await addAuthToken('expired-exact', { usedAt: null, expiresAt: authCutoff });
    await addAuthToken('active', { usedAt: null, expiresAt: new Date(now + DAY_MS) });

    const addNotification = async (
      label: string,
      data: { createdAt: Date; readAt: Date | null }
    ) => {
      const row = await prisma.notification.create({
        data: {
          userId,
          type: 'EVENT_UPDATED',
          data: '{"test":true}',
          ...data,
        },
      });
      notificationIds[label] = row.id;
    };
    await addNotification('read-old', {
      createdAt: new Date(readCutoff.getTime() - 2 * DAY_MS),
      readAt: new Date(readCutoff.getTime() - 1000),
    });
    await addNotification('read-exact', {
      createdAt: new Date(readCutoff.getTime() - 2 * DAY_MS),
      readAt: readCutoff,
    });
    await addNotification('read-recent', {
      createdAt: new Date(now - DAY_MS),
      readAt: new Date(now - 1000),
    });
    await addNotification('unread-old', {
      createdAt: new Date(unreadCutoff.getTime() - 1000),
      readAt: null,
    });
    await addNotification('unread-exact', { createdAt: unreadCutoff, readAt: null });
    await addNotification('unread-recent', { createdAt: new Date(now - DAY_MS), readAt: null });
    // Read classification wins even when createdAt is older than the unread
    // window: a recently read notice is not silently treated as unread.
    await addNotification('read-recent-created-old', {
      createdAt: new Date(unreadCutoff.getTime() - 1000),
      readAt: new Date(now - 1000),
    });

    const event = await prisma.event.create({
      data: {
        title: 'Retention Test',
        category: 'FIKA',
        city: 'Stockholm',
        venue: 'Test',
        startsAt: new Date(now),
        priceSEK: 0,
        imageUrl: '',
        description: '',
        hostId: userId,
      },
    });
    const messageCutoff = cutoff(30);
    await prisma.eventChatMessage.createMany({
      data: [
        { text: 'deleted-old', deletedAt: new Date(messageCutoff.getTime() - 1000) },
        { text: 'deleted-exact', deletedAt: messageCutoff },
        { text: 'kept', createdAt: new Date(messageCutoff.getTime() - DAY_MS) },
      ].map((row) => ({ ...row, eventId: event.id, senderId: userId })),
    });

    const addOutbox = async (
      label: string,
      data: {
        status: 'PENDING' | 'SENDING' | 'SENT' | 'FAILED';
        createdAt: Date;
        sentAt?: Date | null;
      }
    ) => {
      const row = await prisma.emailOutbox.create({
        data: {
          to: `${EMAIL_PREFIX}@example.test`,
          subject: 'retention test',
          text: 'retention test',
          kind: 'retention_test',
          dedupeKey: `${OUTBOX_PREFIX}${label}`,
          ...data,
        },
      });
      outboxIds[label] = row.id;
    };
    await addOutbox('sent-old', {
      status: 'SENT',
      createdAt: new Date(sentCutoff.getTime() - 2 * DAY_MS),
      sentAt: new Date(sentCutoff.getTime() - 1000),
    });
    await addOutbox('sent-exact', {
      status: 'SENT',
      createdAt: new Date(sentCutoff.getTime() - 2 * DAY_MS),
      sentAt: sentCutoff,
    });
    await addOutbox('sent-recent', {
      status: 'SENT',
      createdAt: new Date(now - DAY_MS),
      sentAt: new Date(now - 1000),
    });
    await addOutbox('sent-null-old', {
      status: 'SENT',
      createdAt: new Date(sentCutoff.getTime() - 1000),
      sentAt: null,
    });
    await addOutbox('sent-null-exact', {
      status: 'SENT',
      createdAt: sentCutoff,
      sentAt: null,
    });
    await addOutbox('sent-null-recent', {
      status: 'SENT',
      createdAt: new Date(now - DAY_MS),
      sentAt: null,
    });
    await addOutbox('failed-old', {
      status: 'FAILED',
      createdAt: new Date(failedCutoff.getTime() - 1000),
      sentAt: null,
    });
    await addOutbox('failed-exact', {
      status: 'FAILED',
      createdAt: failedCutoff,
      sentAt: null,
    });
    await addOutbox('failed-recent', {
      status: 'FAILED',
      createdAt: new Date(now - DAY_MS),
      sentAt: null,
    });
    await addOutbox('pending-old', {
      status: 'PENDING',
      createdAt: new Date(failedCutoff.getTime() - 1000),
      sentAt: null,
    });
    await addOutbox('sending-old', {
      status: 'SENDING',
      createdAt: new Date(failedCutoff.getTime() - 1000),
      sentAt: null,
    });

    await prisma.emailComplaint.create({
      data: {
        email: `${EMAIL_PREFIX}@example.test`,
        reason: 'retention test old',
        createdAt: new Date(now - 31 * DAY_MS),
      },
    });
    await prisma.emailComplaint.create({
      data: {
        email: `${EMAIL_PREFIX}@example.test`,
        reason: 'retention test recent',
        createdAt: new Date(now - DAY_MS),
      },
    });
    await prisma.emailSuppression.create({
      data: {
        email: `${EMAIL_PREFIX}.suppressed@example.test`,
        type: 'bounce',
        reason: 'retention test',
        createdAt: new Date(now - 500 * DAY_MS),
      },
    });
    const report = await prisma.report.create({
      data: {
        reporterId: userId,
        targetType: 'PROFILE',
        targetId: userId,
        targetUserId: userId,
        reason: 'retention test evidence',
        details: 'must survive',
        evidence: { keep: true },
        createdAt: new Date(now - 800 * DAY_MS),
      },
    });
    reportId = report.id;
    const moderator = await prisma.moderator.create({
      data: {
        email: `retention-moderator.${RUN_ID}@example.test`,
        passwordHash: 'not-a-real-hash',
        name: 'Retention Moderator',
        isActive: false,
      },
    });
    moderatorId = moderator.id;
    const action = await prisma.moderationAction.create({
      data: {
        moderatorId: moderator.id,
        action: 'REPORT_READ',
        targetType: 'REPORT',
        targetId: report.id,
        reason: 'retention test evidence',
        createdAt: new Date(now - 800 * DAY_MS),
      },
    });
    moderationActionId = action.id;
    await prisma.moderatorAuthEvent.create({
      data: {
        email: `${AUTH_EVENT_PREFIX}user@example.test`,
        event: 'LOGIN_SUCCEEDED',
        expiresAt: new Date(now - DAY_MS),
        createdAt: new Date(now - 500 * DAY_MS),
      },
    });

    const snapshotCounts = async () => ({
      sessions: await prisma.session.count({ where: { userId } }),
      authTokens: await prisma.authToken.count({ where: { userId } }),
      notifications: await prisma.notification.count({ where: { userId } }),
      outbox: await prisma.emailOutbox.count({
        where: { dedupeKey: { startsWith: OUTBOX_PREFIX } },
      }),
      complaints: await prisma.emailComplaint.count({
        where: { email: { startsWith: EMAIL_PREFIX } },
      }),
      report: await prisma.report.count({ where: { reporterId: userId } }),
      suppression: await prisma.emailSuppression.count({
        where: { email: { startsWith: EMAIL_PREFIX } },
      }),
      moderatorAuthEvent: await prisma.moderatorAuthEvent.count({
        where: { email: { startsWith: EMAIL_PREFIX } },
      }),
      moderationActions: await prisma.moderationAction.count({
        where: { moderatorId: moderatorId ?? '__none__' },
      }),
    });

    const before = await snapshotCounts();
    assert.deepStrictEqual(before, {
      sessions: 7,
      authTokens: 6,
      notifications: 7,
      outbox: 11,
      complaints: 2,
      report: 1,
      suppression: 1,
      moderatorAuthEvent: 1,
      moderationActions: 1,
    });
    pass(true, 'fixtures created: 7 sessions, 6 tokens, 7 notices, 11 outbox rows');

    await assert.rejects(
      () => runRetention({ force: true, windows: { sessionDays: 0 }, quiet: true }),
      /sessionDays/,
      'a programmatic zero-day window must be rejected'
    );
    pass(true, 'a programmatic zero-day window is rejected before any transaction');
    await assert.rejects(
      () =>
        runRetention({
          force: true,
          windows: { readNotificationDays: 90, unreadNotificationDays: 30 },
          quiet: true,
        }),
      /unread notification/,
      'an unread window shorter than the read window must be rejected'
    );
    pass(true, 'an unread window shorter than the read window is rejected');

    const dry = await runRetention({
      force: true,
      dryRun: true,
      now,
      windows: WINDOWS,
      quiet: true,
    });
    assert.deepStrictEqual(dry.counts, EXPECTED, 'dry-run counts are wrong');
    pass(dry.total === EXPECTED_TOTAL, `dry-run counts ${EXPECTED_TOTAL} rows`);
    assert.deepStrictEqual(await snapshotCounts(), before, 'dry-run deleted rows');
    pass(true, 'dry-run deleted nothing');
    pass(
      !Object.keys(dry.counts).includes('complaints'),
      'retention has no EmailComplaint class (owned by pruneOldComplaints)'
    );

    const envDry = await runWorker(['--report', `--now=${now}`], {
      RETENTION_DRY_RUN: '1',
      RETENTION_SESSION_DAYS: String(WINDOWS.sessionDays),
      RETENTION_AUTH_TOKEN_DAYS: String(WINDOWS.authTokenDays),
      RETENTION_READ_NOTIFICATION_DAYS: String(WINDOWS.readNotificationDays),
      RETENTION_UNREAD_NOTIFICATION_DAYS: String(WINDOWS.unreadNotificationDays),
      RETENTION_SENT_EMAIL_DAYS: String(WINDOWS.sentEmailDays),
      RETENTION_FAILED_EMAIL_DAYS: String(WINDOWS.failedEmailDays),
    });
    assert.strictEqual(envDry.code, 0, `env dry-run failed: ${envDry.stderr}`);
    const envReport = parseReport(envDry.stdout);
    pass(envReport.dryRun, 'RETENTION_DRY_RUN=1 made the worker dry-run');
    assert.deepStrictEqual(envReport.counts, EXPECTED, 'env dry-run counts are wrong');
    assert.deepStrictEqual(await snapshotCounts(), before, 'env dry-run deleted rows');
    pass(true, 'env dry-run deleted nothing');

    const invalid = await runWorker(['--config-check'], { RETENTION_SESSION_DAYS: '0' });
    pass(invalid.code !== 0, 'RETENTION_SESSION_DAYS=0 fails closed');
    pass(
      /RETENTION_SESSION_DAYS/.test(`${invalid.stdout}\n${invalid.stderr}`),
      'the invalid-window error names the variable'
    );
    const badUnread = await runWorker(['--config-check'], {
      RETENTION_READ_NOTIFICATION_DAYS: '90',
      RETENTION_UNREAD_NOTIFICATION_DAYS: '30',
    });
    pass(badUnread.code !== 0, 'an unread window shorter than the read window fails closed');
    pass(
      /RETENTION_UNREAD_NOTIFICATION_DAYS/.test(`${badUnread.stdout}\n${badUnread.stderr}`),
      'the unread-window error names the variable'
    );
    const badDryRun = await runWorker(['--config-check'], { RETENTION_DRY_RUN: 'maybe' });
    pass(badDryRun.code !== 0, 'RETENTION_DRY_RUN=maybe fails closed');
    pass(
      /RETENTION_DRY_RUN/.test(`${badDryRun.stdout}\n${badDryRun.stderr}`),
      'the dry-run error names the variable'
    );
    const defaultDryRun = await runWorker(['--config-check'], { RETENTION_DRY_RUN: '' });
    pass(defaultDryRun.code === 0, 'an empty RETENTION_DRY_RUN still boots');
    pass(
      /DRY_RUN=true/.test(defaultDryRun.stdout),
      'an unset RETENTION_DRY_RUN defaults to dry-run, not deletion'
    );
    const explicitApply = await runWorker(['--config-check'], { RETENTION_DRY_RUN: '0' });
    pass(explicitApply.code === 0, 'an explicit RETENTION_DRY_RUN=0 still boots');
    pass(
      /DRY_RUN=false/.test(explicitApply.stdout),
      'RETENTION_DRY_RUN=0 explicitly enables apply; it must not be treated as dry-run'
    );

    const real = await runRetention({
      force: true,
      dryRun: false,
      now,
      windows: WINDOWS,
      quiet: true,
    });
    assert.deepStrictEqual(real.counts, EXPECTED, 'real run counts are wrong');
    pass(real.total === EXPECTED_TOTAL, `real run deleted ${EXPECTED_TOTAL} rows`);

    assertSameIds(
      await prisma.session.findMany({ where: { userId }, select: { id: true } }),
      ['exact-revoked', 'recent-revoked', 'expired-exact', 'active', 'recent-revoke-old-expiry'],
      sessionIds,
      'sessions'
    );
    assertSameIds(
      await prisma.authToken.findMany({ where: { userId }, select: { id: true } }),
      ['used-exact', 'used-recent', 'expired-exact', 'active'],
      authIds,
      'auth tokens'
    );
    assertSameIds(
      await prisma.notification.findMany({ where: { userId }, select: { id: true } }),
      ['read-exact', 'read-recent', 'unread-exact', 'unread-recent', 'read-recent-created-old'],
      notificationIds,
      'notifications'
    );
    assertSameIds(
      await prisma.emailOutbox.findMany({
        where: { dedupeKey: { startsWith: OUTBOX_PREFIX } },
        select: { id: true },
      }),
      [
        'sent-exact',
        'sent-recent',
        'sent-null-exact',
        'sent-null-recent',
        'failed-exact',
        'failed-recent',
        'pending-old',
        'sending-old',
      ],
      outboxIds,
      'email outbox'
    );

    const messages = await prisma.eventChatMessage.findMany({
      where: { senderId: userId },
      select: { text: true },
      orderBy: { text: 'asc' },
    });
    assert.deepStrictEqual(
      messages.map((message) => message.text),
      ['', 'deleted-exact', 'kept'],
      'only event messages deleted past the window lose their text'
    );

    const afterReal = await snapshotCounts();
    pass(afterReal.complaints === 2, 'EmailComplaint rows were not touched by retention');
    pass(afterReal.report === 1, 'Report evidence was not touched by retention');
    pass(afterReal.suppression === 1, 'EmailSuppression state was not touched by retention');
    pass(afterReal.moderatorAuthEvent === 1, 'ModeratorAuthEvent was not touched by retention');
    pass(
      afterReal.outbox === 8,
      'PENDING/SENDING and boundary/fallback outbox rows were not touched by retention'
    );
    pass(
      (await prisma.emailOutbox.count({
        where: {
          dedupeKey: {
            in: [`${OUTBOX_PREFIX}sent-null-exact`, `${OUTBOX_PREFIX}sent-null-recent`],
          },
        },
      })) === 2,
      'SENT rows without sentAt respect the exact createdAt boundary and keep recent rows'
    );
    const survivingReport = await prisma.report.findUnique({
      where: { id: reportId ?? '__none__' },
      select: { evidence: true, details: true },
    });
    assert.deepStrictEqual(
      survivingReport?.evidence,
      { keep: true },
      'Report.evidence was changed by retention'
    );
    pass(survivingReport?.details === 'must survive', 'Report.evidence JSON survives exactly');
    const survivingAction = await prisma.moderationAction.findUnique({
      where: { id: moderationActionId ?? '__none__' },
    });
    pass(survivingAction !== null, 'ModerationAction survives retention');
    pass(
      survivingAction?.targetId === reportId,
      'ModerationAction still points at the retained report'
    );

    const second = await runRetention({
      force: true,
      dryRun: false,
      now,
      windows: WINDOWS,
      quiet: true,
    });
    pass(second.total === 0, 'a second real run is idempotent (0 rows)');
    assert.deepStrictEqual(await snapshotCounts(), afterReal, 'the second run changed rows');
    const interval = await runRetention({
      dryRun: true,
      now: now + 1000,
      windows: WINDOWS,
      quiet: true,
    });
    pass(interval.skipped === 'interval', 'the unforced daily timer skips after a successful run');
    pass(
      interval.total === 0 && interval.counts.sessions === 0,
      'the interval skip reports no work and deletes nothing'
    );

    // --- two replicas: one holds the transaction-scoped lock -----------------
    const lockVictim = 'lock-victim';
    await prisma.session.create({
      data: {
        userId,
        tokenHash: `${RUN_ID}:session:${lockVictim}`,
        revokedAt: new Date(sessionCutoff.getTime() - 1000),
        idleExpiresAt: new Date(now + 10 * DAY_MS),
        absoluteExpiresAt: new Date(now + 10 * DAY_MS),
        expiresAt: new Date(now + 10 * DAY_MS),
      },
    }).then((row) => {
      sessionIds[lockVictim] = row.id;
    });
    // Move past the previous successful run's 24h interval, so the follow-up
    // below can prove a lock-skipped run did NOT mark the daily timer.
    const lockNow = now + 25 * 60 * 60 * 1000;
    const holder = spawnWorker(['--hold-lock'], { LOCK_HOLD_MS: '12000' });
    await waitForOutput(holder, 'LOCK_HELD', 20_000);
    const locked = await runRetention({
      force: true,
      dryRun: false,
      now: lockNow,
      windows: WINDOWS,
      quiet: true,
    });
    pass(locked.skipped === 'locked', 'the second replica reports skipped=locked');
    pass(locked.total === 0, 'the locked replica deleted nothing');
    pass(
      (await prisma.session.findUnique({ where: { id: sessionIds[lockVictim] } })) !== null,
      'the eligible row survived while the other replica held the lock'
    );
    const cliLocked = await runScript('scripts/retention/cli.ts', ['--apply'], {
      RETENTION_DRY_RUN: '0',
    });
    pass(cliLocked.code === 2, 'the CLI exits 2 instead of reporting a false successful prune');
    pass(
      /another replica holds the advisory lock/.test(cliLocked.stderr),
      'the CLI names the lock as the reason nothing was deleted'
    );
    const holderExit = await waitForExit(holder, 25_000);
    pass(
      holderExit === 0,
      `lock holder released cleanly ('${RETENTION_LOCK_KEY}', code ${holderExit})`
    );

    const afterLock = await runRetention({
      dryRun: false,
      now: lockNow + 60 * 60 * 1000,
      windows: WINDOWS,
      quiet: true,
    });
    pass(
      afterLock.skipped === null,
      'a lock-skipped replica retries on the next tick instead of waiting 24h'
    );
    // The clock moved 26h, so the earlier exact-boundary rows are legitimately
    // eligible too; the point here is that the retry ran and removed the victim.
    pass(afterLock.counts.sessions >= 1, 'the retry deletes eligible sessions after the lock is released');
    pass(
      (await prisma.session.findUnique({ where: { id: sessionIds[lockVictim] } })) === null,
      'the lock-victim row is gone after the unlocked run'
    );

    // --- a failed transaction must not mark the daily timer -----------------
    // The lock-skip test proves a skipped run retries. This forces a real
    // DELETE failure so the transaction rolls back and lastRunAt stays old; an
    // unforced run shortly afterwards must retry instead of waiting 24 hours.
    await dropFailureTrigger();
    const failNow = lockNow + 50 * 60 * 60 * 1000;
    const failVictim = 'fail-victim';
    const failRow = await prisma.session.create({
      data: {
        userId,
        tokenHash: `${RUN_ID}:session:${failVictim}`,
        revokedAt: new Date(failNow - 31 * DAY_MS),
        idleExpiresAt: new Date(failNow + 10 * DAY_MS),
        absoluteExpiresAt: new Date(failNow + 10 * DAY_MS),
        expiresAt: new Date(failNow + 10 * DAY_MS),
      },
    });
    sessionIds[failVictim] = failRow.id;
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION retention_test_fail_session_delete()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'retention test forced delete failure';
      END;
      $$;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER retention_test_fail_session_delete
      BEFORE DELETE ON "Session"
      FOR EACH ROW EXECUTE FUNCTION retention_test_fail_session_delete();
    `);
    await assert.rejects(
      () =>
        runRetention({
          force: true,
          dryRun: false,
          now: failNow,
          windows: WINDOWS,
          quiet: true,
        }),
      /retention test forced delete failure/,
      'a failed transaction must reject the run'
    );
    pass(true, 'a forced database failure rejects the run');
    pass(
      (await prisma.session.findUnique({ where: { id: sessionIds[failVictim] } })) !== null,
      'a failed transaction rolled back its deletes'
    );
    await dropFailureTrigger();
    const retryAfterFailure = await runRetention({
      dryRun: false,
      now: failNow + 60_000,
      windows: WINDOWS,
      quiet: true,
    });
    pass(
      retryAfterFailure.skipped === null,
      'a failed run does not mark the daily interval; the next tick retries'
    );
    pass(
      (await prisma.session.findUnique({ where: { id: sessionIds[failVictim] } })) === null,
      'the retry deletes the row the failed transaction left behind'
    );

    // --- complaint ownership regression -------------------------------------
    const pruned = await pruneOldComplaints(now, true);
    pass(pruned === 1, 'pruneOldComplaints still deletes exactly the 30-day-old complaint');
    pass(
      (await prisma.emailComplaint.count({ where: { email: { startsWith: EMAIL_PREFIX } } })) === 1,
      'the recent complaint survives the existing prune'
    );

    // --- successful operator apply through the CLI -------------------------
    // Run this last: the operator CLI uses the wall clock and applies every
    // class, so it may legitimately delete rows the boundary assertions above
    // deliberately kept. The suite's in-process run is not this path; cli.ts
    // parses --apply and the environment itself. Exercise a no-lock apply.
    const cliVictim = 'cli-victim';
    const cliRow = await prisma.session.create({
      data: {
        userId,
        tokenHash: `${RUN_ID}:session:${cliVictim}`,
        revokedAt: new Date(now - 31 * DAY_MS),
        idleExpiresAt: new Date(now + 10 * DAY_MS),
        absoluteExpiresAt: new Date(now + 10 * DAY_MS),
        expiresAt: new Date(now + 10 * DAY_MS),
      },
    });
    sessionIds[cliVictim] = cliRow.id;
    const cliApplied = await runScript('scripts/retention/cli.ts', ['--apply'], {
      RETENTION_DRY_RUN: '0',
    });
    pass(cliApplied.code === 0, 'the CLI --apply exits 0 when it owns the lock');
    const cliReport = parseReport(cliApplied.stdout);
    pass(cliReport.dryRun === false, 'the CLI --apply report says dryRun=false');
    pass(cliReport.counts.sessions >= 1, 'the CLI --apply deletes an eligible session');
    pass(
      (await prisma.session.findUnique({ where: { id: sessionIds[cliVictim] } })) === null,
      'the CLI --apply removed the eligible row instead of only counting it'
    );

    // --- scheduled config path (no dryRun override) -------------------------
    // reportOnce() calls runRetention({ force: true }) and reads dryRun from
    // config. This is the disposable-DB proof that env RETENTION_DRY_RUN=0 makes
    // the scheduled path apply, not only the in-process/CLI overrides.
    const scheduledVictim = 'scheduled-victim';
    const scheduledExact = 'scheduled-exact-boundary';
    const scheduledVictimRow = await prisma.session.create({
      data: {
        userId,
        tokenHash: `${RUN_ID}:session:${scheduledVictim}`,
        revokedAt: new Date(now - 31 * DAY_MS),
        idleExpiresAt: new Date(now + 10 * DAY_MS),
        absoluteExpiresAt: new Date(now + 10 * DAY_MS),
        expiresAt: new Date(now + 10 * DAY_MS),
      },
    });
    const scheduledExactRow = await prisma.session.create({
      data: {
        userId,
        tokenHash: `${RUN_ID}:session:${scheduledExact}`,
        revokedAt: new Date(now - WINDOWS.sessionDays * DAY_MS),
        idleExpiresAt: new Date(now + 10 * DAY_MS),
        absoluteExpiresAt: new Date(now + 10 * DAY_MS),
        expiresAt: new Date(now + 10 * DAY_MS),
      },
    });
    sessionIds[scheduledVictim] = scheduledVictimRow.id;
    sessionIds[scheduledExact] = scheduledExactRow.id;
    const scheduled = await runWorker(['--report', `--now=${now}`], {
      RETENTION_DRY_RUN: '0',
    });
    pass(scheduled.code === 0, 'the no-override scheduled report exits 0');
    const scheduledReport = parseReport(scheduled.stdout);
    pass(
      scheduledReport.dryRun === false,
      'the no-override scheduled path applies when RETENTION_DRY_RUN=0'
    );
    pass(
      (await prisma.session.findUnique({ where: { id: sessionIds[scheduledVictim] } })) === null,
      'the no-override scheduled path deletes the eligible row'
    );
    pass(
      (await prisma.session.findUnique({ where: { id: sessionIds[scheduledExact] } })) !== null,
      'the no-override scheduled path keeps the exact cutoff row'
    );

    console.log(`RETENTION_TESTS=${checks}`);
    console.log('RESULT=PASS');
  } finally {
    await dropFailureTrigger();
    if (testUserId) {
      // Deleting the owner cascades sessions, auth tokens, notifications and
      // reports. Independent fixtures are removed by their own prefix.
      await prisma.emailOutbox
        .deleteMany({ where: { dedupeKey: { startsWith: OUTBOX_PREFIX } } })
        .catch(() => undefined);
      await prisma.emailComplaint
        .deleteMany({ where: { email: { startsWith: EMAIL_PREFIX } } })
        .catch(() => undefined);
      await prisma.emailSuppression
        .deleteMany({ where: { email: { startsWith: EMAIL_PREFIX } } })
        .catch(() => undefined);
      await prisma.moderatorAuthEvent
        .deleteMany({ where: { email: { startsWith: EMAIL_PREFIX } } })
        .catch(() => undefined);
      if (moderationActionId) {
        await prisma.moderationAction
          .deleteMany({ where: { id: moderationActionId } })
          .catch(() => undefined);
      }
      if (moderatorId) {
        await prisma.moderator.deleteMany({ where: { id: moderatorId } }).catch(() => undefined);
      }
      await prisma.event.deleteMany({ where: { hostId: testUserId } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { id: testUserId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  }
}

async function holdLock(): Promise<void> {
  const holdMs = Number(process.env.LOCK_HOLD_MS || '3000');
  assert.ok(Number.isFinite(holdMs) && holdMs > 0, 'LOCK_HOLD_MS must be positive');
  let acquired = false;
  await prisma.$transaction(
    async (tx) => {
      const lock = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext(${RETENTION_LOCK_KEY})::bigint) AS locked
      `;
      if (!lock[0]?.locked) return;
      acquired = true;
      console.log('LOCK_HELD');
      await new Promise((resolve) => setTimeout(resolve, holdMs));
    },
    // The default 5s transaction timeout is the same as the hold; a slow
    // machine would otherwise release the lock before the parent probes it.
    { timeout: holdMs + 5000, maxWait: 10_000 }
  );
  await prisma.$disconnect();
  if (!acquired) {
    console.log('LOCK_BUSY');
    process.exitCode = 2;
  }
}

async function reportOnce(): Promise<void> {
  const nowArg = process.argv.find((arg) => arg.startsWith('--now='));
  const now = nowArg ? Number(nowArg.slice('--now='.length)) : undefined;
  assert.ok(now === undefined || Number.isFinite(now), '--now must be a numeric epoch millisecond');
  const report = await runRetention({
    force: true,
    quiet: true,
    ...(now === undefined ? {} : { now }),
  });
  console.log(JSON.stringify(report));
  await prisma.$disconnect();
}

async function configCheck(): Promise<void> {
  console.log(`CONFIG_OK DRY_RUN=${config.retention.dryRun}`);
  await prisma.$disconnect();
}

const mode = process.argv[2] || '';
void (mode === '--hold-lock'
  ? holdLock()
  : mode === '--report'
    ? reportOnce()
    : mode === '--config-check'
      ? configCheck()
      : main()
).catch((error) => {
  console.error(`[retention-test] ERROR ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
