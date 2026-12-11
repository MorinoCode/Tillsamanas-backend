# Production Resilience Runbook

## Targets

| Metric | Target | Notes |
| --- | --- | --- |
| RPO for messages/reports/evidence | **<= 15 minutes** | Frequent encrypted snapshots run every 15 minutes; the freshness gate defaults to 15 minutes; the nightly backup is retained separately. A 24-hour window is not acceptable for safety records. |
| RTO | <= 60 minutes | Restore + smoke checks, assuming the newest off-host backup and encryption key are available. |
| Safety first response | <= `SAFETY_FIRST_RESPONSE_HOURS` (24h) | Named owner + backup; overdue queue in the console and `tillsamanas_reports_overdue`. |
| Safety urgent response | <= `SAFETY_URGENT_RESPONSE_HOURS` (4h) | For imminent-risk reports; escalation address is paged, not the queue address. |
| Email delivery | At-least-once attempt | Provider retries and the outbox can duplicate; consumers must treat mail as at-least-once, never exactly-once. |

The 15-minute RPO is implemented with frequent full logical snapshots because
the current dataset is small and this is easy to verify. If the database grows
enough that a full dump every 15 minutes is expensive, move the same schedule
to PostgreSQL WAL archiving/PITR (for example WAL-G or pgBackRest); do not
regress to a nightly-only backup.

## Frequent and nightly backups

1. Store the AES key in a secret manager and mount it as a file; set
   `BACKUP_ENCRYPTION_KEY_FILE` to that path. Never put the key in the repo or
   in the environment file.
2. Set `DATABASE_URL`, `BACKUP_S3_URI` and run
   `backend/scripts/backup/backup-db.sh`. The systemd units set
   `BACKUP_REQUIRE_OFFSITE=1`: a local-only backup fails instead of creating a
   false recovery guarantee. The bucket must have object lock/versioning and
   restricted read access.
3. The script uses one exported PostgreSQL snapshot for both `pg_dump` and the
   manifest, verifies the archive with `pg_restore --list`, encrypts it with
   AES-256-CBC/PBKDF2, writes SHA-256 + keyed HMAC sidecars and prunes local
   archives after `BACKUP_RETENTION_DAYS` (default 14). The frequent unit uses
   `BACKUP_CLASS=15m` and two days; the nightly unit uses `BACKUP_CLASS=nightly`
   and 14 days, so pruning one class never deletes the other's archives.
4. Set `UPLOADS_DIR` to the mounted uploads volume (defaults to
   `backend/uploads`). The units set `UPLOADS_REQUIRED=1`: an empty/missing
   volume fails the backup instead of silently producing an empty sidecar. The
   uploads archive gets its own file-count manifest, SHA-256 and HMAC.
5. The shared non-secret manifest (`scripts/backup/manifest-query.sql`) records
   counts and SHA-256 content fingerprints for:
   - users, events, messages, sessions, auth tokens and feed/chat rows;
   - `Report` (including the `evidence` JSON), `ModerationAction`;
   - `EmailOutbox`, `Moderator`, `ModeratorSession`,
     `ModeratorMfaChallenge` and `ModeratorAuthEvent`.
   It contains no plaintext message, evidence, token or secret content.
6. Keep at least one copy in a different failure domain. The bucket must have
   object lock/versioning and restricted read access.

Install the units under `/etc/systemd/system/`:

| Timer | Cadence | Purpose |
| --- | --- | --- |
| `tillsamanas-backup-frequent.timer` | every 15 minutes | 15-minute RPO for messages, reports and evidence. |
| `tillsamanas-backup.timer` | nightly 02:30 | Long-retention backup. |
| `tillsamanas-restore-drill.timer` | monthly, day 01 03:30 | Automated restore into a disposable database. |
| `tillsamanas-restore-drill-check.timer` | every 5 minutes | Alerts if the drill or newest backup is stale/failed. |

Put the backup environment at `/etc/tillsamanas/backup.env` and the drill
environment at `/etc/tillsamanas/restore-drill.env`. The drill file must contain
`RESTORE_DATABASE_URL` for a **disposable** database, not production. Then:

```bash
systemctl daemon-reload
systemctl enable --now \
  tillsamanas-backup-frequent.timer \
  tillsamanas-backup.timer \
  tillsamanas-restore-drill.timer \
  tillsamanas-restore-drill-check.timer
systemctl list-timers 'tillsamanas-*'
```

