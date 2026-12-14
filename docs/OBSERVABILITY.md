# Observability

This is the operational contract for correlation ids, metrics, alerting and
browser error tracking. It covers the API process and the Next.js client; it is
not product analytics.

## Correlation

Every request gets an id before routing or body parsing:

| Case | Behaviour |
| --- | --- |
| `x-request-id` matches `^[A-Za-z0-9._-]{8,64}$` | accepted unchanged |
| Header missing, too short/long, or contains any other character | replaced with a random UUID v4 |
| Any response | the effective id is echoed in the `x-request-id` response header |
| CORS | `Access-Control-Expose-Headers: x-request-id, content-disposition`, so the browser can read the id and a download's filename |

The end-of-request log line is:

```text
[req] method=GET route=/api/v1/events/:id status=200 duration_ms=12.3 request_id=... instance=api-a
```

`route` is the Express route template, read after the handler matched, not the
raw URL. A request that matched no route is logged as `route=unmatched`. The
line never includes the query string (reset and unsubscribe links carry signed
tokens) or a body.

Sentry events carry `request_id`, `http.method`, `http.route` and
`http.status_code` as tags. Tags survive the scrubbing policy; request contexts
do not, because `scrubSentryEvent` removes request bodies, headers, cookies,
query strings, breadcrumbs, contexts and exception messages.

## `GET /api/metrics`

* Requires `Authorization: Bearer $METRICS_TOKEN`. An empty token disables the
  route entirely; a wrong or missing token returns **404**, not 401, so the
  endpoint is invisible to scanners.
* Returns Prometheus text (`text/plain; version=0.0.4`).
* Counters and the histogram are process-local and do not touch PostgreSQL or
  Redis. When the database probe fails or exceeds 1.5s, the response is still
  **200** with `tillsamanas_db_up 0`; DB-derived gauges are omitted rather than
  served stale. This is deliberate: a database incident must not blind the
  scraper that would report it.
* `/api/ready` keeps its existing meaning (503 when the database is
  unreachable). The two endpoints disagree on purpose.

| Metric | Type | Meaning |
| --- | --- | --- |
| `tillsamanas_db_up` | gauge | real `SELECT 1` from this replica (1/0) |
| `tillsamanas_redis_up` | gauge | `PING` when Redis is configured; 0 when disabled |
| `tillsamanas_http_requests_total` | counter | requests handled by this replica |
| `tillsamanas_http_5xx_total` | counter | 5xx responses on this replica |
| `tillsamanas_http_request_duration_seconds_{bucket,sum,count}` | histogram | labelled by `method` and templated `route` |
| `tillsamanas_socket_connections` | gauge | Socket.IO clients on this replica |
| `tillsamanas_socket_disconnects_total` | counter | authenticated disconnects |
| `tillsamanas_socket_auth_failures_total` | counter | revoked/invalid socket credentials |
| `tillsamanas_auth_refresh_total{outcome="rotated|replayed|rejected|reuse"}` | counter | member refresh outcomes |
| `tillsamanas_auth_401_total` | counter | member authentication answered 401 |
| `tillsamanas_auth_csrf_rejected_total` | counter | cookie request rejected by the Origin/fetch check |
| `tillsamanas_auth_token_mismatch_total` | counter | cookie/body refresh credentials did not match |
| `tillsamanas_auth_reuse_detected_total` | counter | retired token revoked a session family |
| `tillsamanas_reports_{pending,overdue,urgent}` | gauge | safety queue (omitted when DB is down) |
| `tillsamanas_email_outbox_failed` | gauge | exhausted outbox rows |
| `tillsamanas_email_sent_24h`, `tillsamanas_email_complaints_24h`, `tillsamanas_email_complaint_rate` | gauge | delivery health |
| `tillsamanas_email_bounces_24h`, `tillsamanas_email_bounce_rate` | gauge | 24h bounce events and bounces/sent |
| `tillsamanas_email_canary_age_seconds` | gauge | age of newest SENT canary; `-1` when none has ever been accepted |
| `tillsamanas_oldest_pending_report_seconds`, `tillsamanas_oldest_failed_email_seconds` | gauge | queue age |

### Histogram

Buckets: `0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10` seconds and the implicit `+Inf`.
A boundary is inclusive: exactly `0.05` is counted in `le="0.05"`; `10.001`
appears only in `+Inf`.

Labels are **only** `method` and the templated route. `req.baseUrl +
req.route.path` collapses `/api/v1/events/<uuid>` into
`/api/v1/events/:id`; unmatched URLs collapse into `route="unmatched"`. The
label set is bounded by code (a few dozen series), so memory cannot grow with
traffic or with scanner URLs. Never add user id, email, query string or status
code as a label.

## Scraping multiple replicas

