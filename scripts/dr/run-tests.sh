#!/usr/bin/env bash
# `npm run test:dr`: the Phase 4 gates in one entry point.
#
# The heartbeat and key-rotation tests need no database and always run. The
# rehearsal needs the two things a real restore needs — an encrypted backup and
# its key. When both exist the rehearsal is mandatory; when the checkout has no
# backup (clean CI) it is skipped with an explicit label so it can never be
# mistaken for a passing restore. DR_REQUIRE=1 turns "no backup/key" into a
# failure instead of a skip.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
LATEST_BACKUP="$(ls -1t "$BACKUP_DIR"/*.dump.enc 2>/dev/null | head -1 || true)"

echo "[dr] heartbeat tests"
node --test "$ROOT/scripts/backup/test-heartbeat.mjs"

echo "[dr] backup key rotation tests"
bash "$ROOT/scripts/backup/test-key-rotation.sh"

RAN_REHEARSAL=0
REASON="no encrypted backup"
if [[ -n "$LATEST_BACKUP" && -n "${BACKUP_ENCRYPTION_KEY_FILE:-}" && ! -r "${BACKUP_ENCRYPTION_KEY_FILE:-}" ]]; then
  # The operator intended a drill but the key path is wrong or unreadable.
  # That is an error, not a skip: a typo must never look like "nothing to do".
  echo "[dr] ERROR: backup exists but BACKUP_ENCRYPTION_KEY_FILE is not readable: ${BACKUP_ENCRYPTION_KEY_FILE}" >&2
  exit 1
elif [[ -n "$LATEST_BACKUP" && -n "${BACKUP_ENCRYPTION_KEY_FILE:-}" ]]; then
  echo "[dr] local rehearsal against $(basename "$LATEST_BACKUP")"
  BACKUP_FILE="$LATEST_BACKUP" bash "$ROOT/scripts/dr/rehearse-local.sh"
  RAN_REHEARSAL=1
elif [[ "${DR_REQUIRE:-0}" == "1" ]]; then
  echo "[dr] ERROR: DR_REQUIRE=1 but no encrypted backup and readable BACKUP_ENCRYPTION_KEY_FILE are available" >&2
  exit 1
else
  if [[ -n "$LATEST_BACKUP" ]]; then
    REASON="backup exists but BACKUP_ENCRYPTION_KEY_FILE is not set"
  fi
  echo "[dr] DR_REHEARSAL=SKIP reason=$REASON (not restore evidence; run it before relying on a backup)"
fi

if [[ "$RAN_REHEARSAL" == "1" ]]; then
  echo "RESULT=PASS"
else
  echo "RESULT=SKIP reason=$REASON"
fi
