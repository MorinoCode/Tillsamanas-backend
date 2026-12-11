/**
 * Email launch gate acceptance suite.
 *
 *   cd backend && npm run test:mail
 *
 * Start the API against the configured database with:
 *
 *   NODE_ENV=test RATE_LIMITS_DISABLED=1 \
 *   MAIL_TRANSPORT=file MAIL_DIR=/tmp/tillsamanas-mail \
 *   MAIL_WEBHOOK_SECRET=test-webhook-secret \
 *   METRICS_TOKEN=test-metrics-token PORT=4000 node dist/server.js
 *
 * What this suite proves without a provider account:
 *  - verification and reset mail really reach the file inbox with a working link;
 *  - those security emails carry no List-Unsubscribe header and no preference link;
 *  - member mail carries RFC 8058 `List-Unsubscribe` + `List-Unsubscribe-Post`;
 *  - the one-click POST answers 2xx, is idempotent, and clears queued member mail;
 *  - GET never changes state, and the `prefs`/`unsub` capabilities are not
 *    interchangeable;
 *  - the preference and unsubscribe pages are fa/sv/en and RTL-correct;
 *  - resend mints a fresh token and a fresh dedupe key, and the old link dies;
 *  - a complaint webhook stores a typed complaint and the 24h rate is exposed;
 *  - a daily canary is queued once per UTC day, reaches the file inbox and
 *    exposes its real age; missing/stale/FAILED states trigger the alert policy;
 *  - a bounce webhook stores a deduplicated event, exposes the 24h bounce rate
 *    and prunes old events at the same 30-day boundary as complaints;
 *  - the outbox retries a genuinely failing provider call, reaches FAILED after
 *    the budget and posts the ops alert.
 *
 * It does not prove SPF/DKIM/DMARC alignment or Gmail/Outlook inbox placement:
 * those need a real domain, DNS and provider credentials.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { prisma } from '../../src/db/prisma';
import { config } from '../../src/config';
import { processEmailOutbox } from '../../src/services/emailOutbox';
import {
  BOUNCE_MIN_VOLUME,
  BOUNCE_REALERT_MS,
  COMPLAINT_MIN_VOLUME,
  COMPLAINT_REALERT_MS,
  bounceRateBreached,
  complaintRate,
  complaintRateBreached,
  pruneOldBounces,
  pruneOldComplaints,
  shouldAlertBounceRate,
  shouldAlertComplaintRate,
} from '../../src/services/opsMonitor';
import { bounceRate } from '../../src/services/opsStatus';
import {
  CANARY_REALERT_MS,
  canaryDedupeKey,
  canaryHealth,
  ensureDailyCanary,
  maybeAlertCanary,
  shouldAlertEmailCanary,
  type CanaryReason,
} from '../../src/services/emailCanary';
import { deleteTestUsers } from '../cleanup-test-users';
import {
  E2E_ORIGIN as ORIGIN,
  MAIL_DIR,
  apiCall,
  findMail,
  registerTestAccount,
  sleep,
  tokenFromUrl,
  type E2ERequest,
  type E2EResponse,
} from './harness';

const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PASSWORD = 'Mail-e2e-passw0rd!';
const WEBHOOK_SECRET = process.env.MAIL_WEBHOOK_SECRET || '';
const METRICS_TOKEN = process.env.METRICS_TOKEN || '';

interface Account {
  id: string;
  email: string;
  token: string;
}

async function call(
  pathName: string,
  init: E2ERequest = {}
): Promise<E2EResponse> {
  return apiCall(pathName, {
    ...init,
    // This suite asserts on rendered HTML pages; keep the old Accept default.
    headers: { accept: 'text/html,application/json', ...(init.headers || {}) },
  });
}

async function register(label: string, lang: 'fa' | 'sv' | 'en'): Promise<Account> {
  return registerTestAccount({
    email: `mail.${RUN_ID}.${label}@example.test`,
    password: PASSWORD,
    name: `Mail ${label}`,
    city: 'Stockholm',
    age: 30,
    lang,
  });
}

async function readMail(
  recipient: string,
  predicate: (raw: string) => boolean = () => true,
  since = Date.now() - 20_000
): Promise<string> {
  return findMail({ recipient, matches: predicate, since });
}

function headerBlock(raw: string): string {
  return raw.split(/\r?\n\r?\n/)[0] ?? '';
}

function header(raw: string, name: string): string | null {
  const match = headerBlock(raw).match(new RegExp(`^${name}: (.*)$`, 'mi'));
  return match ? match[1].trim() : null;
}

function metricNumber(body: string, name: string): number {
  const match = body.match(new RegExp(`^${name} ([\\d.-]+)$`, 'm'));
  assert.ok(match, `metric ${name} is missing`);
  const value = Number(match[1]);
  assert.ok(Number.isFinite(value), `metric ${name} is not finite: ${match[1]}`);
  return value;
}

function unsubUrlOf(raw: string): string {
  const value = header(raw, 'List-Unsubscribe');
  assert.ok(value, 'member mail is missing List-Unsubscribe');
  const match = value.match(/^<(.+)>$/);
  assert.ok(match, `List-Unsubscribe is not a single bracketed URI: ${value}`);
  return match[1];
}

function prefsUrlOf(raw: string): string {
  const match = raw.match(/^(?:Email preferences|تنظیمات ایمیل|E-postinställningar): (\S+)$/m);
  assert.ok(match, 'member mail is missing a preference link');
  return match[1];
}

interface Sink {
  url: string;
  alerts: Array<{ subject: string; text: string }>;
  close: () => Promise<void>;
}

async function startAlertSink(): Promise<Sink> {
  const alerts: Array<{ subject: string; text: string }> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        alerts.push(JSON.parse(body));
      } catch {
        alerts.push({ subject: '', text: body });
      }
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'alert sink did not bind');
  return {
    url: `http://127.0.0.1:${address.port}/alerts`,
    alerts,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
}

const USER_IDS: string[] = [];
const OUTBOX_KEYS: string[] = [];

async function main(): Promise<void> {
  const checks: string[] = [];
  const check = (name: string) => {
    checks.push(name);
    console.log(`  ✓ ${name}`);
  };

  console.log(`\n▶ Email launch gate against ${ORIGIN}\n`);
  const health = await fetch(`${ORIGIN}/api/health`).catch(() => null);
  assert.equal(health?.status, 200, `API not reachable at ${ORIGIN}`);
  assert.ok(WEBHOOK_SECRET, 'start the API with MAIL_WEBHOOK_SECRET set for this suite');
  assert.ok(METRICS_TOKEN, 'start the API with METRICS_TOKEN set for this suite');
  assert.ok(config.mail.canaryTo, 'start the API with MAIL_CANARY_TO set for this suite');

  // ------------------------------------------------------------ daily canary
  const initialMetrics = await fetch(`${ORIGIN}/api/metrics`, {
    headers: { authorization: `Bearer ${METRICS_TOKEN}`, accept: 'text/plain' },
  });
  assert.equal(initialMetrics.status, 200, `metrics -> ${initialMetrics.status}`);
  assert.equal(
    metricNumber(await initialMetrics.text(), 'tillsamanas_email_canary_age_seconds'),
    -1,
    'the canary age must be -1 before a canary has ever been accepted'
  );

  const canaryDay = new Date('2031-01-01T00:00:00.000Z');
  const canaryKey = canaryDedupeKey(canaryDay);
  OUTBOX_KEYS.push(canaryKey);
  const canaryQueuedAt = Date.now();
  assert.equal(await ensureDailyCanary(canaryDay), true, 'the daily canary was not queued');
  assert.equal(await ensureDailyCanary(canaryDay), false, 'a second canary was queued for the same day');
  await processEmailOutbox(50);

  let canaryRow: { status: string; dedupeKey: string } | null = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    canaryRow = await prisma.emailOutbox.findUnique({
      where: { dedupeKey: canaryKey },
      select: { status: true, dedupeKey: true },
    });
    if (canaryRow?.status === 'SENT') break;
    await sleep(100);
  }
  assert.equal(canaryRow?.status, 'SENT', 'the canary did not reach a provider acceptance');
  assert.equal(
    await prisma.emailOutbox.count({ where: { dedupeKey: canaryKey } }),
    1,
    'the UTC dedupe key allowed two canary rows'
  );
  const canaryMail = await readMail(
    config.mail.canaryTo,
    (raw) => header(raw, 'Subject') === 'Tillsamanas email canary',
    canaryQueuedAt
  );
  assert.equal(header(canaryMail, 'List-Unsubscribe'), null, 'the canary carried an unsubscribe header');
  assert.match(canaryMail, /No action is required\./);

  const afterCanaryMetrics = await fetch(`${ORIGIN}/api/metrics`, {
    headers: { authorization: `Bearer ${METRICS_TOKEN}`, accept: 'text/plain' },
  });
  assert.equal(afterCanaryMetrics.status, 200);
  assert.ok(
    metricNumber(await afterCanaryMetrics.text(), 'tillsamanas_email_canary_age_seconds') >= 0,
    'a SENT canary did not expose a real age'
  );
  check('the daily canary is queued once per UTC day, reaches the inbox and exposes its age');

  const canaryNow = Date.now();
  const hour = 60 * 60 * 1000;
  const missingCanary = canaryHealth({ configured: true, latestStatus: null, now: canaryNow });
  assert.equal(missingCanary.reason, 'missing');
  const pendingCanary = canaryHealth({
    configured: true,
    latestStatus: 'PENDING',
    latestAt: new Date(canaryNow),
    now: canaryNow,
  });
  assert.equal(pendingCanary.reason, 'pending');
  assert.equal(pendingCanary.healthy, true, 'a queued canary must not page as missing');
  const stuckPending = canaryHealth({
    configured: true,
    latestStatus: 'PENDING',
    latestAt: new Date(canaryNow - 31 * 60 * 1000),
    now: canaryNow,
  });
  assert.equal(stuckPending.reason, 'missing', 'an old pending canary must not hide forever');
  assert.equal(stuckPending.healthy, false, 'an old pending canary is not healthy');
  const stuckWithRecentSuccess = canaryHealth({
    configured: true,
    latestStatus: 'PENDING',
    latestAt: new Date(canaryNow - 31 * 60 * 1000),
    latestSentAt: new Date(canaryNow - 20 * hour),
    now: canaryNow,
  });
  assert.equal(
    stuckWithRecentSuccess.reason,
    'stuck',
    'a stuck pending row with a recent success must not look healthy'
  );
  const pendingWithStaleSuccess = canaryHealth({
    configured: true,
    latestStatus: 'PENDING',
    latestAt: new Date(canaryNow),
    latestSentAt: new Date(canaryNow - 27 * hour),
    maxAgeHours: 26,
    now: canaryNow,
  });
  assert.equal(
    pendingWithStaleSuccess.reason,
    'stale',
    'a fresh pending row must not mask an already-stale accepted canary'
  );
  assert.equal(
    shouldAlertEmailCanary({
      reason: 'pending',
      lastReason: 'missing',
      lastAlertAt: canaryNow,
      now: canaryNow + hour,
    }),
    false,
    'a pending canary alerted'
  );
  const staleCanary = canaryHealth({
    configured: true,
    latestStatus: 'SENT',
    latestSentAt: new Date(canaryNow - 27 * hour),
    maxAgeHours: 26,
    now: canaryNow,
  });
  assert.equal(staleCanary.reason, 'stale');
  const failedCanary = canaryHealth({
    configured: true,
    latestStatus: 'FAILED',
    latestSentAt: new Date(canaryNow - hour),
    now: canaryNow,
  });
  assert.equal(failedCanary.reason, 'failed');
  assert.equal(
    canaryHealth({
      configured: true,
      latestStatus: 'SENT',
      latestSentAt: new Date(canaryNow - 26 * hour),
      maxAgeHours: 26,
      now: canaryNow,
    }).reason,
    'healthy',
    'a canary exactly at the max age must still be healthy'
  );
  assert.equal(
    canaryHealth({ configured: false, latestStatus: null, now: canaryNow }).reason,
    'disabled'
  );
  for (const reason of ['missing', 'stale', 'failed', 'stuck'] as const) {
    assert.equal(
      shouldAlertEmailCanary({ reason, lastReason: 'healthy', lastAlertAt: 0, now: canaryNow }),
      true,
      `canary ${reason} did not trigger the first alert`
    );
    assert.equal(
      shouldAlertEmailCanary({
        reason,
        lastReason: reason,
        lastAlertAt: canaryNow,
        now: canaryNow + hour,
      }),
      false,
      `canary ${reason} re-alerted inside the cooldown`
    );
    assert.equal(
      shouldAlertEmailCanary({
        reason,
        lastReason: reason,
        lastAlertAt: canaryNow,
        now: canaryNow + CANARY_REALERT_MS,
      }),
      true,
      `canary ${reason} never re-alerted`
    );
  }
  assert.equal(
    shouldAlertEmailCanary({
      reason: 'healthy',
      lastReason: 'stale',
      lastAlertAt: canaryNow,
      now: canaryNow + hour,
    }),
    false,
    'a healthy canary alerted'
  );
  assert.equal(
    shouldAlertEmailCanary({
      reason: 'failed',
      lastReason: 'missing',
      lastAlertAt: canaryNow,
      now: canaryNow + hour,
    }),
    true,
    'a changed canary failure reason did not alert immediately'
  );
  check(
    'canary pending is quiet; missing, stale, stuck and FAILED are alert-worthy with an edge-triggered cooldown'
  );

  // The pure policy above is paired with a real alert delivery: the sink is an
  // HTTP server, so a broken wiring would leave `alerts` empty even though the
  // predicate returned true.
  const canarySink = await startAlertSink();
  const previousCanaryWebhook = config.opsAlertWebhookUrl;
  const previousEmailWorker = config.emailWorker;
  const previousCanaryDisabled = config.mail.canaryDisabled;
  try {
    config.opsAlertWebhookUrl = canarySink.url;
    // The acceptance API intentionally runs with EMAIL_WORKER=off so the suite
    // controls enqueueing. Enable the alert path explicitly for these probes.
    config.emailWorker = true;
    config.mail.canaryDisabled = false;
    let canaryState: { reason: CanaryReason; lastAlertAt: number } = {
      reason: 'healthy',
      lastAlertAt: 0,
    };
    const cases = [
      {
        reason: 'missing' as const,
        latestStatus: null,
        latestAt: null,
        latestSentAt: null,
      },
      {
        reason: 'stale' as const,
        latestStatus: 'SENT',
        latestAt: null,
        latestSentAt: new Date(canaryNow - 27 * hour),
      },
      {
        reason: 'failed' as const,
        latestStatus: 'FAILED',
        latestAt: null,
        latestSentAt: new Date(canaryNow - hour),
      },
      {
        reason: 'stuck' as const,
        latestStatus: 'PENDING',
        latestAt: new Date(canaryNow - 31 * 60 * 1000),
        latestSentAt: new Date(canaryNow - 20 * hour),
      },
    ];
    for (const [index, entry] of cases.entries()) {
      const result = await maybeAlertCanary({
        latestStatus: entry.latestStatus,
        latestAt: entry.latestAt,
        latestSentAt: entry.latestSentAt,
        lastReason: canaryState.reason,
        lastAlertAt: canaryState.lastAlertAt,
        now: canaryNow + index * 1000,
      });
      assert.equal(result.reason, entry.reason);
      assert.equal(result.alerted, true, `canary ${entry.reason} did not post an ops alert`);
      canaryState = { reason: result.reason, lastAlertAt: result.lastAlertAt };
    }
    const alertDeadline = Date.now() + 3_000;
    while (canarySink.alerts.length < 4 && Date.now() < alertDeadline) await sleep(25);
    assert.equal(canarySink.alerts.length, 4, 'not every canary failure posted an ops alert');
    assert.match(canarySink.alerts[0].subject, /Email canary needs attention/);
    assert.match(canarySink.alerts[0].text, /Canary state: missing/);
    assert.match(canarySink.alerts[1].text, /Canary state: stale/);
    assert.match(canarySink.alerts[2].text, /Canary state: failed/);
    assert.match(canarySink.alerts[3].text, /Canary state: stuck/);
    const cooled = await maybeAlertCanary({
      latestStatus: 'FAILED',
      latestSentAt: new Date(canaryNow - hour),
      lastReason: 'failed',
      lastAlertAt: canaryState.lastAlertAt,
      now: canaryState.lastAlertAt + hour,
    });
    assert.equal(cooled.alerted, false, 'canary re-alerted inside the cooldown');
    const recovered = await maybeAlertCanary({
      latestStatus: 'SENT',
      latestSentAt: new Date(canaryNow),
      lastReason: 'failed',
      lastAlertAt: canaryState.lastAlertAt,
      now: canaryNow + 2 * hour,
    });
    assert.equal(recovered.reason, 'healthy');
    assert.equal(recovered.alerted, false, 'a healthy canary posted an alert');
    const alertCountBeforeDrill = canarySink.alerts.length;
    config.emailWorker = false;
    config.mail.canaryDisabled = true;
    const drill = await maybeAlertCanary({
      latestStatus: null,
      latestSentAt: null,
      lastReason: 'healthy',
      lastAlertAt: 0,
      now: canaryNow + 3 * hour,
    });
    assert.equal(drill.reason, 'disabled', 'a deliberate worker-off drill was not disabled');
    assert.equal(drill.alerted, false, 'a deliberate worker-off drill posted a canary alert');
    assert.equal(
      canarySink.alerts.length,
      alertCountBeforeDrill,
      'a deliberate worker-off drill reached the alert sink'
    );
  } finally {
    config.opsAlertWebhookUrl = previousCanaryWebhook;
    config.emailWorker = previousEmailWorker;
    config.mail.canaryDisabled = previousCanaryDisabled;
    await canarySink.close();
  }
  check('canary failures post real alert webhooks; cooldown and recovery are enforced');

  const host = await register('host', 'fa');
  const faMember = await register('fa', 'fa');
  const svMember = await register('sv', 'sv');
  const enMember = await register('en', 'en');
  const resendUser = await register('resend', 'en');
  const resetUser = await register('reset', 'en');
  USER_IDS.push(host.id, faMember.id, svMember.id, enMember.id, resendUser.id, resetUser.id);

  // ------------------------------------------------- security mail really works
  const verifyMail = await readMail(resendUser.email, (raw) => /\/auth\/verify\?token=/.test(raw));
  const verifyToken = tokenFromUrl(verifyMail);
  assert.equal(header(verifyMail, 'List-Unsubscribe'), null, 'verification mail carried List-Unsubscribe');
  assert.equal(header(verifyMail, 'List-Unsubscribe-Post'), null);
  assert.doesNotMatch(verifyMail, /\/email\/(unsubscribe|preferences)/);
  check('verification mail reaches the inbox with the real link and no unsubscribe/preference copy');

  const resetRequestedAt = Date.now();
  const resetRequest = await call('/auth/forgot-password', {
    method: 'POST',
    body: { email: resetUser.email, lang: 'en' },
  });
  assert.equal(resetRequest.status, 200, resetRequest.body);
  const resetMail = await readMail(resetUser.email, (raw) => /\/auth\/reset\?token=/.test(raw), resetRequestedAt);
  const resetToken = tokenFromUrl(resetMail);
  assert.equal(header(resetMail, 'List-Unsubscribe'), null, 'reset mail carried List-Unsubscribe');
  assert.equal(header(resetMail, 'List-Unsubscribe-Post'), null);
  assert.doesNotMatch(resetMail, /\/email\/(unsubscribe|preferences)/);
  const resetResult = await call('/auth/reset-password', {
    method: 'POST',
    body: { token: resetToken, password: 'New-mail-passw0rd!' },
  });
  assert.equal(resetResult.status, 200, resetResult.body);
  check('password-reset mail reaches the inbox, works, and never offers unsubscribe');

  // ------------------------------------------------------- resend = fresh link
  const resendRequestedAt = Date.now();
  const resendRequest = await call('/auth/resend-verification', {
    method: 'POST',
    token: resendUser.token,
    body: { lang: 'en' },
  });
  assert.equal(resendRequest.status, 200, resendRequest.body);
  assert.equal(JSON.parse(resendRequest.body).sent, true, 'resend did not queue a fresh link');
  const resendMail = await readMail(
    resendUser.email,
    (raw) => /\/auth\/verify\?token=/.test(raw),
    resendRequestedAt
  );
  const resendToken = tokenFromUrl(resendMail);
  assert.notEqual(resendToken, verifyToken, 'resend reused the previous verification token');
  const resendRows = await prisma.emailOutbox.findMany({
    where: { to: resendUser.email, kind: 'auth_verify' },
    orderBy: { createdAt: 'asc' },
    select: { dedupeKey: true },
  });
  assert.ok(resendRows.length >= 2, 'resend did not enqueue a second row');
  assert.equal(
    new Set(resendRows.map((row) => row.dedupeKey)).size,
    resendRows.length,
    'resend reused a dedupe key'
  );
  const staleVerify = await call('/auth/verify-email', {
    method: 'POST',
    body: { token: verifyToken },
  });
  assert.equal(staleVerify.status, 400, 'the superseded verification link still worked');
  const freshVerify = await call('/auth/verify-email', {
    method: 'POST',
    body: { token: resendToken },
  });
  assert.equal(freshVerify.status, 200, freshVerify.body);
  check('resend mints a new token and dedupe key, kills the old link and the new link verifies');

  // ------------------------------------------------------- member mail headers
  const inviteResults = [] as Array<{ account: Account; raw: string }>;
  for (const account of [faMember, svMember, enMember]) {
    const invited = await call('/invites', {
      method: 'POST',
      token: host.token,
      body: { recipientId: account.id, type: 'PLAN', planType: 'Fika' },
    });
    assert.equal(invited.status, 201, `invite ${account.email}: ${invited.status} ${invited.body}`);
    const raw = await readMail(account.email, (value) => header(value, 'List-Unsubscribe') !== null);
    inviteResults.push({ account, raw });
  }
  for (const { account, raw } of inviteResults) {
    assert.equal(
      header(raw, 'List-Unsubscribe-Post'),
      'List-Unsubscribe=One-Click',
      `one-click marker missing for ${account.email}`
    );
    const url = unsubUrlOf(raw);
    assert.match(url, /^https?:\/\/[^/]+\/api\/v1\/email\/unsubscribe\?token=/, 'bad List-Unsubscribe URI');
    assert.ok(
      raw.includes(`Unsubscribe from member emails:`) ||
        raw.includes('لغو اشتراک ایمیل‌های عضوی:') ||
        raw.includes('Avsluta prenumerationen på medlemsmejl:'),
      `visible unsubscribe link missing for ${account.email}`
    );
  }
  const footerLanguages = inviteResults.map(({ raw }) => {
    if (raw.includes('تنظیمات ایمیل:')) return 'fa';
    if (raw.includes('E-postinställningar:')) return 'sv';
    if (raw.includes('Email preferences:')) return 'en';
    return 'none';
  });
  assert.deepEqual(footerLanguages, ['fa', 'sv', 'en'], 'the footer did not follow the member locale');
  const outboxLocales = await Promise.all(
    inviteResults.map(({ account }) =>
      prisma.emailOutbox.findFirst({
        where: { to: account.email, kind: 'invite_received' },
        select: { locale: true },
      })
    )
  );
  assert.deepEqual(outboxLocales.map((row) => row?.locale), ['fa', 'sv', 'en']);
  check('member mail carries RFC 8058 headers and a localized footer matching the member locale');

  // ------------------------------------------ GET is read-only, POST is 2xx once
  const faUnsubUrl = unsubUrlOf(inviteResults[0].raw);
  const faUnsubToken = tokenFromUrl(faUnsubUrl);
  const faPrefsToken = tokenFromUrl(prefsUrlOf(inviteResults[0].raw));
  const queuedKey = `event-reminder:unsubtest:${faMember.id}:${Date.now()}`;
  OUTBOX_KEYS.push(queuedKey);
  await prisma.emailOutbox.create({
    data: {
      to: faMember.email,
      subject: 'Queued member mail that unsubscribe must remove',
      text: 'Must not be sent.',
      kind: 'event_reminder',
      userId: faMember.id,
      dedupeKey: queuedKey,
      status: 'PENDING',
    },
  });

  const landing = await call(`/email/unsubscribe?token=${encodeURIComponent(faUnsubToken)}`);
  assert.equal(landing.status, 200, `unsubscribe landing -> ${landing.status}`);
  assert.match(landing.body, /<html lang="fa" dir="rtl">/, 'the landing page is not RTL Persian');
  assert.match(landing.body, /<form method="post">/, 'the landing page has no confirmation form');
  const stillOn = await prisma.user.findUnique({
    where: { id: faMember.id },
    select: { emailNotifications: true, eventReminders: true },
  });
  assert.deepEqual(
    { notifications: stillOn?.emailNotifications, reminders: stillOn?.eventReminders },
    { notifications: true, reminders: true },
    'a GET on the unsubscribe link changed state'
  );

  const oneClick = await call(`/email/unsubscribe?token=${encodeURIComponent(faUnsubToken)}`, {
    method: 'POST',
    rawBody: 'List-Unsubscribe=One-Click',
  });
  assert.equal(oneClick.status, 200, `one-click -> ${oneClick.status} ${oneClick.body}`);
  const off = await prisma.user.findUnique({
    where: { id: faMember.id },
    select: { emailNotifications: true, eventReminders: true },
  });
  assert.equal(off?.emailNotifications, false);
  assert.equal(off?.eventReminders, false);
  assert.equal(
    await prisma.emailOutbox.findUnique({ where: { dedupeKey: queuedKey } }),
    null,
    'one-click unsubscribe left queued member mail behind'
  );
  const repeat = await call(`/email/unsubscribe?token=${encodeURIComponent(faUnsubToken)}`, {
    method: 'POST',
    rawBody: 'List-Unsubscribe=One-Click',
  });
  assert.equal(repeat.status, 200, 'a repeated one-click POST must still be 2xx');
  check('GET is read-only; one-click POST is 2xx, clears preferences and queued mail, and is idempotent');

  // ---------------------------------------------------- capabilities are scoped
  const prefsAsUnsub = await call(`/email/unsubscribe?token=${encodeURIComponent(faPrefsToken)}`, {
    method: 'POST',
    rawBody: 'List-Unsubscribe=One-Click',
  });
  assert.equal(prefsAsUnsub.status, 404, 'a preference token was accepted as an unsubscribe token');
  const svUnsubToken = tokenFromUrl(unsubUrlOf(inviteResults[1].raw));
  const unsubAsPrefs = await call(`/email/preferences?token=${encodeURIComponent(svUnsubToken)}`);
  assert.equal(unsubAsPrefs.status, 404, 'an unsubscribe token opened the preference page');
  const unsubEdit = await call(`/email/preferences?token=${encodeURIComponent(svUnsubToken)}`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: { emailNotifications: false, eventReminders: false },
  });
  assert.equal(unsubEdit.status, 404, 'an unsubscribe token changed preferences');
  const svUntouched = await prisma.user.findUnique({
    where: { id: svMember.id },
    select: { emailNotifications: true, eventReminders: true },
  });
  assert.deepEqual(
    { notifications: svUntouched?.emailNotifications, reminders: svUntouched?.eventReminders },
    { notifications: true, reminders: true }
  );
  check('preference and unsubscribe capabilities cannot be swapped');

  // A token minted before scopes existed stays a preference link and is
  // refused on the narrower unsubscribe URL.
  const legacyPayload = Buffer.from(
    JSON.stringify({ userId: svMember.id, exp: Date.now() + 86_400_000 })
  ).toString('base64url');
  const legacyToken = `${legacyPayload}.${createHmac('sha256', config.emailPreferencesSecret)
    .update(legacyPayload)
    .digest('base64url')}`;
  assert.equal(
    (await call(`/email/preferences?token=${encodeURIComponent(legacyToken)}`)).status,
    200,
    'a pre-scope token no longer opens preferences'
  );
  assert.equal(
    (await call(`/email/unsubscribe?token=${encodeURIComponent(legacyToken)}`)).status,
    404,
    'a pre-scope token was accepted as an unsubscribe token'
  );
  check('a pre-scope capability token still opens preferences and cannot unsubscribe');

  // ---------------------------------------------------------- localized pages
  for (const lang of ['fa', 'sv', 'en'] as const) {
    const page = await call(
      `/email/preferences?token=${encodeURIComponent(faPrefsToken)}&lang=${lang}`
    );
    assert.equal(page.status, 200);
    assert.match(page.body, new RegExp(`<html lang="${lang}"`), `preference page ignored ?lang=${lang}`);
    if (lang === 'fa') assert.match(page.body, /dir="rtl"/);
    if (lang === 'sv') assert.match(page.body, /Spara inställningar/);
    if (lang === 'en') assert.match(page.body, /Save preferences/);
  }
  const afterUnsubPrefs = await call(`/email/preferences?token=${encodeURIComponent(faPrefsToken)}`);
  assert.equal(afterUnsubPrefs.status, 200, 'the preference link died after unsubscribing');
  assert.match(afterUnsubPrefs.body, /<html lang="fa" dir="rtl">/);
  const reEnable = await call(`/email/preferences?token=${encodeURIComponent(faPrefsToken)}`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: { emailNotifications: true, eventReminders: true },
  });
  assert.equal(reEnable.status, 200, reEnable.body);
  const backOn = await prisma.user.findUnique({
    where: { id: faMember.id },
    select: { emailNotifications: true, eventReminders: true },
  });
  assert.deepEqual(
    { notifications: backOn?.emailNotifications, reminders: backOn?.eventReminders },
    { notifications: true, reminders: true },
    'a member could not re-enable mail from the preference page'
  );
  check('preference page honours fa/sv/en and RTL, and re-enabling still works after unsubscribe');

  // ------------------------------- saving unchanged must not delete queued mail
  const keepKey = `invite-keep:${RUN_ID}`;
  OUTBOX_KEYS.push(keepKey);
  await prisma.emailOutbox.create({
    data: {
      to: faMember.email,
      subject: 'Queued invitation that an unchanged save must keep',
      text: 'Must survive pressing Save with both boxes still ticked.',
      kind: 'invite_received',
      userId: faMember.id,
      locale: 'fa',
      dedupeKey: keepKey,
      status: 'PENDING',
    },
  });
  const saveUnchanged = await call(`/email/preferences?token=${encodeURIComponent(faPrefsToken)}`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: { emailNotifications: true, eventReminders: true },
  });
  assert.equal(saveUnchanged.status, 200, saveUnchanged.body);
  assert.ok(
    await prisma.emailOutbox.findUnique({ where: { dedupeKey: keepKey } }),
    'saving the page unchanged deleted a queued member email'
  );

  const reminderKey = `event-reminder:prefs:${faMember.id}:${Date.now()}`;
  const lifecycleKey = `event_updated:prefs:${faMember.id}:${Date.now()}`;
  OUTBOX_KEYS.push(reminderKey, lifecycleKey);
  await prisma.emailOutbox.createMany({
    data: [
      {
        to: faMember.email,
        subject: 'Queued reminder',
        text: 'Only the reminder preference should remove this.',
        kind: 'event_reminder',
        userId: faMember.id,
        locale: 'fa',
        dedupeKey: reminderKey,
        status: 'PENDING',
      },
      {
        to: faMember.email,
        subject: 'Queued lifecycle notice',
        text: 'Turning reminders off must not remove a cancellation.',
        kind: 'event_updated',
        userId: faMember.id,
        locale: 'fa',
        dedupeKey: lifecycleKey,
        status: 'PENDING',
      },
    ],
  });
  const remindersOff = await call(`/email/preferences?token=${encodeURIComponent(faPrefsToken)}`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: { emailNotifications: true, eventReminders: false },
  });
  assert.equal(remindersOff.status, 200, remindersOff.body);
  assert.equal(
    await prisma.emailOutbox.findUnique({ where: { dedupeKey: reminderKey } }),
    null,
    'turning reminders off left a queued reminder'
  );
  assert.ok(
    await prisma.emailOutbox.findUnique({ where: { dedupeKey: lifecycleKey } }),
    'turning reminders off deleted a queued lifecycle notice'
  );
  const allOff = await call(`/email/preferences?token=${encodeURIComponent(faPrefsToken)}`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: { emailNotifications: false, eventReminders: false },
  });
  assert.equal(allOff.status, 200, allOff.body);
  assert.equal(
    await prisma.emailOutbox.findUnique({ where: { dedupeKey: lifecycleKey } }),
    null,
    'turning notifications off left a queued lifecycle notice'
  );
  const restored = await call(`/email/preferences?token=${encodeURIComponent(faPrefsToken)}`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: { emailNotifications: true, eventReminders: true },
  });
  assert.equal(restored.status, 200);
  check('preference saves clear only the kind that turned off; an unchanged save keeps queued mail');

  // ---------------------------------------------------- complaint rate + metrics
  const complaintEmail = `complaint.${RUN_ID}@example.test`;
  const complaintBody = (eventIdValue?: string) => ({
    type: 'complaint',
    email: complaintEmail,
    reason: 'marked as spam',
    ...(eventIdValue ? { eventId: eventIdValue } : {}),
  });
  const firstEventId = `${RUN_ID}-complaint-1`;
  const complaintEvent = await call('/webhooks/email', {
    method: 'POST',
    headers: { 'x-webhook-secret': WEBHOOK_SECRET },
    body: complaintBody(firstEventId),
  });
  assert.equal(complaintEvent.status, 200, complaintEvent.body);
  const suppressed = await prisma.emailSuppression.findUnique({ where: { email: complaintEmail } });
  assert.equal(suppressed?.type, 'complaint', 'the complaint was stored as a bounce');
  const complaintRetry = await call('/webhooks/email', {
    method: 'POST',
    headers: { 'x-webhook-secret': WEBHOOK_SECRET },
    body: complaintBody(firstEventId),
  });
  assert.equal(complaintRetry.status, 200);
  assert.equal(
    await prisma.emailComplaint.count({ where: { email: complaintEmail } }),
    1,
    'a provider retry of the same complaint event was counted twice'
  );
  const secondComplaint = await call('/webhooks/email', {
    method: 'POST',
    headers: { 'x-webhook-secret': WEBHOOK_SECRET },
    body: complaintBody(`${RUN_ID}-complaint-2`),
  });
  assert.equal(secondComplaint.status, 200);
  assert.equal(
    await prisma.emailComplaint.count({ where: { email: complaintEmail } }),
    2,
    'a second complaint from the same address did not count'
  );
  assert.equal(
    await prisma.emailSuppression.count({ where: { email: complaintEmail } }),
    1,
    'a repeated complaint created a second suppression row'
  );

  // The runbook recommends Resend first, and Resend spells the event
  // `email.complained`. That payload used to be acknowledged and dropped.
  const resendEmail = `resend.complaint.${RUN_ID}@example.test`;
  const resendEvent = await call('/webhooks/email', {
    method: 'POST',
    headers: { 'x-webhook-secret': WEBHOOK_SECRET },
    body: {
      type: 'email.complained',
      data: { email_id: `resend-${RUN_ID}`, to: [resendEmail] },
    },
  });
  assert.equal(resendEvent.status, 200, resendEvent.body);
  const resendSuppression = await prisma.emailSuppression.findUnique({
    where: { email: resendEmail },
  });
  assert.equal(resendSuppression?.type, 'complaint', 'a Resend email.complained payload was ignored');
  assert.equal(
    await prisma.emailComplaint.count({ where: { email: resendEmail } }),
    1,
    'a Resend complaint did not reach the event log'
  );
  const bounceEmail = `resend.bounce.${RUN_ID}@example.test`;
  const resendBounce = await call('/webhooks/email', {
    method: 'POST',
    headers: { 'x-webhook-secret': WEBHOOK_SECRET },
    body: {
      type: 'email.bounced',
      data: { email_id: `resend-b-${RUN_ID}`, to: [bounceEmail] },
    },
  });
  assert.equal(resendBounce.status, 200);
  const bounceRow = await prisma.emailSuppression.findUnique({ where: { email: bounceEmail } });
  assert.equal(bounceRow?.type, 'bounce', 'a Resend email.bounced payload was misclassified');
  assert.equal(
    await prisma.emailBounce.count({ where: { email: bounceEmail } }),
    1,
    'a Resend bounce did not reach the event log'
  );

  const bounceRetry = await call('/webhooks/email', {
    method: 'POST',
    headers: { 'x-webhook-secret': WEBHOOK_SECRET },
    body: {
      type: 'email.bounced',
      data: { email_id: `resend-b-${RUN_ID}`, to: [bounceEmail] },
    },
  });
  assert.equal(bounceRetry.status, 200);
  assert.equal(
    await prisma.emailBounce.count({ where: { email: bounceEmail } }),
    1,
    'a provider retry of the same bounce event was counted twice'
  );
  const secondBounce = await call('/webhooks/email', {
    method: 'POST',
    headers: { 'x-webhook-secret': WEBHOOK_SECRET },
    body: {
      type: 'bounce',
      email: bounceEmail,
      reason: 'mailbox full',
      eventId: `${RUN_ID}-bounce-2`,
    },
  });
  assert.equal(secondBounce.status, 200);
  assert.equal(
    await prisma.emailBounce.count({ where: { email: bounceEmail } }),
    2,
    'a second bounce from the same address did not count'
  );
  assert.equal(
    await prisma.emailSuppression.count({ where: { email: bounceEmail } }),
    1,
    'a repeated bounce created a second suppression row'
  );

  const metricsResponse = await fetch(`${ORIGIN}/api/metrics`, {
    headers: { authorization: `Bearer ${METRICS_TOKEN}`, accept: 'text/plain' },
  });
  assert.equal(metricsResponse.status, 200, `metrics -> ${metricsResponse.status}`);
  const metricsBody = await metricsResponse.text();
  const complaints24h = metricNumber(metricsBody, 'tillsamanas_email_complaints_24h');
  const sent24h = metricNumber(metricsBody, 'tillsamanas_email_sent_24h');
  const complaintRate24h = metricNumber(metricsBody, 'tillsamanas_email_complaint_rate');
  const bounces24h = metricNumber(metricsBody, 'tillsamanas_email_bounces_24h');
  const bounceRate24h = metricNumber(metricsBody, 'tillsamanas_email_bounce_rate');
  const canaryAge = metricNumber(metricsBody, 'tillsamanas_email_canary_age_seconds');
  assert.ok(complaints24h >= 3, 'repeat and Resend complaints did not reach the 24h metric');
  assert.ok(sent24h >= 6, 'the 24h sent metric did not include this run');
  assert.ok(complaintRate24h >= 0, 'the complaint-rate metric is missing');
  assert.ok(
    Math.abs(complaintRate24h - complaints24h / sent24h) < 1e-9,
    'the complaint metric rate does not match complaints/sent'
  );
  assert.ok(bounces24h >= 2, 'bounce events did not reach the 24h metric');
  assert.ok(Number.isFinite(bounceRate24h) && bounceRate24h >= 0, 'the bounce-rate metric is missing');
  assert.ok(
    Math.abs(bounceRate24h - bounces24h / sent24h) < 1e-9,
    'the bounce metric rate does not match bounces/sent'
  );
  assert.ok(canaryAge >= 0, 'the SENT canary age is not exposed');
  check('complaints and bounces count as events (retries deduped), keep one suppression row, and expose real rates');

  assert.equal(complaintRate(0, 0), 0);
  assert.equal(complaintRateBreached(COMPLAINT_MIN_VOLUME - 1, 1), false, 'a rate fired below the volume floor');
  assert.equal(complaintRateBreached(COMPLAINT_MIN_VOLUME, 0), false, 'a zero-complaint window alerted');
  assert.equal(complaintRateBreached(10_000, 5), false, '0.05% alerted at a 0.1% threshold');
  assert.equal(complaintRateBreached(10_000, 10), true, '0.1% did not alert');

  const minute = 60 * 1000;
  const now = 1_800_000_000_000;
  const alertInput = { sent: 1_000, complaints: 2, lastAlertedCount: 0, lastAlertAt: 0, now };
  assert.equal(shouldAlertComplaintRate(alertInput), true, 'the first breach did not alert');
  assert.equal(
    shouldAlertComplaintRate({ ...alertInput, lastAlertedCount: 2, lastAlertAt: now, now: now + minute }),
    false,
    'a flat count re-alerted'
  );
  assert.equal(
    shouldAlertComplaintRate({
      ...alertInput,
      complaints: 3,
      lastAlertedCount: 2,
      lastAlertAt: now,
      now: now + 60 * minute,
    }),
    false,
    'a rising count re-alerted inside the 6h interval'
  );
  assert.equal(
    shouldAlertComplaintRate({
      ...alertInput,
      complaints: 3,
      lastAlertedCount: 2,
      lastAlertAt: now,
      now: now + COMPLAINT_REALERT_MS,
    }),
    true,
    'a continuing breach never alerted again after the interval'
  );
  // The event log is not an archive: the rate only reads 24h, so a month-old
  // complaint must be pruned while a fresh one stays.
  const pruneEmail = `prune.${RUN_ID}@example.test`;
  await prisma.emailComplaint.create({
    data: {
      email: pruneEmail,
      reason: 'old',
      createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
    },
  });
  await prisma.emailComplaint.create({ data: { email: pruneEmail, reason: 'fresh' } });
  const pruned = await pruneOldComplaints(Date.now(), true);
  assert.ok(pruned >= 1, 'the retention prune removed nothing');
  assert.equal(
    await prisma.emailComplaint.count({ where: { email: pruneEmail } }),
    1,
    'the retention prune removed a complaint inside the window'
  );
  check('the complaint-rate threshold is volume-aware, edge-triggered with a 6h re-alert, and pruned at 30 days');

  // ------------------------------------------------------ bounce rate + prune
  assert.equal(bounceRate(0, 0), 0);
  assert.equal(
    bounceRateBreached(BOUNCE_MIN_VOLUME - 1, 1),
    false,
    'the bounce rate fired below the volume floor'
  );
  assert.equal(bounceRateBreached(BOUNCE_MIN_VOLUME, 0), false, 'a zero-bounce window alerted');
  assert.equal(bounceRateBreached(10_000, 150), false, '1.5% bounces alerted at a 2% threshold');
  assert.equal(bounceRateBreached(10_000, 200), true, '2% bounces did not alert');

  const bounceAlertInput = {
    sent: 1_000,
    bounces: 25,
    lastAlertedCount: 0,
    lastAlertAt: 0,
    now,
  };
  assert.equal(shouldAlertBounceRate(bounceAlertInput), true, 'the first bounce breach did not alert');
  assert.equal(
    shouldAlertBounceRate({
      ...bounceAlertInput,
      lastAlertedCount: 25,
      lastAlertAt: now,
      now: now + minute,
    }),
    false,
    'a flat bounce count re-alerted'
  );
  assert.equal(
    shouldAlertBounceRate({
      ...bounceAlertInput,
      bounces: 26,
      lastAlertedCount: 25,
      lastAlertAt: now,
      now: now + 60 * minute,
    }),
    false,
    'a rising bounce count re-alerted inside the 6h interval'
  );
  assert.equal(
    shouldAlertBounceRate({
      ...bounceAlertInput,
      bounces: 26,
      lastAlertedCount: 25,
      lastAlertAt: now,
      now: now + BOUNCE_REALERT_MS,
    }),
    true,
    'a continuing bounce breach never alerted again after the interval'
  );

  const pruneBounceEmail = `prune.bounce.${RUN_ID}@example.test`;
  await prisma.emailBounce.create({
    data: {
      email: pruneBounceEmail,
      reason: 'old',
      createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
    },
  });
  await prisma.emailBounce.create({ data: { email: pruneBounceEmail, reason: 'fresh' } });
  const prunedBounces = await pruneOldBounces(Date.now(), true);
  assert.ok(prunedBounces >= 1, 'the bounce retention prune removed nothing');
  assert.equal(
    await prisma.emailBounce.count({ where: { email: pruneBounceEmail } }),
    1,
    'the bounce prune removed an event inside the window'
  );
  check('the bounce-rate threshold is volume-aware, edge-triggered and pruned at 30 days');

  // --------------------------------------- real provider failure -> FAILED alert
  const previous = {
    transport: config.mail.transport,
    apiUrl: config.mail.apiUrl,
    apiKey: config.mail.apiKey,
    provider: config.mail.provider,
    webhook: config.opsAlertWebhookUrl,
  };
  const sink = await startAlertSink();
  let failingKey = '';
  try {
    const failingEmail = `outbox-failure.${RUN_ID}@example.test`;
    failingKey = `outbox-failure:${RUN_ID}`;
    OUTBOX_KEYS.push(failingKey);
    const row = await prisma.emailOutbox.create({
      data: {
        to: failingEmail,
        subject: 'Provider outage fixture',
        text: 'This row must exhaust its retry budget.',
        kind: 'event_reminder',
        dedupeKey: failingKey,
        status: 'PENDING',
      },
      select: { id: true },
    });

    // The real HTTP transport against a closed loopback port. No mock: the
    // worker performs the same fetch + retry + FAILED + alert path it uses in
    // production when a provider is down or the key is wrong.
    config.mail.transport = 'http';
    config.mail.provider = 'generic';
    config.mail.apiUrl = 'http://127.0.0.1:1/never-listens';
    config.mail.apiKey = 'unused';
    config.opsAlertWebhookUrl = sink.url;

    let status = 'PENDING';
    for (let attempt = 0; attempt < 8 && status !== 'FAILED'; attempt += 1) {
      await prisma.emailOutbox.updateMany({
        where: { id: row.id, status: 'PENDING' },
        data: { nextAttemptAt: new Date(Date.now() - 1_000) },
      });
      await processEmailOutbox(50);
      const current = await prisma.emailOutbox.findUnique({
        where: { id: row.id },
        select: { status: true, attempts: true, lastError: true },
      });
      status = current?.status ?? 'MISSING';
      if (status === 'FAILED') {
        assert.equal(current?.attempts, 5, 'FAILED was reached before the retry budget');
        assert.match(String(current?.lastError), /Mail provider|fetch|connect|ECONN/i);
      }
    }
    assert.equal(status, 'FAILED', 'the outbox never gave up on a dead provider');
    const deadline = Date.now() + 3_000;
    while (sink.alerts.length === 0 && Date.now() < deadline) await sleep(25);
    assert.ok(sink.alerts.length > 0, 'no ops alert was posted for the FAILED row');
    assert.match(sink.alerts[0].subject, /Email outbox permanently failed \(event_reminder\)/);
    assert.match(sink.alerts[0].text, /failed after 5 attempts/);
    check('a genuinely failing provider call retries, reaches FAILED after 5 attempts and alerts ops');
  } finally {
    config.mail.transport = previous.transport;
    config.mail.provider = previous.provider;
    config.mail.apiUrl = previous.apiUrl;
    config.mail.apiKey = previous.apiKey;
    config.opsAlertWebhookUrl = previous.webhook;
    await sink.close();
  }

  console.log(`\n✔ ${checks.length} email launch-gate checks passed\n`);
}

async function cleanup(): Promise<void> {
  if (OUTBOX_KEYS.length > 0) {
    await prisma.emailOutbox.deleteMany({ where: { dedupeKey: { in: OUTBOX_KEYS } } });
  }
  if (USER_IDS.length > 0) {
    await prisma.emailOutbox.deleteMany({ where: { userId: { in: USER_IDS } } });
  }
  await prisma.emailComplaint.deleteMany({ where: { email: { endsWith: '@example.test' } } });
  await prisma.emailBounce.deleteMany({ where: { email: { endsWith: '@example.test' } } });
  await prisma.emailSuppression.deleteMany({ where: { email: { endsWith: '@example.test' } } });
  await prisma.notification.deleteMany({
    where: { user: { email: { endsWith: '@example.test' } } },
  });
  await prisma.invite.deleteMany({
    where: { OR: [{ senderId: { in: USER_IDS } }, { recipientId: { in: USER_IDS } }] },
  });
  if (USER_IDS.length > 0) {
    const removed = await deleteTestUsers(prisma, USER_IDS);
    if (removed > 0) console.log(`  Removed ${removed} fixture accounts.`);
  }
}

main()
  .then(cleanup)
  .catch(async (err) => {
    console.error(err);
    await cleanup().catch(() => undefined);
    process.exit(1);
  });
