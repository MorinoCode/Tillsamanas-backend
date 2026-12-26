/**
 * Phase 6 observability acceptance suite.
 *
 *   cd backend && npm run test:metrics
 *
 * The wrapper starts a disposable PostgreSQL, applies every migration and then
 * runs this file. It proves, against the real Express app rather than mocks:
 *  - `x-request-id` is validated at both length boundaries, echoed, and a bad id
 *    is replaced with a v4 UUID; the log line carries method/route/status/ms/id
 *    and never the query string;
 *  - `/api/metrics` stays hidden without the bearer token;
 *  - the latency histogram has the documented buckets, cumulative counts,
 *    `+Inf`, `_sum` and `_count`, and labels collapse dynamic URLs to the
 *    templated route (`unmatched` for 404s);
 *  - bucket boundaries are inclusive (`0.05` lands in `le="0.05"`, `10.001`
 *    only in `+Inf`) and quantiles/deltas are correct;
 *  - the 5xx rate and p95 alert policies enforce minimum volume and cooldown;
 *  - Sentry keeps `request_id` on the event while request payloads are scrubbed;
 *  - with the database container killed: `/api/metrics` still answers 200 with
 *    `tillsamanas_db_up 0`, omits DB-derived gauges, keeps counting requests,
 *    and `/api/ready` turns 503 (proof the database really is gone).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import type { Request } from 'express';
import { createApp } from '../../src/app';
import { prisma } from '../../src/db/prisma';
import {
  HISTOGRAM_BUCKETS,
  histogramDelta,
  histogramQuantile,
  httpHistogram,
  recordHttpDuration,
  type HistogramTotals
} from '../../src/middlewares/metrics';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { errorHandler } from '../../src/middlewares/error';
import { httpError } from '../../src/utils/httpError';
import {
  ALERT_COOLDOWN_MS,
  planAlerts,
  shouldAlertLatency,
  shouldAlertServerErrorRate
} from '../../src/services/httpAlertPolicy';
import { scrubSentryEvent, sentryRequestTags } from '../../src/services/errorTracking';

const TOKEN = process.env.METRICS_TOKEN || '';
const CONTAINER = process.env.METRICS_TEST_CONTAINER || '';
const DB_PREFIX = 'tillsamanas_metrics';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const METRIC = 'tillsamanas_http_request_duration_seconds';

let checks = 0;

function check(condition: unknown, message: string): void {
  assert.ok(condition, message);
  checks += 1;
  console.log(`PASS ${checks}: ${message}`);
}

function equal<T>(actual: T, expected: T, message: string): void {
  assert.deepStrictEqual(actual, expected, message);
  checks += 1;
  console.log(`PASS ${checks}: ${message}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type HttpResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
};

let server: http.Server | undefined;
let port = 0;

function request(
  path: string,
  headers: Record<string, string> = {},
  timeoutMs = 10_000,
  method = 'GET',
  body?: string
): Promise<HttpResponse> {
  const payload = body === undefined ? undefined : Buffer.from(body);
  const requestHeaders = payload
    ? {
        ...headers,
        'content-type': 'application/json',
        'content-length': String(payload.length)
      }
    : headers;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: requestHeaders,
        agent: false
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body
          })
        );
      }
    );
    req.setTimeout(timeoutMs, () =>
      req.destroy(new Error(`timeout after ${timeoutMs}ms: ${path}`))
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function metricValue(body: string, name: string, labelFragment = ''): number | null {
  for (const line of body.split('\n')) {
    if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
    if (labelFragment && !line.includes(labelFragment)) continue;
    const value = Number(line.slice(line.lastIndexOf(' ') + 1));
    if (Number.isFinite(value)) return value;
  }
  return null;
}

async function scrape(): Promise<HttpResponse> {
  return request('/api/metrics', { authorization: `Bearer ${TOKEN}` });
}

async function main(): Promise<void> {
  assert.ok(TOKEN, 'METRICS_TOKEN must be set by the wrapper');
  assert.ok(CONTAINER, 'METRICS_TEST_CONTAINER must be set by the wrapper');
  assert.ok(
    (process.env.DATABASE_URL || '').includes(DB_PREFIX),
    `refusing to run against a database that is not ${DB_PREFIX}*`
  );

  const instance = http.createServer(createApp());
  server = instance;
  await new Promise<void>((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', () => resolve());
  });
  port = (instance.address() as AddressInfo).port;
  console.log(`[metrics] app listening on 127.0.0.1:${port}`);

  // --- correlation -------------------------------------------------------
  const validId = 'req-abc.123_XYZ';
  const health = await request('/api/health', { 'x-request-id': validId });
  equal(health.status, 200, 'health answers 200');
  equal(health.headers['x-request-id'], validId, 'a valid x-request-id is echoed unchanged');

  const shortest = 'a'.repeat(8);
  equal(
    (await request('/api/health', { 'x-request-id': shortest })).headers['x-request-id'],
    shortest,
    'the minimum length (8) is accepted'
  );
  const longest = 'b'.repeat(64);
  equal(
    (await request('/api/health', { 'x-request-id': longest })).headers['x-request-id'],
    longest,
    'the maximum length (64) is accepted'
  );

  // A literal newline cannot be sent as a header by a conforming client (Node
  // rejects it before the socket), so whitespace is covered with a space.
  for (const bad of ['a'.repeat(7), 'bad id!!', 'a'.repeat(65), 'abcd/efgh', 'line break']) {
    const response = await request('/api/health', { 'x-request-id': bad });
    const echoed = String(response.headers['x-request-id'] || '');
    check(UUID_V4.test(echoed), `an invalid id (${JSON.stringify(bad)}) is replaced with a UUID v4`);
    check(echoed !== bad, `the invalid id (${JSON.stringify(bad)}) is not echoed`);
  }

  const noId = await request('/api/health');
  check(
    UUID_V4.test(String(noId.headers['x-request-id'] || '')),
    'a request without x-request-id receives a generated id'
  );
  equal(noId.status, 200, 'correlation does not change the response status');

  const cors = await request('/api/health', { origin: 'http://localhost:3344' });
  const exposed = String(cors.headers['access-control-expose-headers'] || '').toLowerCase();
  check(
    exposed.includes('x-request-id'),
    'CORS exposes x-request-id so the browser can read it'
  );
  check(
    exposed.includes('content-disposition'),
    'CORS exposes content-disposition so data exports and event calendars keep their filenames'
  );

  // The log line is the operator's half of the correlation contract. Capture
  // only console.log so unrelated warnings cannot satisfy the assertions.
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map((value) => String(value)).join(' '));
    originalLog(...args);
  };
  try {
    await request(`/api/health?token=SHOULD_NOT_BE_LOGGED&request_id=${validId}`, {
      'x-request-id': validId
    });
  } finally {
    console.log = originalLog;
  }
  const line = logs.find((entry) => entry.includes(`request_id=${validId}`));
  check(Boolean(line), 'the end-of-request log line carries the correlation id');
  if (line) {
    check(line.includes('method=GET'), 'the log line carries the method');
    check(line.includes('route=/api/health'), 'the log line carries the templated route');
    check(line.includes('status=200'), 'the log line carries the status');
    check(/duration_ms=\d+(\.\d+)?/.test(line), 'the log line carries a duration in ms');
    check(!line.includes('SHOULD_NOT_BE_LOGGED'), 'the log line never includes the query string');
  }

  // A 4xx handled by our middleware must not put a signed query token in the
  // log. Zod validation answers directly and logs nothing, so exercise the
  // non-Zod 4xx branch with a mounted route whose baseUrl has already unwound.
  const warnings: string[] = [];
  const originalWarn = console.warn;
  let renderedStatus = 0;
  try {
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((value) => String(value)).join(' '));
    };
    const resetReq = {
      method: 'GET',
      originalUrl: '/api/v1/auth/reset-password?token=SHOULD_NOT_BE_LOGGED',
      path: '/api/v1/auth/reset-password',
      baseUrl: '',
      route: { path: '/reset-password' }
    } as unknown as ExpressRequest;
    const resetRes = {
      status(code: number) {
        renderedStatus = code;
        return this;
      },
      json() {
        return this;
      }
    } as unknown as ExpressResponse;
    errorHandler(
      httpError(400, 'This reset link is invalid or has expired.'),
      resetReq,
      resetRes,
      () => {}
    );
  } finally {
    console.warn = originalWarn;
  }
  const warnLine = warnings.find((entry) => entry.includes('HTTP 400'));
  check(Boolean(warnLine), 'the 4xx is logged');
  check(
    Boolean(warnLine?.includes('route=/api/v1/auth/reset-password')),
    'the 4xx log rebuilds the full mounted route without a baseUrl'
  );
  check(
    Boolean(warnLine && !warnLine.includes('SHOULD_NOT_BE_LOGGED') && !warnLine.includes('?')),
    'the 4xx log never includes the query string or token'
  );
  equal(renderedStatus, 400, 'the error middleware still renders the 400');

  // --- metrics exposure --------------------------------------------------
  const anonymous = await request('/api/metrics');
  equal(anonymous.status, 404, 'metrics without a token is hidden as 404');
  equal(
    'success' in (JSON.parse(anonymous.body) as Record<string, unknown>),
    true,
    'the hidden endpoint returns the generic not-found DTO'
  );
  const wrongToken = await request('/api/metrics', { authorization: 'Bearer wrong-token' });
  equal(wrongToken.status, 404, 'metrics with a wrong token is hidden as 404');

  // A dynamic URL must collapse into one templated series, not one per id.
  await request('/api/v1/events/00000000-0000-0000-0000-000000000000');
  await request('/definitely-not-a-route');

  const good = await scrape();
  equal(good.status, 200, 'metrics with the bearer token answers 200');
  check(
    String(good.headers['content-type'] || '').startsWith('text/plain'),
    'metrics is served as Prometheus text'
  );
  equal(metricValue(good.body, 'tillsamanas_db_up'), 1, 'db_up is 1 while PostgreSQL is running');
  equal(metricValue(good.body, 'tillsamanas_http_5xx_total'), 0, 'no 5xx has been counted before the outage');
  equal(metricValue(good.body, 'tillsamanas_reports_pending'), 0, 'DB-derived gauges are present while the database is up');
  check(
    good.body.includes('# TYPE tillsamanas_http_request_duration_seconds histogram'),
    'the histogram TYPE line is present'
  );
  for (const bucket of HISTOGRAM_BUCKETS) {
    check(
      good.body.includes(`${METRIC}_bucket{method="GET",route="/api/health",le="${bucket}"}`),
      `the /api/health series exports le="${bucket}"`
    );
  }
  check(
    good.body.includes(`${METRIC}_bucket{method="GET",route="/api/health",le="+Inf"}`),
    'the /api/health series exports the +Inf bucket'
  );
  check(
    (metricValue(good.body, `${METRIC}_sum`, 'route="/api/health"') ?? 0) > 0,
    'the /api/health series has a positive duration sum'
  );
  check(
    (metricValue(good.body, `${METRIC}_count`, 'route="/api/health"') ?? 0) >= 4,
    'the /api/health series counts every observed request'
  );
  check(
    good.body.includes('route="/api/v1/events/:id"'),
    'a dynamic event URL is labelled with the templated route'
  );
  check(
    good.body.includes('route="unmatched"'),
    'an unmatched URL is labelled unmatched, not by raw path'
  );
  check(
    !good.body.includes('00000000-0000-0000-0000-000000000000'),
    'no raw URL id leaks into the metrics labels'
  );

  // --- auth metrics and log redaction -----------------------------------
  const auth401Before = metricValue(good.body, 'tillsamanas_auth_401_total') ?? 0;
  const refreshRejectedBefore =
    metricValue(good.body, 'tillsamanas_auth_refresh_total', 'outcome="rejected"') ?? 0;
  const sentinel = `sentinel-refresh-${'x'.repeat(48)}`;
  const authLogs: string[] = [];
  const authOriginalLog = console.log;
  const authOriginalWarn = console.warn;
  const authOriginalError = console.error;
  const capture = (...args: unknown[]) => {
    authLogs.push(args.map((value) => String(value)).join(' '));
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  let rejectedRefresh: HttpResponse;
  try {
    rejectedRefresh = await request(
      '/api/v1/auth/refresh',
      {},
      10_000,
      'POST',
      JSON.stringify({ refreshToken: sentinel })
    );
  } finally {
    console.log = authOriginalLog;
    console.warn = authOriginalWarn;
    console.error = authOriginalError;
  }
  equal(rejectedRefresh.status, 401, 'an unknown refresh token is rejected');
  check(
    !rejectedRefresh.body.includes(sentinel),
    'the refresh rejection body never echoes the token'
  );
  check(
    !authLogs.some((line) => line.includes(sentinel)),
    'the auth request log never contains the refresh token'
  );
  const afterAuth = await scrape();
  equal(
    metricValue(afterAuth.body, 'tillsamanas_auth_401_total'),
    auth401Before + 1,
    'the 401 counter increments once for the rejected refresh'
  );
  equal(
    metricValue(afterAuth.body, 'tillsamanas_auth_refresh_total', 'outcome="rejected"'),
    refreshRejectedBefore + 1,
    'the refresh counter records the rejection without a user label'
  );
  check(
    !afterAuth.body.includes(sentinel),
    'the metrics text never contains the refresh token'
  );

  // --- histogram math ----------------------------------------------------
  const unit = '/__metrics_test/buckets';
  recordHttpDuration('GET', unit, 0.03);
  recordHttpDuration('GET', unit, 0.05);
  recordHttpDuration('GET', unit, 9.99);
  recordHttpDuration('GET', unit, 10.01);
  const series = httpHistogram().find((entry) => entry.route === unit);
  assert.ok(series, 'the unit series was recorded');
  equal(series.buckets, [2, 2, 2, 2, 2, 2, 2, 3], 'bucket counts are cumulative and boundaries are inclusive');
  equal(series.count, 4, 'every observation is counted');
  check(Math.abs(series.sum - 20.08) < 1e-9, 'the sum accumulates seconds');
  equal(histogramQuantile(series, 0.95), Number.POSITIVE_INFINITY, 'a p95 in the +Inf bucket reports Infinity');

  const synthetic: HistogramTotals = {
    buckets: [0, 0, 90, 95, 100, 100, 100, 100],
    sum: 5,
    count: 100
  };
  equal(histogramQuantile(synthetic, 0.95), 0.5, 'p95 picks the bucket containing rank 95');
  equal(histogramQuantile(synthetic, 0.5), 0.25, 'p50 picks the bucket containing rank 50');
  equal(histogramQuantile({ buckets: HISTOGRAM_BUCKETS.map(() => 0), sum: 0, count: 0 }, 0.95), null, 'no observations means no quantile');

  const delta = histogramDelta(
    { buckets: [1, 1, 1, 1, 1, 1, 1, 1], sum: 0.1, count: 1 },
    { buckets: [3, 3, 3, 3, 3, 3, 3, 3], sum: 0.3, count: 3 }
  );
  equal(delta.buckets, [2, 2, 2, 2, 2, 2, 2, 2], 'histogram deltas carry the interval bucket counts');
  equal(delta.count, 2, 'histogram deltas carry the interval count');
  check(Math.abs(delta.sum - 0.2) < 1e-9, 'histogram deltas carry the interval sum');

  // --- alert policy ------------------------------------------------------
  const now = 1_000_000;
  check(
    shouldAlertServerErrorRate({ requests: 100, errors: 5, lastAlertAt: 0, now }),
    'a 5% 5xx rate over enough volume alerts'
  );
  check(
    !shouldAlertServerErrorRate({ requests: 100, errors: 4, lastAlertAt: 0, now }),
    'a 4% 5xx rate stays below the threshold'
  );
  check(
    !shouldAlertServerErrorRate({ requests: 10, errors: 1, lastAlertAt: 0, now }),
    'one error in ten requests is below the minimum volume and does not alert'
  );
  check(
    shouldAlertServerErrorRate({ requests: 10, errors: 10, lastAlertAt: 0, now }),
    'an absolute 5xx burst alerts even below the minimum volume'
  );
  check(
    !shouldAlertServerErrorRate({ requests: 100, errors: 5, lastAlertAt: now - 60_000, now }),
    'a 5xx alert respects the cooldown'
  );
  check(
    shouldAlertServerErrorRate({ requests: 100, errors: 5, lastAlertAt: now - ALERT_COOLDOWN_MS, now }),
    'a 5xx alert fires again after the cooldown'
  );
  check(
    shouldAlertLatency({ requests: 100, p95Seconds: 2.5, lastAlertAt: 0, now }),
    'a p95 above the 2s budget alerts'
  );
  check(
    !shouldAlertLatency({ requests: 100, p95Seconds: 1.99, lastAlertAt: 0, now }),
    'a p95 below the budget does not alert'
  );
  check(
    !shouldAlertLatency({ requests: 10, p95Seconds: 9, lastAlertAt: 0, now }),
    'p95 is not judged below the minimum volume'
  );
  check(
    !shouldAlertLatency({ requests: 100, p95Seconds: 9, lastAlertAt: now - 1, now }),
    'a latency alert respects the cooldown'
  );
  check(
    !shouldAlertLatency({ requests: 100, p95Seconds: null, lastAlertAt: 0, now }),
    'no latency observations means no alert'
  );
  equal(
    planAlerts({ apiIssues: 1, safetyIssues: 1, lastApiAlertAt: 0, lastSafetyAlertAt: 0, now }),
    { api: true, safety: true },
    'both alert categories can fire in the same tick'
  );
  equal(
    planAlerts({
      apiIssues: 1,
      safetyIssues: 1,
      lastApiAlertAt: now - ALERT_COOLDOWN_MS,
      lastSafetyAlertAt: now,
      now
    }),
    { api: true, safety: false },
    'an active safety cooldown does not suppress the API page'
  );
  equal(
    planAlerts({
      apiIssues: 1,
      safetyIssues: 1,
      lastApiAlertAt: now,
      lastSafetyAlertAt: now - ALERT_COOLDOWN_MS,
      now
    }),
    { api: false, safety: true },
    'an active API cooldown does not suppress the safety page'
  );
  equal(
    planAlerts({ apiIssues: 0, safetyIssues: 1, lastApiAlertAt: 0, lastSafetyAlertAt: 0, now }),
    { api: false, safety: true },
    'no API issues means no API page even when the safety page fires'
  );

  // --- Sentry correlation and scrubbing ----------------------------------
  const fakeReq = {
    method: 'POST',
    baseUrl: '/api/v1/events',
    route: { path: '/:id' },
    requestId: validId,
    path: '/api/v1/events/00000000-0000-0000-0000-000000000000'
  } as unknown as Request;
  equal(
    sentryRequestTags(fakeReq, 503),
    {
      'http.method': 'POST',
      'http.route': '/api/v1/events/:id',
      'http.status_code': '503',
      request_id: validId
    },
    'Sentry tags carry the request id, the templated route and the real status'
  );
  const scrubbed = scrubSentryEvent({
    tags: sentryRequestTags(fakeReq),
    request: {
      data: { password: 'secret' },
      cookies: 'session=secret',
      headers: { authorization: 'Bearer secret' },
      url: 'https://tillsamanas.se/reset?token=secret'
    }
  } as never);
  equal(scrubbed.tags?.request_id, validId, 'scrubbing keeps the correlation tag');
  equal(scrubbed.request?.data, undefined, 'scrubbing drops the request body');
  equal(scrubbed.request?.cookies, undefined, 'scrubbing drops cookies');
  equal(scrubbed.request?.headers, undefined, 'scrubbing drops headers');
  equal(scrubbed.request?.url, 'https://tillsamanas.se/reset', 'scrubbing drops the query string');

  // --- a hung database must not hang the scrape -------------------------
  console.log('[metrics] pausing the disposable database container');
  execFileSync('docker', ['pause', CONTAINER], { stdio: 'pipe' });
  const pauseStarted = Date.now();
  const paused = await scrape();
  const pauseElapsed = Date.now() - pauseStarted;
  check(paused.status === 200, 'a hung database still answers /api/metrics with 200');
  check(/tillsamanas_db_up 0\b/.test(paused.body), 'a hung database reports db_up 0');
  check(
    pauseElapsed < 5_000,
    `the scrape is bounded by the probe deadline (${pauseElapsed}ms, not a hung socket)`
  );
  execFileSync('docker', ['unpause', CONTAINER], { stdio: 'pipe' });
  let recovered = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const response = await scrape();
    if (/tillsamanas_db_up 1\b/.test(response.body)) {
      recovered = true;
      break;
    }
    await sleep(250);
  }
  check(recovered, 'the database probe recovers after the pause is lifted');

  // --- database down: metrics must stay up ------------------------------
  const before = await scrape();
  const requestsBefore = metricValue(before.body, 'tillsamanas_http_requests_total') ?? 0;
  const healthCountBefore =
    metricValue(before.body, `${METRIC}_count`, 'route="/api/health"') ?? 0;

  console.log('[metrics] killing the disposable database container');
  execFileSync('docker', ['kill', CONTAINER], { stdio: 'pipe' });

  let downBody = '';
  let down = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const response = await scrape();
    if (response.status === 200 && /tillsamanas_db_up 0\b/.test(response.body)) {
      down = true;
      downBody = response.body;
      break;
    }
    await sleep(250);
  }
  check(down, 'after the database dies, /api/metrics still answers 200 with db_up 0');
  check(
    !downBody.includes('tillsamanas_reports_pending'),
    'DB-derived gauges are omitted while the database is down'
  );
  check(
    downBody.includes(`${METRIC}_bucket{method="GET",route="/api/metrics",le="+Inf"}`),
    'the histogram is still exported while the database is down'
  );
  check(
    downBody.includes('tillsamanas_http_requests_total'),
    'the request counter is still exported while the database is down'
  );

  // A real 5xx must increment the counter the policy reads. The events
  // controller deliberately propagates its database error to the handler.
  const failureId = 'db-down-5xx-test';
  const originalError = console.error;
  console.error = () => undefined;
  let failed: HttpResponse;
  try {
    failed = await request('/api/v1/events/00000000-0000-0000-0000-000000000000', {
      'x-request-id': failureId
    }, 15_000);
  } finally {
    console.error = originalError;
  }
  equal(failed.status, 500, 'a database failure on a real route becomes HTTP 500');
  equal(failed.headers['x-request-id'], failureId, 'the 500 response still carries the correlation id');
  check(
    !/prisma|P1001|ECONNREFUSED/i.test(failed.body),
    'the 500 body does not leak the internal driver error'
  );
  const afterFailure = await scrape();
  check(
    (metricValue(afterFailure.body, 'tillsamanas_http_5xx_total') ?? 0) >= 1,
    'the 5xx counter counts the real failure'
  );
  check(
    afterFailure.body.includes('route="/api/v1/events/:id"'),
    'the failed dynamic route is still labelled with its template'
  );

  const ready = await request('/api/ready', {}, 15_000);
  equal(ready.status, 503, '/api/ready reports 503 for the same dead database');
  equal(
    (await request('/api/metrics')).status,
    404,
    'metrics stays hidden from unauthenticated callers during the outage'
  );

  await request('/api/health');
  const after = await scrape();
  equal(after.status, 200, 'metrics still answers 200 after more traffic during the outage');
  const requestsAfter = metricValue(after.body, 'tillsamanas_http_requests_total') ?? 0;
  check(requestsAfter > requestsBefore, 'requests are still counted during the outage');
  const healthCountAfter =
    metricValue(after.body, `${METRIC}_count`, 'route="/api/health"') ?? 0;
  check(healthCountAfter > healthCountBefore, 'the histogram still observes latency during the outage');
  check(/tillsamanas_db_up 0\b/.test(after.body), 'db_up is still 0 after the extra traffic');

  console.log(`[metrics] all ${checks} checks passed`);
}

// Not a top-level await: tsconfig.test.json compiles to CommonJS, where the
// harness must still be a plain script entry point.
void (async () => {
  let exitCode = 0;
  try {
    await main();
  } catch (error) {
    exitCode = 1;
    console.error('[metrics] FAILED:', error);
  } finally {
    if (server) {
      const running = server;
      await new Promise<void>((resolve) => running.close(() => resolve()));
    }
    await prisma.$disconnect().catch(() => undefined);
  }
  if (exitCode !== 0) process.exit(exitCode);
})();