`restore-drill.env` also needs `BACKUP_ENCRYPTION_KEY_FILE`,
`RESTORE_DRILL_CONFIRM=YES`, `BACKUP_S3_URI`, and optionally `UPLOADS_BACKUP`
(defaults to the sidecar next to the selected database dump),
`RESTORE_DRILL_MAX_AGE_DAYS` (default 35), `BACKUP_MAX_AGE_MINUTES` (default 15,
matching the RPO) and `OFFSITE_MAX_AGE_MINUTES` (defaults to the same 15). The
drill and check units set `OPS_ALERT_REQUIRED=1`; `OPS_ALERT_WEBHOOK_URL` must be
configured or a stale/failed drill fails loudly instead of being silent. The
check also lists `BACKUP_S3_URI` and fails if the newest off-host object is
missing or older than its limit; a local-only backup therefore cannot look
healthy.

A dump file alone is not treated as a backup. The freshness check requires the
complete set next to the newest archive: `.sha256`, `.hmac`, `.manifest`,
`.manifest.hmac` and the uploads archive with its four sidecars, locally and
off-host. If an offsite upload fails after the local artifact is verified, the
backup job keeps that local artifact and exits non-zero instead of deleting the
only good copy; the missing success heartbeat is the alert. A partial offsite
copy is reported as incomplete rather than fresh.

Check the first runs with:

```bash
systemctl status tillsamanas-backup-frequent.service
journalctl -u tillsamanas-backup-frequent.service
journalctl -u tillsamanas-restore-drill.service
```

A timer that was never installed is not a backup, and a monthly timer with no
freshness alert is not a restore guarantee.

## Retention and backups

`backend/src/services/retention.ts` prunes operational rows (sessions, auth
tokens, notifications and sent/failed outbox rows) on configurable windows,
under a transaction-scoped advisory lock so only one replica deletes at a time.
Safety evidence (`Report`, `ModerationAction`), `EmailSuppression`, complaint
events and moderator auth evidence are outside its ownership; see
`DATA_RETENTION.md` for the matrix and the dry-run procedure.

Backups are point-in-time artifacts, not a second retention policy. A restore
brings back rows that retention pruned after the backup; with
`RETENTION_DRY_RUN=0` the next scheduled run prunes them again (unset defaults
to dry-run, so a restored deployment needs the explicit enable step). The DR
rehearsal compares the restored manifest before the API boots, so starting the
API (and its retention tick) does not weaken the restore proof. For a legal
hold, set `RETENTION_DRY_RUN=1` and export the rows; never edit a backup archive
to enforce a hold.

## Automated restore drill

`run-monthly-drill.sh` selects the newest encrypted backup and runs the drill
against `RESTORE_DATABASE_URL`. The drill refuses to run if that URL equals
`DATABASE_URL`, decrypts into a temporary file, drops and restores the
disposable schema, and fails on any integrity error. SHA-256, HMAC, manifest and
uploads file-count checks run in preflight, before the schema is dropped, so a
tampered or incomplete backup never touches the drill database. `npm run
test:backup` exercises the freshness and artifact guards without a database;
CI runs it on every change.

The report covers:

- row counts for users, sessions, events, attendees, conversations, messages,
  reports, moderation actions, outbox, moderators, moderator sessions,
  challenges and auth events;
- `Report.evidence` presence and shape, plus `ModerationAction` and
  `EmailOutbox` status counts;
- member and moderator session/auth usability, including unused MFA challenges;
- visible feed/chat counts, avatar rows and the extracted uploads file count
  compared with the authenticated backup manifest;
- unvalidated foreign keys, orphan reporters/moderation actors and invalid
  evidence JSON;
- an authenticated manifest comparison of users, auth tokens/sessions, moderator
  sessions/MFA, events/attendees, conversations/messages, reports/evidence,
  moderation actions, outbox and moderator auth events.

A successful report ends with `RESULT=PASS`. A failed or missing report makes
`check-restore-drill.sh` exit non-zero and post to `OPS_ALERT_WEBHOOK_URL`; the
check runs every five minutes and `OPS_ALERT_REQUIRED=1` prevents a missing
webhook from becoming a silent failure. The same check alerts when the newest
backup is older than
`BACKUP_MAX_AGE_MINUTES`, closing the gap between “backup timer exists” and
“backup is actually fresh.”

Run a drill manually after a migration or before a risky deploy:

