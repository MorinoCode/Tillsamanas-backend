# Operations runbook

This is the single operational runbook: backup, restore, retention and the
incident response sequence. Scenario-specific playbooks stay in
[`INCIDENT_RESPONSE.md`](INCIDENT_RESPONSE.md); policy targets, alerts and
metrics stay in [`PRODUCTION_RESILIENCE.md`](PRODUCTION_RESILIENCE.md).

All commands run from the backend repository root unless a step says otherwise.

## Backup

The key is a file outside the repository. The backup script uses one PostgreSQL
snapshot for the dump and the manifest, verifies the archive, encrypts it with
AES-256-CBC/PBKDF2, writes SHA-256 and HMAC sidecars, archives uploads and prunes
old local archives.

```bash
BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/tillsamanas-backup-key \
DATABASE_URL='postgresql://user:pass@host:5432/tillsamanas' \
BACKUP_DIR=/srv/tillsamanas/backups \
bash scripts/backup/backup-db.sh
```

- Set `BACKUP_S3_URI` to upload off-host; the systemd units require it with
  `BACKUP_REQUIRE_OFFSITE=1`.
- Set `UPLOADS_DIR` when uploads are on a mounted volume; the units set
  `UPLOADS_REQUIRED=1`.
- The schedule is enforced by the units in `scripts/backup/`:
  `tillsamanas-backup-frequent.timer` (every 15 minutes),
  `tillsamanas-backup.timer` (nightly), `tillsamanas-restore-drill.timer`
  (monthly) and `tillsamanas-restore-drill-check.timer` (every 5 minutes).
- Install the units under `/etc/systemd/system/`, put the environment in
  `/etc/tillsamanas/backup.env` and `/etc/tillsamanas/restore-drill.env`, then:

```bash
systemctl daemon-reload
systemctl enable --now tillsamanas-backup-frequent.timer tillsamanas-backup.timer \
  tillsamanas-restore-drill.timer tillsamanas-restore-drill-check.timer
systemctl list-timers 'tillsamanas-*'
```

Check the first runs:

```bash
systemctl status tillsamanas-backup-frequent.service
journalctl -u tillsamanas-backup-frequent.service
journalctl -u tillsamanas-restore-drill.service
```

## Restore

Never restore over `DATABASE_URL`. The drill restores into a disposable
database, verifies the artifacts before dropping the schema, and prints
`RESULT=PASS` only when the restored manifest, row counts, evidence shape,
sessions and uploads all match the backup manifest.

```bash
RESTORE_DATABASE_URL='postgresql://user:pass@host:5432/tillsamanas_restore_drill' \
RESTORE_DRILL_CONFIRM=YES \
BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/tillsamanas-backup-key \
BACKUP_DIR=/srv/tillsamanas/backups \
bash scripts/backup/restore-drill.sh "$BACKUP_DIR/tillsamanas-<stamp>.dump.enc"
```

- The target needs the `pg_trgm` extension; the drill installs it.
- Override `UPLOADS_BACKUP` when the uploads archive is not the default sidecar.
- The script refuses to run if `RESTORE_DATABASE_URL` equals `DATABASE_URL`.

Verify after a restore:

1. The report ends with `RESULT=PASS`, the script exits `0`, and the last stdout
   line is `[drill] result: PASS; report: <path>` (no integrity or manifest
   error).
2. `bash scripts/backup/check-restore-drill.sh` reports the newest drill as
   fresh; the timer runs it every five minutes. A missing or failed report
   alerts `OPS_ALERT_WEBHOOK_URL`. On a checkout with no previous drill, a
   non-zero exit means “no drill yet”, not a failed restore. Tell the cases
   apart by inspecting the newest report file:

```bash
REPORT_DIR="${RESTORE_REPORT_DIR:-backups}"
REPORT=$(ls -1t "$REPORT_DIR"/restore-drill-*.txt 2>/dev/null | head -1)
printf '%s\n' "${REPORT:-no drill report yet}"
[ -n "$REPORT" ] && tail -5 "$REPORT"
```

   The check prints `No restore-drill report exists in <dir>.` when no drill has
   run, and `Newest restore drill did not pass: <file>` when a report exists but
   lacks `RESULT=PASS`. No report means no drill yet; a report without
   `RESULT=PASS` is a failed restore and must be treated as one. A fresh report
   can still fail the check for backup freshness or completeness: read
   `Newest backup is N minutes old (limit 15): <file>`,
   `Newest backup is incomplete; missing: <files>` or
   `No encrypted database backup exists in <dir>.` as a backup problem, not a
   failed restore. Override `RESTORE_REPORT_DIR` only when reports are stored
   outside `backups/`.
