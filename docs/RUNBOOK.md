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
  `scripts/ops/tillsamanas-endpoint-check.timer` runs the public uptime and
  certificate check every 5 minutes.
- Install the units under `/etc/systemd/system/`, put the environment in
  `/etc/tillsamanas/backup.env` and `/etc/tillsamanas/restore-drill.env`, and
  put `ENDPOINT_URLS` (or `PUBLIC_WEB_URL`/`PUBLIC_API_URL`) plus
  `OPS_ALERT_WEBHOOK_URL` in `/etc/tillsamanas/endpoint.env`, then:

Make the scripts executable when the checkout did not preserve the mode:
`chmod +x scripts/backup/*.sh scripts/ops/*.sh`.

```bash
systemctl daemon-reload
systemctl enable --now tillsamanas-backup-frequent.timer tillsamanas-backup.timer \
  tillsamanas-restore-drill.timer tillsamanas-restore-drill-check.timer \
  tillsamanas-endpoint-check.timer
systemctl list-timers 'tillsamanas-*'
```

Check the first runs:

```bash
systemctl status tillsamanas-backup-frequent.service
journalctl -u tillsamanas-backup-frequent.service
journalctl -u tillsamanas-restore-drill.service
```

## Prove operations

Documentation cannot show that a timer is enabled or that an alert reached a
human. `scripts/ops/verify-operations.sh` asks the host and writes one report:

```bash
OPS_ALERT_WEBHOOK_URL='https://...' \
ENDPOINT_URLS='https://tillsamanas.se https://api.tillsamanas.se/api/ready' \
bash /opt/tillsamanas/backend/scripts/ops/verify-operations.sh
```

It checks every timer (`is-enabled`, `is-active`, next and last run), runs the
freshness gate, requires a recent restore report with `RESULT=PASS`, checks the
public URLs and certificate expiry, and sends one clearly labelled test alert.
The report goes to `backups/ops/ops-proof-<stamp>.md` and ends with
`RESULT=PASS` only when every row passed; keep it with the release record.

`scripts/ops/check-endpoints.sh` is the uptime and certificate half, and
`tillsamanas-endpoint-check.timer` runs it every five minutes. It fails when a
public URL does not answer 2xx or a certificate expires within
`CERT_MIN_DAYS` (default 21), and alerts through the same webhook.

A proof report and a restore report answer different questions: the proof
shows the timers and alerts are real, the `restore-drill-*.txt` report shows
the artifact restored. Keep one of each with the release.

## Restore

Never restore over `DATABASE_URL`. The drill restores into a disposable
database, verifies the artifacts before dropping the schema, and writes
`RESULT=PASS` to its report only when the restored manifest, row counts,
evidence shape, sessions and uploads all match the backup manifest.

```bash
export BACKUP_DIR=/srv/tillsamanas/backups   # same directory as the backup step
ARCHIVE="$BACKUP_DIR/tillsamanas-<stamp>.dump.enc"

RESTORE_DATABASE_URL='postgresql://user:pass@host:5432/tillsamanas_restore_drill' \
RESTORE_DRILL_CONFIRM=YES \
BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/tillsamanas-backup-key \
bash scripts/backup/restore-drill.sh "$ARCHIVE"
```

- The target needs the `pg_trgm` extension; the drill installs it.
- Override `UPLOADS_BACKUP` when the uploads archive is not the default sidecar.
- The script refuses to run if `RESTORE_DATABASE_URL` equals `DATABASE_URL`.

Verify after a restore:

1. The report ends with `RESULT=PASS`, the script exits `0`, and the last stdout
   line is `[drill] result: PASS; report: <path>` (no integrity or manifest
   error). This final line is not `RESULT=PASS`; PASS is in the report file.
2. `bash scripts/backup/check-restore-drill.sh` reports the newest drill as
   fresh; the timer runs it every five minutes. The restore block exports
   `BACKUP_DIR`, so the check uses the same backup directory; keep the same
   shell. Three cases to tell apart: no report, a report without PASS, and a
   PASS report with a stale or incomplete backup. Read every line after the common
   `[ops][ALERT] Backup/restore freshness check FAILED` header; it prints one
   line per failed condition to stderr:

   - **No drill has run yet.** Exact line:
     `No restore-drill report exists in <REPORT_DIR>.`
     Inspect `$REPORT_DIR` (default `$PWD/backups`) and run
     `ls -1t "$REPORT_DIR"/restore-drill-*.txt 2>/dev/null | head -1`.
     No file means no drill yet; this is not a failed restore.
   - **A report exists but it did not pass.** Exact line:
     `Newest restore drill did not pass: <report-file>`
     Inspect that report with `tail -5 <report-file>`; it has no
     `RESULT=PASS` line. Treat this as a failed restore.
   - **The report passed but the backup is stale, missing or incomplete.**
     Exact lines: `Newest backup is N minutes old (limit 15): <backup-file>`,
     `Newest backup is incomplete; missing: <files>` or
     `No encrypted database backup exists in <BACKUP_DIR>.`
     Inspect `$BACKUP_DIR` (the same directory used by the backup command)
     and the `.sha256`, `.hmac`, `.manifest`, `.manifest.hmac` and uploads
     sidecars next to the newest `tillsamanas-*.dump.enc`. This is a backup
     problem, not a drill-report failure.

   Tell a fresh checkout apart from a failed restore this way: no report file
   means no drill yet; a report without `RESULT=PASS` means the restore failed;
   a PASS report plus a stale or incomplete backup means a backup problem. The
   command below honors `RESTORE_REPORT_DIR` exactly as the checker does:

```bash
REPORT_DIR="${RESTORE_REPORT_DIR:-$PWD/backups}"
REPORT=$(ls -1t "$REPORT_DIR"/restore-drill-*.txt 2>/dev/null | head -1)
printf '%s\n' "${REPORT:-no drill report yet}"
[ -n "$REPORT" ] && tail -5 "$REPORT"
```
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

Run the monthly, automated path with this environment (the `restore-drill`
unit reads the same values from `/etc/tillsamanas/restore-drill.env`):

```bash
BACKUP_DIR=/srv/tillsamanas/backups \
RESTORE_DATABASE_URL='postgresql://user:pass@host:5432/tillsamanas_restore_drill' \
RESTORE_DRILL_CONFIRM=YES \
BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/tillsamanas-backup-key \
bash scripts/backup/run-monthly-drill.sh
```

The offline guards are `npm run test:dr` and `npm run test:backup`.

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
7. **Recover and verify.** Restore with the [restore step](#restore), which
   names both the backup and restore commands. For the incident snapshot, set
   `BACKUP_DIR=/secure/incident-<id>` and use
   `ARCHIVE="$BACKUP_DIR/<archive>"` in that block. Then run:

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