Counters and histograms are per process. Scrape each replica directly (pod IP,
not the load balancer), then aggregate. Do **not** average per-replica p95
values; sum buckets, then compute the quantile.

```yaml
scrape_configs:
  - job_name: tillsamanas-api
    metrics_path: /api/metrics
    authorization:
      credentials_file: /run/secrets/metrics-token
    static_configs:
      - targets: ["10.0.0.11:4000", "10.0.0.12:4000"]
```

```promql
# fleet 5xx ratio
sum(rate(tillsamanas_http_5xx_total[5m]))
  / sum(rate(tillsamanas_http_requests_total[5m]))

# fleet p95 per route
histogram_quantile(
  0.95,
  sum by (le, route) (rate(tillsamanas_http_request_duration_seconds_bucket[5m]))
)

# a replica that cannot reach PostgreSQL
min(tillsamanas_db_up)
```

The rules below mirror the in-process thresholds, including the minimum
volume: `increase(...[5m]) >= 50` is 50 requests in the interval, not 50
requests per second. Without that clause a single isolated 500 in a quiet
window would page the fleet while `opsMonitor` stays quiet by design.

Example alert rules mirroring `opsMonitor`. `ApiServerErrorRate` includes both
the rate rule and the absolute 10-error burst; `ApiLatencyP95` includes the
minimum-volume clause. `ApiDatabaseDown` is an additional scrape-layer rule,
not an `opsMonitor` alert (the monitor only runs where the process runs).

```yaml
groups:
  - name: tillsamanas-api
    rules:
      - alert: ApiServerErrorRate
        expr: |
          (
            (
              sum(rate(tillsamanas_http_5xx_total[5m]))
                / sum(rate(tillsamanas_http_requests_total[5m])) >= 0.05
            )
            and sum(increase(tillsamanas_http_requests_total[5m])) >= 50
          )
          or sum(increase(tillsamanas_http_5xx_total[5m])) >= 10
        for: 5m
      - alert: ApiLatencyP95
        expr: |
          histogram_quantile(0.95,
            sum by (le) (rate(tillsamanas_http_request_duration_seconds_bucket[5m]))) >= 2
          and sum(increase(tillsamanas_http_requests_total[5m])) >= 50
        for: 10m
      - alert: ApiDatabaseDown
        expr: min(tillsamanas_db_up) == 0
        for: 2m
      - alert: EmailBounceRateHigh
        expr: |
          tillsamanas_email_bounce_rate >= 0.02
          and tillsamanas_email_sent_24h >= 100
        for: 5m
      - alert: EmailCanaryStale
        expr: tillsamanas_email_canary_age_seconds > 93600
        for: 5m
      - alert: AuthRefreshFailureRateHigh
        expr: |
          (
            sum(rate(tillsamanas_auth_refresh_total{outcome="rejected"}[5m]))
              / sum(rate(tillsamanas_auth_refresh_total{outcome=~"rotated|replayed|rejected"}[5m])) >= 0.5
          )
          and sum(increase(tillsamanas_auth_refresh_total{outcome=~"rotated|replayed|rejected"}[5m])) >= 20
        for: 5m
      - alert: AuthRefreshReuseDetected
        expr: increase(tillsamanas_auth_reuse_detected_total[5m]) > 0
```

The scrape rule deliberately does **not** alert on `-1`: a first canary is `-1`
while it is queued. It tracks the **last accepted** canary, so a fresh pending
row cannot mask an already-stale success. `opsMonitor` owns missing, failed and
stuck-pending detection that the age gauge cannot express. The `0.02` and
`93600` values are examples of the defaults; if `EMAIL_BOUNCE_RATE_ALERT` or
`MAIL_CANARY_MAX_AGE_HOURS` changes, update the scrape rule too.

## `opsMonitor` alerts

The in-process monitor ticks every five minutes and alerts through
`OPS_ALERT_WEBHOOK_URL`. API reliability and safety/email have **independent**
15-minute cooldowns, so a 5xx page cannot suppress an urgent-report page five
minutes later:

* **5xx** — 5% or more of an interval once it has at least 50 requests, or an
  absolute burst of 10 errors even below that volume. One error in ten requests
  does not page.
* **p95 latency** — 2s or more, once the interval has at least 50 observations.
  The interval histogram is the difference between two cumulative snapshots.
* **Socket** — any rejected socket credential, or 50+ authenticated disconnects
  in one interval.
* **Refresh failures** — rejected refreshes are 50% or more of at least 20
  rotated, replayed or rejected attempts in one interval. Reuse is excluded
  from this ratio because it pages immediately from the session service. CSRF
  and mismatch are counters and feed the same failure ratio; they do not have a
  separate page, so a single probe cannot wake the operator.
