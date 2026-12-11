# Data retention and pruning

`backend/src/services/retention.ts` is the single global prune for operational
rows that otherwise grow forever. It is deliberately narrow: safety evidence,
suppression state and moderator auth evidence have their own owners and are not
deleted here.

## Default matrix

| Data | Model | Window | Predicate | Owner |
| --- | --- | ---: | --- | --- |
| Refresh sessions | `Session` | 30 days (`RETENTION_SESSION_DAYS`) | `revokedAt < cutoff` **or** (`revokedAt IS NULL` and `expiresAt < cutoff`) | `retention.ts` |
| Auth tokens | `AuthToken` | 7 days (`RETENTION_AUTH_TOKEN_DAYS`) | `usedAt < cutoff` **or** (`usedAt IS NULL` and `expiresAt < cutoff`) | `retention.ts` |
| Read notifications | `Notification` | 90 days (`RETENTION_READ_NOTIFICATION_DAYS`) | `readAt IS NOT NULL AND readAt < cutoff` | `retention.ts` |
| Unread notifications | `Notification` | 365 days (`RETENTION_UNREAD_NOTIFICATION_DAYS`) | `readAt IS NULL AND createdAt < cutoff` | `retention.ts` |
| Sent email | `EmailOutbox` | 90 days (`RETENTION_SENT_EMAIL_DAYS`) | `status = SENT` and `sentAt < cutoff` (legacy `sentAt IS NULL` falls back to `createdAt`) | `retention.ts` |
| Failed email | `EmailOutbox` | 180 days (`RETENTION_FAILED_EMAIL_DAYS`) | `status = FAILED AND createdAt < cutoff` | `retention.ts` |
| Email complaints | `EmailComplaint` | 30 days | `createdAt < cutoff` | `pruneOldComplaints()` in `opsMonitor` — **not** `retention.ts` |
| Email bounces | `EmailBounce` | 30 days | `createdAt < cutoff` | `pruneOldBounces()` in `opsMonitor` — **not** `retention.ts` |
| Moderator auth events | `ModeratorAuthEvent` | 180 days | explicit `expiresAt`, fallback `createdAt` | `pruneModeratorAuthEvents()` |
| Reports / evidence | `Report` | hold | never pruned here | safety owner (open decision) |
| Moderation actions | `ModerationAction` | hold | never pruned here | safety owner (open decision) |
| Suppression state | `EmailSuppression` | state | never pruned here | email operations |

The exact cutoff is **kept**: every predicate uses `lt cutoff`, so a row whose
timestamp equals the cutoff survives. A row is deleted only after it is
strictly older than its window.

`PENDING` and `SENDING` outbox rows are never pruned. A stuck row is an
incident for the outbox worker (`tillsamanas_email_outbox_failed` and the
ops alert), not something a retention job should hide. A `SENT` row without
`sentAt` is a legacy/bug row; it is pruned only when `createdAt` is past the
same window, so it cannot become immortal.

`FAILED` is a terminal state only after `MAX_ATTEMPTS = 5`, and every transition
to it posts an ops alert. That alert is the triage trigger; 180 days is the
outer bound, not a substitute for reviewing the failed mail. There is no
per-row hold field yet (an open decision if security mail ever needs one): for
a specific investigation, set `RETENTION_DRY_RUN=1` or export the row before
the window closes.

### Why a recently revoked session survives an old expiry

A session can be revoked long before its expiry or expire while still active.
The predicate keeps a row whose **revocation** is inside the window even if
`expiresAt` is older. That preserves recent security evidence; the reverse
(recent expiry, old revocation) is deleted once the revocation itself is old.
The acceptance suite pins both directions.

## Scheduling and multi-replica safety

`startOpsMonitor()` runs in every API replica every five minutes. It calls
`runRetention()`, which:

1. skips unless 24 hours have passed in this process (`force` bypasses it for
   CLI/tests);
2. opens one transaction and tries
   `pg_try_advisory_xact_lock(hashtext('tillsamanas:retention:v1')::bigint)`;
3. if another replica holds the lock, returns `skipped=locked` and deletes
   nothing; the lock is released automatically on commit/rollback;
4. otherwise counts (dry-run) or deletes (apply) all classes in that one
   transaction, subject to a 120-second transaction timeout.

The lock name is a constant, not derived from the configured windows, so a
rolling deploy with different `RETENTION_*` values cannot run two deleters at
once. Only a run that acquired the lock and completed marks the daily interval;
a failed or lock-skipped run does not, so the next tick retries. That matters if
the lock holder dies between the probe and commit: the surviving replica must
not wait a full day for work that never happened.

Cutoffs are computed from each replica's process clock (`Date.now()`), not from
PostgreSQL `now()`. The advisory lock serializes runs but does not correct clock
skew: every API host must run NTP, and a large skew shifts that replica's whole
window. This is deliberate; using a database clock would add a round trip to
every dry-run count without changing the daily semantics.

The transaction timeout is deliberate. If a deployment ever has so many rows
that a full delete cannot finish in 120 seconds, do not simply raise it: plan
partitioning or bounded batched deletes and a longer maintenance window. The
current dataset is small and one transaction keeps the lock simple.

## Operations

```bash
cd backend

# Safe report: counts only, never deletes.
npm run retention

# Apply the windows to the configured database.
npm run retention -- --apply

# Force dry-run even if --apply is passed (legal hold / first Staging run).
RETENTION_DRY_RUN=1 npm run retention -- --apply
```

`RETENTION_DRY_RUN=1` also affects the scheduled worker: it counts every day
and never deletes. The report is JSON:

