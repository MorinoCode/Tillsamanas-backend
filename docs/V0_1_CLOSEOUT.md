# Tillsamanas v0.1 — Closeout / Rollback Runbook

> Historical note (2026-12-14): the pre-Git snapshot, freeze and witness scripts
> were removed from the workspace. The `scripts/local-snapshot.sh` and
> `scripts/check-snapshot-freeze.mjs` steps below are historical. The sealed
> archives under `snapshots/` remain.

Run from the repo root in Git Bash. Git is deferred; the frozen archive and
`EXECUTION_LOG.md` are the rollback record. No data-restore, RTO, or RPO claim.
The restore target is the sealed
`snapshots/tillsamanas-20261211T020500Z-v0.1-final.tar.gz`; its revision, counts,
hashes and tree are read from `snapshots/README.md` and `snapshots/release-facts.json`.

## 1 — Preflight and closeout gate

Docker Desktop must run; keep the backup key outside the repo.

```bash
export BACKUP_ENCRYPTION_KEY_FILE=/absolute/path/to/readable-key
docker info >/dev/null
bash backend/scripts/ci/run.sh down
test -z "$(docker ps -aq --filter label=com.docker.compose.project=tillsamanas-ci)"
test -z "$(docker volume ls -q --filter label=com.docker.compose.project=tillsamanas-ci)"
```

`run.log` is append-only: preserve and truncate it before the gate.

```bash
test -f .ci/logs/run.log && cp .ci/logs/run.log .ci/logs/run.pre-closeout.log
: > .ci/logs/run.log
set +e
CI_FULL=1 DR_REQUIRE=1 CI_LOG=1 bash backend/scripts/ci/run.sh all
all_rc=$?
set -e
test "$all_rc" -eq 0
grep -c '^\[ci\] verify: ' .ci/logs/run.log   # 10
test "$(grep -c 'RESULT=SKIP' .ci/logs/run.log)" -eq 0
grep -q '\[ci\] all checks passed' .ci/logs/run.log
test -f .ci/logs/verify-local-all.log
```

Expected: `all_rc=0`, exactly `10`, zero skips, completion marker, local log.
No `CI_FULL=0`, `PREFLIGHT_SKIP_ASSETS=1`, or `RESULT=SKIP` is closeout evidence.

## 2 — Leftover triage

```bash
docker ps -a --filter label=com.docker.compose.project=tillsamanas-ci
docker volume ls --filter label=com.docker.compose.project=tillsamanas-ci
docker compose --project-name tillsamanas-ci --env-file backend/.env.ci logs --tail=100
```

Expected: none. If anything remains, keep the output, run
`bash backend/scripts/ci/run.sh down`, recheck. Never delete a volume by name
before identifying it; the label is the boundary.

## 3 — Snapshot before a closeout edit

```bash
bash scripts/local-snapshot.sh
```

This creates a separate timestamped archive; never overwrite the witness.

## 4 — Rollback: restore the current archive outside the repo

```bash
ARCHIVE="snapshots/tillsamanas-20261211T020500Z-v0.1-final.tar.gz"
BASE="${ARCHIVE%.tar.gz}"
test -f "$ARCHIVE"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-restore.XXXXXX")"
tar -xzf "$ARCHIVE" -C "$tmp"
mkdir -p "$tmp/snapshots"
cp "$ARCHIVE" "$BASE.sha256" "$BASE.tree" snapshots/README.md \
  snapshots/release-facts.json snapshots/release-facts.json.sha256 \
  snapshots/gate-tree-c852.tar.gz snapshots/gate-tree-c852.sha256 snapshots/gate-tree-c852.tree \
  snapshots/final-docs-only-157.tar.gz snapshots/final-docs-only-157.sha256 snapshots/final-docs-only-157.tree \
  "$tmp/snapshots/"
(cd "$tmp/backend" && npm ci)
(cd "$tmp/website" && npm ci)
(cd "$tmp/backend" && npm run build && npm run test:typecheck)
(cd "$tmp/website" && npm run lint && npx tsc --noEmit --incremental false)
(cd "$tmp" && FREEZE_CHECK_MODE=final node scripts/check-snapshot-freeze.mjs "snapshots/$(basename "$ARCHIVE")")
```

Both installs precede backend typecheck because it includes `website/lib`.
`--incremental false` prevents tsc rewriting the archived `tsconfig.tsbuildinfo`.

Expected: `backend/dist/server.js` exists; lint prints `✔ No ESLint warnings or
errors`; checker prints `PARITY OK ...` matching `snapshots/README.md`. This is
archive parity inside temp, **not live-tree parity**. Production `next build`
was **not run** (no runtime `.env` in the archive); do not claim it. On any
nonzero command, stop and keep the temp tree.

## 5 — Cleanup and closeout checks

```bash
find "$tmp" \( -name .env -o -name '*.key' \) -print
case "$tmp" in
  */tillsamanas-restore.*) rm -rf "$tmp" ;;
  *) echo "refusing cleanup: unexpected temp path" >&2; exit 1 ;;
esac
test ! -e "$tmp"
test -z "$(find . -maxdepth 1 \( -name 'tillsamanas-restore.*' -o -name '.tmp-*' \) -print)"
test -z "$(docker ps -aq --filter label=com.docker.compose.project=tillsamanas-ci)"
test -z "$(docker volume ls -q --filter label=com.docker.compose.project=tillsamanas-ci)"
```

All six must pass: no env/key output, guarded removal, no temp path, no root
leftover, zero CI containers, zero CI volumes. Recorded fail-closed controls
and their full outputs are in the P2.2 section of `EXECUTION_LOG.md`.