3. Boot the API against the restored database and check liveness, readiness and
   one authenticated flow:

```bash
curl -fsS http://127.0.0.1:4000/api/health
curl -fsS http://127.0.0.1:4000/api/ready
```

4. For a full clean-environment rehearsal (fresh volume, recorded image,
   login/feed/chat):

```bash
BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/tillsamanas-backup-key \
  bash scripts/dr/rehearse-local.sh
```

5. After a migration, prove the schema gate against restored data:

```bash
bash scripts/ci/migrate-from-snapshot.sh
```

Run the monthly, automated path with `bash scripts/backup/run-monthly-drill.sh`
(it needs `RESTORE_DATABASE_URL` and `BACKUP_ENCRYPTION_KEY_FILE`). The offline
guards are `npm run test:dr` and `npm run test:backup`.

Backup-key rotation: new backups always use `BACKUP_ENCRYPTION_KEY_FILE`; the
old key is decrypt-only via `BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS` for 35 days,
then removed. `bash scripts/backup/test-key-rotation.sh` proves the fallback and
the fail-closed behavior.

## Retention

`src/services/retention.ts` prunes operational rows under one advisory lock.
The window matrix, predicates, owners and reasons not to prune live in
[`DATA_RETENTION.md`](DATA_RETENTION.md#default-matrix); that is the only place
that enumerates the windows.

Commands:

```bash
npm run retention                  # dry-run, counts only
npm run retention -- --apply       # apply the configured windows
RETENTION_DRY_RUN=1 npm run retention -- --apply   # force dry-run (legal hold)
```

The scheduled worker also defaults to dry-run when `RETENTION_DRY_RUN` is
unset. Set `RETENTION_DRY_RUN=0` explicitly to enable the scheduled prune.
Record the JSON report (`startedAt`, `counts`, `total`) with the operation.
Retention never deletes backup archives; a restore rehydrates rows that a later
retention run prunes again.

## Incident response sequence

IDENTITY: the incident commander owns severity, timeline and destructive
approvals. The safety owner owns member-safety decisions; the security lead owns
containment and secret rotation; the DPO/legal owns the 72-hour assessment.
Named people and phone numbers live in the secret manager, not in this repo.
Two responders must approve destructive actions.

1. **Declare and assign.** Open the incident record with the detection time in
   UTC, source, commander and severity. The GDPR clock starts at awareness.
2. **Freeze changes.** Stop deploys, image promotion and `prisma migrate
   deploy`. Do not migrate to “fix” an incident before the database is preserved.
3. **Preserve evidence before changing state.** Copy logs; export sessions,
   auth tokens, moderator sessions and moderator auth events. Take an encrypted
   snapshot outside the normal rotation:

```bash
BACKUP_DIR=/secure/incident-<id> \
BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/tillsamanas-backup-key \
bash scripts/backup/backup-db.sh
```

Never run `docker compose down -v` against production.

4. **Scope the blast radius.** Account or secret, time window, data classes and
   approximate number of people. Record what is still unknown.
5. **Contain, then eradicate.** Revoking sessions and rotating secrets is
   reversible; deleting rows or backups is not.
6. **Keep one UTC timeline.** Every action gets a timestamp, actor and evidence
   link. Append corrections; do not rewrite history.
7. **Recover and verify.** Restore with the [restore step](#restore). For the
   incident snapshot, use `BACKUP_DIR=/secure/incident-<id>` and pass
   `$BACKUP_DIR/<archive>` to the restore script. Then run:

```bash
bash scripts/ci/migrate-from-snapshot.sh
BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/tillsamanas-backup-key \
  bash scripts/dr/rehearse-local.sh
bash scripts/ci/run.sh verify   # when the deployable artifact is in scope
```

Close only when the old credential is proven rejected by a real request, a new
backup exists and its restore passed, `migrate status` is clean, communication
is sent or declined, and the DPO decision and postmortem owner are recorded.

Use [`INCIDENT_RESPONSE.md`](INCIDENT_RESPONSE.md) for the scenario playbooks:
member account takeover, moderator compromise, application secret leak, backup
key leak and GDPR breach. Those sections are specific to each scenario; the
common sequence above is the only copy.