```bash
export RESTORE_DATABASE_URL='postgresql://.../tillsamanas_restore_drill'
export RESTORE_DRILL_CONFIRM=YES
export BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/backup_key
# Optional: override the default sidecar at <backup>.uploads.tar.gz.enc.
export UPLOADS_BACKUP=/srv/tillsamanas/backups/tillsamanas-....dump.uploads.tar.gz.enc
backend/scripts/backup/restore-drill.sh backups/tillsamanas-....dump.enc
```

The target database must have the `pg_trgm` extension available. The drill
installs it after restoring pre-data and before post-data indexes; a provider
that does not allow the extension will fail the drill, which is the correct
signal to fix the database before an incident.

## Heartbeat and backup-key rotation

A timer that stops running is indistinguishable from a healthy schedule until
someone notices the missing backup. `scripts/backup/heartbeat.sh` sends one GET
to `OPS_HEARTBEAT_URL` and is called only after a successful backup, monthly
drill or freshness check; a failed job never pings. Without a URL the script is
a no-op unless `OPS_HEARTBEAT_REQUIRED=1`, which makes an unconfigured switch a
failure. `node --test scripts/backup/test-heartbeat.mjs` covers the success,
non-2xx, unreachable, missing-URL and success-path-order cases offline.

Key rotation:

- New backups are always written with `BACKUP_ENCRYPTION_KEY_FILE`.
- `BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS` is a decrypt-only fallback. The shared
  `backup_resolve_key` tries the current key, then the previous one, for the
  HMAC; a restore aborts if the database, manifest and uploads resolve to
  different keys.
- Generate the new key in the secret store, set it current, keep the old key
  previous for **35 days** (longer than backup retention plus the drill
  window), make a new backup and verify a restore, then delete the previous
  key. After deletion a pre-rotation archive must fail closed.
- `bash scripts/backup/test-key-rotation.sh` covers current/previous/unrelated
  keys, tampered sidecars, decrypt-only previous behavior and the guard that
  new backups never use the previous key.

## Clean-environment DR rehearsal

`backend/scripts/dr/rehearse-local.sh` proves the artifact, not the host: it
copies only the encrypted dump, uploads archive and sidecars into a fresh
directory, restores inside a `postgres:16` container (the Debian image is used
because the alpine one has no openssl), boots the API from the image ID recorded
by `run.sh build`, and runs `/api/ready`, the restored public feed, login and a
real invite/accept/chat exchange. The stack is a separate `tillsamanas-dr`
project with fresh volumes; it is removed on success and failure, and the
script prints `RESULT=PASS` with the restore duration in milliseconds.

With `DRILL_LOGIN_EMAIL`/`DRILL_LOGIN_PASSWORD` it logs in with a member from
the restored database; without them it creates two disposable accounts and
reports `login=disposable`. The seeded demo users have no passwords, so a
restored-member login needs credentials supplied at drill time. This is not a
host-loss proof; that rehearsal belongs on a fresh VM in Staging. `npm run
test:dr` runs the heartbeat and rotation tests plus the rehearsal, and is part
of the `verify` gate when a backup and key are available.

Secrets and configuration are **not** in the database. Verify them separately
from the deployment secret store: `DATABASE_URL`, `JWT_SECRET`,
`MODERATOR_JWT_SECRET`, `MODERATOR_MFA_KEY`, `MODERATION_IP_ALLOWLIST`,
`MODERATION_TRUSTED_PROXY_IPS`, `MODERATION_CONSOLE_URL`, `APPEAL_SECRET`,
`SAFETY_SLA_OWNER`, `SAFETY_SLA_BACKUP`,
`SAFETY_ESCALATION_EMAIL`, `EMAIL_PREFERENCES_SECRET`, `MAIL_API_KEY`,
`SENTRY_DSN` and `METRICS_TOKEN`.

## Database and Redis exposure

Compose publishes PostgreSQL and Redis on `127.0.0.1` by default. Override
`POSTGRES_BIND_IP` or `REDIS_BIND_IP` only to a private interface protected by
a security group/firewall. Never bind either to a public or `0.0.0.0`
interface: Redis has no authentication, and direct PostgreSQL access bypasses
moderator MFA, sessions and the IP allowlist. In a managed deployment, remove
the host port entirely and connect over a private network.

## Error tracking

`SENTRY_DSN` is required when `NODE_ENV=production`; the API refuses to boot
with tracking silently disabled. It enables Sentry for unhandled exceptions,
HTTP 5xx responses and background worker failures. Request bodies, headers,
cookies, query strings, breadcrumbs, exception messages and frame variables are
removed; stack/path/route context and deployment tags remain. Leave the DSN
empty for local tests. This is error tracking only; product analytics is
intentionally deferred until the event model and privacy rules are defined.

