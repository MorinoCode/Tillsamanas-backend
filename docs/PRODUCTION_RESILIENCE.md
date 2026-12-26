# Production resilience targets and alerts

This document owns the recovery targets, alerting and exposure rules. Backup,
restore, retention and incident procedures are in
[`RUNBOOK.md`](RUNBOOK.md); the retention matrix is in
[`DATA_RETENTION.md`](DATA_RETENTION.md).

## Targets

| Metric | Target | Notes |
| --- | --- | --- |
| RPO for messages/reports/evidence | **<= 15 minutes** | Frequent encrypted snapshots run every 15 minutes; the freshness gate defaults to 15 minutes. The nightly backup is retained separately. A 24-hour window is not acceptable for safety records. |
| RTO | <= 60 minutes | Restore plus smoke checks, assuming the newest off-host backup and encryption key are available. |
| Safety first response | <= `SAFETY_FIRST_RESPONSE_HOURS` (24h) | Named owner and backup; overdue queue and `tillsamanas_reports_overdue`. |
| Safety urgent response | <= `SAFETY_URGENT_RESPONSE_HOURS` (4h) | Imminent-risk reports page the escalation address. |
| Email delivery | At-least-once attempt | Provider retries and the outbox can duplicate; consumers must treat mail as at-least-once. |

The 15-minute RPO uses full logical snapshots because the dataset is small. If a
full dump every 15 minutes becomes expensive, move the same schedule to
PostgreSQL WAL archiving/PITR; do not regress to a nightly-only backup.

## Backup freshness and drills

The timers, encryption-key handling, restore command, post-restore verification
and key rotation are in [`RUNBOOK.md`](RUNBOOK.md). The five-minute check
(`scripts/backup/check-restore-drill.sh`) alerts when the newest drill or backup
is missing, failed or older than its limit. A local-only backup cannot look
healthy when `BACKUP_S3_URI` is configured; the check also verifies the off-host
object.

A dump file alone is not a backup. The complete set next to the newest archive
is required: `.sha256`, `.hmac`, `.manifest`, `.manifest.hmac` and the uploads
archive with its four sidecars, locally and off-host. If an offsite upload fails
after the local artifact is verified, the job keeps the local artifact and exits
non-zero; the missing success heartbeat is the alert.

## Retention interaction

Retention is a separate policy, not a second backup rule. A restore rehydrates
rows that retention pruned after the backup; with `RETENTION_DRY_RUN=0` the next
scheduled run prunes them again. Unset defaults to dry-run, so a restored
deployment needs the explicit enable step. For a legal hold, set
`RETENTION_DRY_RUN=1` and export the rows; never edit a backup archive. The
matrix and commands are in [`DATA_RETENTION.md`](DATA_RETENTION.md) and
[`RUNBOOK.md`](RUNBOOK.md).

## Database and Redis exposure

Compose publishes PostgreSQL and Redis on `127.0.0.1` by default. Override
`POSTGRES_BIND_IP` or `REDIS_BIND_IP` only to a private interface protected by a
security group or firewall. Never bind either to a public or `0.0.0.0`
interface: Redis has no authentication, and direct PostgreSQL access bypasses
moderator login, sessions and the IP allowlist. In a managed deployment, remove
the host port and connect over a private network.

## Error tracking

`SENTRY_DSN` is required when `NODE_ENV=production`; the API refuses to boot
with tracking silently disabled. Sentry covers unhandled exceptions, HTTP 5xx
responses and background worker failures. Request bodies, headers, cookies,
query strings, breadcrumbs, exception messages and frame variables are removed;
stack/path/route context and deployment tags remain. Leave the DSN empty for
local tests. Analytics stays deferred until the event model and privacy rules
are defined.

## Alerts and metrics

- `GET /api/metrics` requires `Authorization: Bearer $METRICS_TOKEN`; it is a
  404 when the token is unset.
- Emit: `tillsamanas_http_5xx_total`, `tillsamanas_reports_pending`,
  `tillsamanas_reports_overdue`, `tillsamanas_email_outbox_failed`,
  `tillsamanas_socket_connections`, oldest pending report and oldest failed mail.
- `startOpsMonitor()` runs every five minutes and posts to
  `OPS_ALERT_WEBHOOK_URL` for overdue reports or `FAILED` outbox rows, with a
  15-minute cooldown. The safety alert includes the console URL, the SLA
  owner/backup and the escalation address.
- Report and appeal alerts deep-link with `?report=` / `?appeal=`; host-review
  requests use `?hostReview=`.
- Backup/drill timers alert when a drill is missing, failed or older than
  `RESTORE_DRILL_MAX_AGE_DAYS`, or the newest backup is older than
  `BACKUP_MAX_AGE_MINUTES`.
- `tillsamanas-endpoint-check.timer` runs `scripts/ops/check-endpoints.sh`
  every five minutes: public URLs must answer 2xx and a TLS certificate must
  have at least `CERT_MIN_DAYS` (default 21) left. It alerts through
  `OPS_ALERT_WEBHOOK_URL`.
- `scripts/ops/verify-operations.sh` records the [operations proof](RUNBOOK.md#prove-operations):
  installed timers, freshness, restore evidence, uptime, certificate and a test
  alert in one report. This is what makes the timers evidence instead of a
  claim.
- Database and Redis health, the 5xx rate and socket disconnect spikes are
  covered by `opsMonitor` and the scrape rules above. Container logs can be
  shipped with the opt-in Vector sidecar in `deploy/observability/`
  (`OBSERVABILITY.md#log-shipping`).

## Safety SLA

`REPORT_SLA_HOURS` is a legacy fallback for `SAFETY_FIRST_RESPONSE_HOURS`.
Production refuses to boot without an owner, a backup owner and an escalation
address:

| Variable | Meaning |
| --- | --- |
| `SAFETY_SLA_OWNER` | Person accountable for the queue this week. |
| `SAFETY_SLA_BACKUP` | Person who covers when the owner is away. |
| `SAFETY_ESCALATION_EMAIL` | Address paged for imminent-risk/urgent reports. |
| `SAFETY_FIRST_RESPONSE_HOURS` | First-response window (default 24). |
| `SAFETY_URGENT_RESPONSE_HOURS` | Urgent window (default 4, cannot exceed the first-response window). |

Handover is weekly: update both names in the secret store, confirm the
escalation address reaches a human, and open the console once to confirm the
overdue queue is empty or owned. The console banner shows the current owner,
backup, escalation address and both windows.

## Cache invalidation

The public feed cache generation is stored in Redis
(`public:cache:generation`) and incremented on every write. A second API replica
therefore cannot serve the old card for up to 15 seconds. Without `REDIS_URL`
the process falls back to its local generation; that is supported for
single-instance development only.

## Email failure model

Verification and reset mail use the durable outbox with retry and a `FAILED`
state. Enqueue dedupe keys prevent duplicate enqueues, but provider delivery is
at-least-once: a timeout after the provider accepted a message can produce a
duplicate when the worker retries. Do not promise exactly-once email.

## Staging deploy and migrations

The deploy steps, rollback and migration policy are owned by
[`MIGRATIONS.md`](MIGRATIONS.md) and the workspace deployment guide. Run
`npx prisma migrate deploy` (never `migrate dev`) in staging/production, then
`npx prisma migrate status` and the smoke checks in [`RUNBOOK.md`](RUNBOOK.md).
A migration rollback is restore-from-backup plus a forward fix; never rewrite a
migration after it has run in production.