* Existing safety/email checks: overdue and urgent reports, FAILED outbox rows,
  Redis configured but unresponsive, the complaint-rate rule, the bounce-rate
  rule (volume-aware, 2% default) and the daily canary rule (fresh pending is
  quiet; missing, stale, stuck or FAILED, with a six-hour re-alert).

The complaint, bounce and canary cooldowns are per API process; N replicas can
each page once for the same incident. HTTP thresholds are exported constants in `src/services/httpAlertPolicy.ts` and
pinned by `npm run test:metrics`; the complaint/bounce/canary email thresholds
are exported from `src/services/opsMonitor.ts` and `src/services/emailCanary.ts`
and pinned by `npm run test:mail`. A multi-replica fleet should rely on the scrape-layer
rules above for the fleet-wide view; the in-process monitor only sees its own
replica.

## Log shipping

Container stdout/stderr is shipped by an opt-in Vector sidecar in
`deploy/observability/`. It is not part of the default stack:

```bash
LOG_SHIPPING_URL=http://loki:3100 \
  docker compose -f docker-compose.yml \
    -f deploy/observability/docker-compose.logs.yml up -d logs
```

The pipeline reads Docker logs through the socket (read-only), labels each
stream with the container name and posts to a Loki-compatible endpoint. It adds
no fields and removes none, so the log rules above remain the privacy contract.
Check the config after an edit:

```bash
docker run --rm -e LOG_SHIPPING_URL=http://127.0.0.1:3100 \
  -v "$PWD/deploy/observability/vector.toml:/etc/vector/vector.toml:ro" \
  timberio/vector:0.50.0-alpine validate --no-environment /etc/vector/vector.toml
```

## Browser error tracking (Sentry)

The Next.js app uses `@sentry/nextjs` only when
`NEXT_PUBLIC_SENTRY_DSN` is set at build time.

| Condition | Behaviour |
| --- | --- |
| DSN empty (default) | `lib/sentry.ts` returns before importing the SDK: no Sentry chunk is fetched, no external request is made |
| DSN set | lazy client init, `tracesSampleRate: 0`, errors captured by the two error boundaries |
| LCP > 2500ms, INP > 200ms or CLS > 0.1 | one `web-vital-budget-exceeded` event; good vitals send nothing. That constant message is the only message the scrubber keeps, and the tag is the metric name (never a per-measurement UUID) |
| Any event | query string, body, cookies, headers and user identity are removed before send |
| CSP | only the exact DSN origin is added to `connect-src`; `script-src` stays `'self'` |

Client environment: `NEXT_PUBLIC_SENTRY_DSN`,
`NEXT_PUBLIC_SENTRY_ENVIRONMENT`, `NEXT_PUBLIC_SENTRY_RELEASE`. The server-side
`SENTRY_DSN` has a separate scrubber and remains required in production.

## Verification

```bash
cd backend && npm run test:metrics   # 107 checks, pauses then kills its own database, then runs the web scrub test
cd frontend && npm run test:sentry    # 20 scrub-policy checks, no SDK/browser needed
cd frontend && npm run build          # must build with NEXT_PUBLIC_SENTRY_DSN empty
```

The acceptance suite starts the real app on a loopback port, asserts validation,
log privacy, histogram boundaries and alert policy, pauses PostgreSQL to prove
a hung probe still returns within the 1.5s deadline, then `docker kill`s it and
proves `/api/metrics` still answers 200 with `db_up 0` while `/api/ready` turns
503. It also triggers a real 500 on the events route while the database is dead
and verifies the 5xx counter increments without leaking the driver error.
Negative controls: changing the bucket comparison to `<` fails the boundary
check; hardcoding `db_up 1` fails the outage check.

## Limits

* Counters and histograms reset when the process restarts; use `rate()`/`increase()`
  and do not treat a counter drop as an incident.
* The histogram is per route and per method, not per status; a 500 and a 200 on
  the same route share a series.
* Auth counters are per process and carry a fixed outcome or event label only.
  They never include a member id, session id, token, email or origin. The
  correlation and error logs never include a refresh token.
* The in-process monitor sees one replica and its snapshot is bounded at 2s. If
  the snapshot times out, 5xx/latency/Redis still page but database-derived
  safety checks are skipped for that tick; retention and prunes run only after
  the alerts and behind their own guard.
* Probe/snapshot single-flight entries older than 30s are abandoned and one
  fresh attempt is allowed. A query that never settles can therefore leave at
  most one abandoned query per 30s, not one per scrape.
* There is no distributed tracing and no product analytics. Log shipping exists
  only as the opt-in sidecar above: a deployment that does not start it keeps
  container logs on the host only.
* Browser Sentry without a DSN is structurally no-op; only a build/runtime test
  on the deployed origin proves the DSN path itself.