## CI security

`.github/workflows/ci.yml` runs typecheck, lint, the backup freshness and restore-artifact guards,
build and the regression/E2E suites. `.github/workflows/security.yml` runs
CodeQL, TruffleHog verified secret scanning and a fail-closed `npm audit` gate
for both packages. Every new high/critical advisory fails the job. The website is
on Next.js 15.5.29 (the maintained security line), so no Next.js critical
advisory is allowlisted. The remaining high advisories are closed: Zod 4.6.7,
sharp 0.35.6 and ws 8.23.1 are direct upgrades, and Next's pinned postcss is
overridden to 8.5.34. `security/audit-allowlist.json` is empty; any new
high/critical advisory fails until a reviewed, expiring exception is added.
Dependabot opens grouped weekly updates. The register is empty, and its expiry is only enforced while exceptions exist.

## Staging deploy and migrations

1. Deploy the same image to staging with a separate database and Redis.
2. Take a backup before migrating.
3. Run `npx prisma migrate deploy` (never `migrate dev` in staging/production).
4. Run `npx prisma migrate status`; it must report no pending migrations.
5. Smoke test: `/api/health`, `/api/ready`, register/login, feed, one chat,
   one event RSVP and the moderation login from an allowlisted IP.
6. Promote the exact image only after the backup and smoke checks pass. Migration
   rollback is restore-from-backup plus a forward fix; migrations are not
   rewritten after they have run in production.

## Safety SLA and coverage

`REPORT_SLA_HOURS` is a legacy fallback for `SAFETY_FIRST_RESPONSE_HOURS`
when the latter is unset; the queue and the console use
`SAFETY_FIRST_RESPONSE_HOURS`. The operational promise is defined by a
named person, a backup and an escalation path, all supplied by the environment
(the API refuses to boot in production without an owner, a backup and an
escalation address):

| Variable | Meaning |
| --- | --- |
| `SAFETY_SLA_OWNER` | Person accountable for the queue this week. |
| `SAFETY_SLA_BACKUP` | Person who covers when the owner is away. |
| `SAFETY_ESCALATION_EMAIL` | Address paged for imminent-risk/urgent reports. |
| `SAFETY_FIRST_RESPONSE_HOURS` | First-response window (default 24). |
| `SAFETY_URGENT_RESPONSE_HOURS` | Urgent window (default 4, cannot exceed the first-response window). |

Handover is weekly: update the two names in the deployment secret store, check
that the escalation address reaches a human, and open the console once to
confirm the overdue queue is empty or owned. The console banner shows the
current owner/backup/escalation and both windows; alert emails link straight to
the affected queue item.

## Alerts and metrics

- `GET /api/metrics` requires `Authorization: Bearer $METRICS_TOKEN`; it is a
  404 when the token is unset.
- Emit: `tillsamanas_http_5xx_total`, `tillsamanas_reports_pending`,
  `tillsamanas_reports_overdue`, `tillsamanas_email_outbox_failed`,
  `tillsamanas_socket_connections`, oldest pending report and oldest failed mail.
- `startOpsMonitor()` runs every five minutes and posts to
  `OPS_ALERT_WEBHOOK_URL` for overdue reports or `FAILED` outbox rows, with a
  15-minute cooldown to avoid alert storms. The safety alert includes the
  console URL, the SLA owner/backup and the escalation address.
- Report alerts and appeal alerts include the queue id and a console deep link
  (`?report=`, `?appeal=`); host-review requests deep-link with `?hostReview=`.
- The backup/drill timers alert separately when a drill is missing, failed or
  older than `RESTORE_DRILL_MAX_AGE_DAYS`, or when the newest backup is older
  than `BACKUP_MAX_AGE_MINUTES`.
- Also alert on database/Redis health, 5xx rate, socket disconnect spikes and
  certificate expiry at the infrastructure layer.

## Cache invalidation

The public feed cache generation is stored in Redis (`public:cache:generation`)
and incremented on every write. A second API replica therefore cannot serve the
old card for up to 15 seconds. Without `REDIS_URL` the process falls back to its
local generation; that is supported for single-instance development only.

## Email failure model

Verification and reset mail go through the durable outbox with retry and a
`FAILED` state. Enqueue dedupe keys prevent duplicate **enqueues**, but provider
delivery is at-least-once: a timeout after the provider accepted a message can
cause a duplicate when the worker retries. Do not promise exactly-once email.