```json
{
  "startedAt": "…",
  "finishedAt": "…",
  "dryRun": true,
  "skipped": null,
  "counts": {
    "sessions": 0,
    "authTokens": 0,
    "readNotifications": 0,
    "unreadNotifications": 0,
    "sentEmail": 0,
    "failedEmail": 0
  },
  "total": 0
}
```

Run the dry-run in Staging first, compare the counts with the growth you
expect, and only then set `RETENTION_DRY_RUN=0` in the service's secret store
and restart/roll out the API: the value is read at boot and does not reload a
running process. The scheduled tick applies on its next run; for an immediate
operator run use `npm run retention -- --apply` (plain `npm run retention` is
always a dry-run). Record the JSON `startedAt`, `counts` and `total`, plus the
follow-up `[retention]` log. `lastRunAt` is process-local and is not exported;
use the report/log as evidence, not an internal field. A non-zero count on the
first run is normal; it is the backlog the window is closing, not an error.

Invalid windows fail boot: every `RETENTION_*_DAYS` value must be a whole
number from 1 to 3650, and the unread notification window cannot be shorter
than the read window. A typo must not silently keep data forever or delete it
too early. Programmatic `windows` overrides (used by tests) go through the same
validation; they are rejected rather than clamped.

The code defaults to dry-run when `RETENTION_DRY_RUN` is unset; the shipped
`.env.example` also starts with `1`. Review the first Staging counts, then set
it to `0` explicitly to enable the scheduled prune. A production secret store
that omits the variable therefore cannot delete on the first boot; the enable
step is deliberate. `npm run retention -- --apply` is the explicit operator
override and deletes unless the environment explicitly forces dry-run with
`RETENTION_DRY_RUN=1`.

## What is intentionally not pruned

- **`Report.evidence` and `ModerationAction`** are the safety record. Hard
  deletion or anonymisation needs an explicit owner decision, a documented
  retention period and a legal review; no code change should do it silently.
- **`EmailSuppression`** is current state, not an event. Removing it would
  allow mail to an address that bounced or complained.
- **`EmailComplaint` and `EmailBounce`** belong to the 24-hour rate windows.
  The retention worker has no complaint or bounce class; each domain's
  acceptance suite proves old rows survive retention and are removed by its own
  prune (`pruneOldComplaints()` / `pruneOldBounces()`). A source guard also
  rejects direct `prisma.emailComplaint` access; the behavioural tests are the
  primary proof. Account erasure removes events for the **current** address
  only; events for an address the member previously changed away from age out
  at 30 days and need a support-assisted review for an explicit erasure.
- **`ModeratorAuthEvent`** has its own explicit `expiresAt` and prune. Two
  owners for the same evidence would make the audit trail ambiguous.
- **User soft-delete tombstones** are account erasure, not retention. The
  account-deletion path owns them; see `PRODUCTION_RESILIENCE.md` and the
  incident runbook.

## Backups and restore interaction

Backups are point-in-time artifacts, not a second retention policy. A backup
taken before a prune contains the rows that were later deleted, and a restore
rehydrates them; the next scheduled retention run prunes them again after the
window. This is intentional: a restore must not silently lose data that the
backup captured.

Consequences:

- A restore drill may boot the API and trigger one retention run. It does not
  change the evidence the drill checks: the manifest is compared immediately
  after restore, before the API starts, and the drill only asserts restored
  feed/login/chat. Old sessions and tokens disappearing afterwards is exactly
  the intended behavior.
- Retention never deletes backup archives. Local/offsite archive retention is
  `BACKUP_RETENTION_DAYS` and the `BACKUP_CLASS` units.
- For a legal hold, set `RETENTION_DRY_RUN=1` and export the relevant rows;
  do not edit backup archives or rewrite applied migrations. Record the hold
  and its end date in the incident log.
- Account erasure is still the soft-delete path; retention is not a GDPR
  erasure mechanism and does not remove `Report.evidence`.

## Verification

```bash
cd backend
npm run test:retention
npm run test:migrations
npm run test:migrations:db        # with BACKUP_ENCRYPTION_KEY_FILE
npm run test:backup
```

`test:retention` starts a disposable PostgreSQL on 127.0.0.1:55634, applies all
migrations and runs the suite. It covers:

- every class's exact cutoff boundary (equal keeps, 1 ms older deletes);
- dry-run counts equal a real run, with zero deletes;
- a real run, then a second run with zero rows (idempotence);
- two processes: the advisory-lock holder wins and the other reports
  `skipped=locked` with zero deletes; after release the next run deletes;
- `EmailComplaint` untouched by retention and still pruned by
  `pruneOldComplaints()`; `EmailBounce` is covered by `test:mail`;
- `Report` evidence, `EmailSuppression`, `ModeratorAuthEvent`, and
  PENDING/SENDING outbox rows untouched;
- `RETENTION_DRY_RUN=0` explicitly enables apply, `=1` dry-runs, unset defaults
  to dry-run, and an invalid value fails boot;
- every exact cutoff, including a `SENT` row without `sentAt` whose
  `createdAt` equals the cutoff and a recent fallback row;
- a forced database failure rolls back, leaves the daily timer unset, and the
  next unforced run retries;
- the operator `cli.ts --apply` path exits 0 and deletes when it owns the lock,
  while the same path exits 2 when another replica holds it;
- the no-override `--report` worker applies from `RETENTION_DRY_RUN=0` and keeps
  the row exactly on the cutoff.

The suite refuses to run unless the database name starts with
`tillsamanas_retention`; the container is removed on success and failure. The
migration gate then proves the new indexes apply to a restored backup with no
schema drift.
