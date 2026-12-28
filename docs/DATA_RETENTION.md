# Data retention and pruning policy

`src/services/retention.ts` is the single global prune for operational rows
that otherwise grow forever. It is deliberately narrow: safety evidence,
suppression state and moderator auth evidence have their own owners and are not
deleted here. Commands, dry-run rules and the operator procedure are in
[`RUNBOOK.md`](RUNBOOK.md#retention).

## Default matrix

| Data | Model | Window | Predicate | Owner |
| --- | --- | ---: | --- | --- |
| Refresh sessions | `Session` | 30 days (`RETENTION_SESSION_DAYS`) | `revokedAt < cutoff` **or** (`revokedAt IS NULL` and `expiresAt < cutoff`) | `retention.ts` |
| Auth tokens | `AuthToken` | 7 days (`RETENTION_AUTH_TOKEN_DAYS`) | `usedAt < cutoff` **or** (`usedAt IS NULL` and `expiresAt < cutoff`) | `retention.ts` |
| Read notifications | `Notification` | 90 days (`RETENTION_READ_NOTIFICATION_DAYS`) | `readAt IS NOT NULL AND readAt < cutoff` | `retention.ts` |
| Unread notifications | `Notification` | 365 days (`RETENTION_UNREAD_NOTIFICATION_DAYS`) | `readAt IS NULL AND createdAt < cutoff` | `retention.ts` |
| Sent email | `EmailOutbox` | 90 days (`RETENTION_SENT_EMAIL_DAYS`) | `status = SENT` and `sentAt < cutoff` (legacy `sentAt IS NULL` uses `createdAt`) | `retention.ts` |
| Failed email | `EmailOutbox` | 180 days (`RETENTION_FAILED_EMAIL_DAYS`) | `status = FAILED AND createdAt < cutoff` | `retention.ts` |
| Deleted event messages | `EventChatMessage` | 30 days (fixed) | `deletedAt < cutoff`; only the text is blanked, the placeholder row stays | `retention.ts` |
| Email complaints | `EmailComplaint` | 30 days | `createdAt < cutoff` | `pruneOldComplaints()` in `opsMonitor` |
| Email bounces | `EmailBounce` | 30 days | `createdAt < cutoff` | `pruneOldBounces()` in `opsMonitor` |
| Moderator auth events | `ModeratorAuthEvent` | 180 days | explicit `expiresAt`, fallback `createdAt` | `pruneModeratorAuthEvents()` |
| Legacy MFA rows | `MemberMfaChallenge`, `ModeratorMfaChallenge` | no new rows after MFA removal (2026-12-26) | not written or pruned by the app; account erasure removes the member rows | manual/operator cleanup |
| Known devices | `KnownDevice` | 365 days | `lastSeenAt < now - KNOWN_DEVICE_TTL_MS` | `pruneKnownDevices()` in `devices.ts` |
| Security events | `SecurityEvent` | 365 days | `createdAt < now - SECURITY_EVENT_RETENTION_MS` | `pruneSecurityEvents()` in `securityAudit.ts` |
| Email change requests | `EmailChangeRequest` | 1 hour, then 24-hour grace | `expiresAt < now - EMAIL_CHANGE_GRACE_MS` | `pruneEmailChangeRequests()` in `emailChange.ts` |
| Reports / evidence | `Report` | hold | never pruned here | safety owner (open decision) |
| Moderation actions | `ModerationAction` | hold | never pruned here | safety owner (open decision) |
| Suppression state | `EmailSuppression` | state | never pruned here | email operations |

The exact cutoff is kept: every predicate uses `lt cutoff`, so a row whose
timestamp equals the cutoff survives. A row is deleted only after it is
strictly older than its window.

`PENDING` and `SENDING` outbox rows are never pruned. A stuck row is an
incident for the outbox worker (`tillsamanas_email_outbox_failed` and the ops
alert), not something a retention job should hide. A `SENT` row without
`sentAt` is pruned only when `createdAt` is past the same window, so it cannot
become immortal.

`FAILED` is terminal only after `MAX_ATTEMPTS = 5`, and every transition to it
posts an ops alert. That alert is the triage trigger; 180 days is the outer
bound, not a substitute for reviewing failed mail. There is no per-row hold
field yet: for a specific investigation, set `RETENTION_DRY_RUN=1` or export the
row before the window closes.

### Why a recently revoked session survives an old expiry

A session can be revoked long before its expiry or expire while still active.
The predicate keeps a row whose revocation is inside the window even if
`expiresAt` is older. That preserves recent security evidence; the reverse
(recent expiry, old revocation) is deleted once the revocation itself is old.
The acceptance suite pins both directions.

## Scheduling and multi-replica safety

`startOpsMonitor()` runs in every API replica every five minutes. It calls
`runRetention()`, which:

1. skips unless 24 hours have passed in this process (`force` bypasses it for
   the CLI and tests);
2. opens one transaction and tries
   `pg_try_advisory_xact_lock(hashtext('tillsamanas:retention:v1')::bigint)`;
3. if another replica holds the lock, returns `skipped=locked` and deletes
   nothing; the lock is released on commit or rollback;
4. otherwise counts (dry-run) or deletes (apply) all classes in that one
   transaction, subject to a 120-second timeout.

The lock name is constant, so a rolling deploy with different `RETENTION_*`
values cannot run two deleters at once. Only a run that acquired the lock and
completed marks the daily interval; a failed or lock-skipped run does not, so
the next tick retries.

Cutoffs use each replica's process clock (`Date.now()`), not PostgreSQL
`now()`. The advisory lock serializes runs but does not correct clock skew:
every API host must run NTP, and a large skew shifts that replica's whole
window.

The transaction timeout is deliberate. If the dataset grows so a full delete
cannot finish in 120 seconds, plan partitioning or bounded batched deletes and
a longer maintenance window; do not simply raise the timeout.

## What is intentionally not pruned

- **`Report.evidence` and `ModerationAction`** are the safety record. Hard
  deletion or anonymisation needs an explicit owner decision, a documented
  retention period and legal review.
- **`EmailSuppression`** is current state, not an event. Removing it would allow
  mail to an address that bounced or complained.
- **`EmailComplaint` and `EmailBounce`** belong to the 24-hour rate windows.
  Each domain's acceptance suite proves old rows survive retention and are
  removed by its own prune.
- **`ModeratorAuthEvent`** has its own `expiresAt` and prune. Two owners for the
  same evidence would make the audit trail ambiguous.
- **User soft-delete tombstones** are account erasure, not retention. The
  account-deletion path owns them; see [`RUNBOOK.md`](RUNBOOK.md).

## Backups and restore interaction

Backups are point-in-time artifacts, not a second retention policy. A backup
taken before a prune contains the rows that were later deleted, and a restore
rehydrates them; the next scheduled retention run prunes them again after the
window. This is intentional: a restore must not silently lose data that the
backup captured.

- A restore drill may boot the API and trigger one retention run. The manifest
  is compared immediately after restore, before the API starts; the drill only
  asserts restored feed/login/chat. Old sessions and tokens disappearing
  afterwards is the intended behavior.
- Retention never deletes backup archives. Archive retention is
  `BACKUP_RETENTION_DAYS` and the `BACKUP_CLASS` units.
- For a legal hold, set `RETENTION_DRY_RUN=1` and export the relevant rows; do
  not edit backup archives or rewrite applied migrations. Record the hold and
  its end date in the incident log.
- Account erasure is still the soft-delete path; retention is not a GDPR
  erasure mechanism and does not remove `Report.evidence`.

## Verification

The retention suite starts a disposable PostgreSQL and covers every cutoff,
dry-run behavior, lock contention, exclusions and the CLI. Run it from the
backend root with `npm run test:retention`; the command belongs to the test
suite, not to the prune procedure. The operator commands are in
[`RUNBOOK.md`](RUNBOOK.md#retention).
