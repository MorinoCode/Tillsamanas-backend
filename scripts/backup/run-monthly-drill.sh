#!/usr/bin/env bash
# Monthly automated restore drill. Selects the newest encrypted backup, restores
# it into the separately configured disposable database, and alerts operations
# if the drill cannot run or fails its integrity checks.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=alert-webhook.sh
source "$ROOT/scripts/backup/alert-webhook.sh"

BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
LATEST=""
if [[ -d "$BACKUP_DIR" ]]; then
  LATEST="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'tillsamanas-*.dump.enc' \
    -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -1 | cut -d' ' -f2- || true)"
fi

if [[ -z "$LATEST" || ! -f "$LATEST" ]]; then
  send_ops_alert \
    "Restore drill could not start" \
    "No encrypted backup found in $BACKUP_DIR. RPO cannot be verified."
  exit 1
fi

if [[ -z "${RESTORE_DATABASE_URL:-}" || -z "${BACKUP_ENCRYPTION_KEY_FILE:-}" ]]; then
  send_ops_alert \
    "Restore drill is not configured" \
    "RESTORE_DATABASE_URL and BACKUP_ENCRYPTION_KEY_FILE must be set for the monthly drill. Latest backup: $(basename "$LATEST")."
  exit 1
fi

# A preflight integrity failure exits before restore-drill.sh writes a report.
# Say so explicitly, otherwise the alert sends an operator looking for a file
# that does not exist.
MARKER="$(mktemp "${TMPDIR:-/tmp}/tillsamanas-drill-marker.XXXXXX")"
trap 'rm -f "$MARKER"' EXIT
if ! bash "$ROOT/scripts/backup/restore-drill.sh" "$LATEST"; then
  REPORT_DIR="${RESTORE_REPORT_DIR:-$ROOT/backups}"
  if find "$REPORT_DIR" -maxdepth 1 -type f -name 'restore-drill-*.txt' \
    -newer "$MARKER" -print -quit 2>/dev/null | grep -q .; then
    DETAIL="Inspect the newest drill report and rerun before relying on this backup."
  else
    DETAIL="The drill failed before producing a report: the backup did not pass the checksum/HMAC/uploads preflight. Inspect or replace the backup."
  fi
  send_ops_alert \
    "Restore drill FAILED" \
    "The monthly restore drill failed for $(basename "$LATEST"). $DETAIL"
  exit 1
fi

echo "[drill] monthly automated drill passed for $(basename "$LATEST")"
# Ping only after a real PASS; a failed drill must leave the switch silent.
bash "$ROOT/scripts/backup/heartbeat.sh"
