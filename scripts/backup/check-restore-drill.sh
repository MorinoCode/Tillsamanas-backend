#!/usr/bin/env bash
# Daily freshness gate for the backup/restore process. A monthly drill that was
# never installed, or quietly stopped running, must page a human instead of
# looking healthy in a dashboard.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=alert-webhook.sh
source "$ROOT/scripts/backup/alert-webhook.sh"

REPORT_DIR="${RESTORE_REPORT_DIR:-$ROOT/backups}"
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
MAX_DRILL_DAYS="${RESTORE_DRILL_MAX_AGE_DAYS:-35}"
MAX_BACKUP_MINUTES="${BACKUP_MAX_AGE_MINUTES:-15}"
OFFSITE_REQUIRED="${OFFSITE_REQUIRED:-0}"
OFFSITE_MAX_AGE_MINUTES="${OFFSITE_MAX_AGE_MINUTES:-$MAX_BACKUP_MINUTES}"
NOW="$(date +%s)"
ISSUES=()

if [[ ! "$MAX_DRILL_DAYS" =~ ^[0-9]+$ || ! "$MAX_BACKUP_MINUTES" =~ ^[0-9]+$ || ! "$OFFSITE_MAX_AGE_MINUTES" =~ ^[0-9]+$ ]]; then
  send_ops_alert "Restore freshness check misconfigured" \
    "RESTORE_DRILL_MAX_AGE_DAYS, BACKUP_MAX_AGE_MINUTES and OFFSITE_MAX_AGE_MINUTES must be non-negative integers."
  exit 1
fi

LATEST_REPORT=""
if [[ -d "$REPORT_DIR" ]]; then
  LATEST_REPORT="$(find "$REPORT_DIR" -maxdepth 1 -type f -name 'restore-drill-*.txt' \
    -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -1 | cut -d' ' -f2- || true)"
fi

if [[ -z "$LATEST_REPORT" || ! -f "$LATEST_REPORT" ]]; then
  ISSUES+=("No restore-drill report exists in $REPORT_DIR.")
else
  AGE_SECONDS=$((NOW - $(stat -c %Y "$LATEST_REPORT")))
  AGE_DAYS=$((AGE_SECONDS / 86400))
  if [[ "$AGE_SECONDS" -gt $((MAX_DRILL_DAYS * 86400)) ]]; then
    ISSUES+=("Restore drill report is ${AGE_DAYS} days old (limit ${MAX_DRILL_DAYS}): $LATEST_REPORT")
  fi
  if ! grep -q '^RESULT=PASS$' "$LATEST_REPORT"; then
    ISSUES+=("Newest restore drill did not pass: $LATEST_REPORT")
  fi
fi

LATEST_BACKUP=""
if [[ -d "$BACKUP_DIR" ]]; then
  LATEST_BACKUP="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'tillsamanas-*.dump.enc' \
    -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -1 | cut -d' ' -f2- || true)"
fi

if [[ -z "$LATEST_BACKUP" || ! -f "$LATEST_BACKUP" ]]; then
  ISSUES+=("No encrypted database backup exists in $BACKUP_DIR.")
else
  BACKUP_AGE_MINUTES=$(((NOW - $(stat -c %Y "$LATEST_BACKUP")) / 60))
  if [[ "$BACKUP_AGE_MINUTES" -gt "$MAX_BACKUP_MINUTES" ]]; then
    ISSUES+=("Newest backup is ${BACKUP_AGE_MINUTES} minutes old (limit ${MAX_BACKUP_MINUTES}): $LATEST_BACKUP")
  fi
  if [[ ! -s "$LATEST_BACKUP" ]]; then
    ISSUES+=("Newest backup is zero bytes: $LATEST_BACKUP")
  fi
  # A dump alone is not a restorable artifact. A failed offsite upload or a
  # half-copied directory can leave the dump present while its checksum, HMAC,
  # manifest or uploads sidecars are missing; the monthly drill would be the
  # first thing to notice. Check the complete set here, every day.
  UPLOADS_BASE="${LATEST_BACKUP%.enc}.uploads.tar.gz.enc"
  MISSING_SIDECARS=()
  [[ -s "$UPLOADS_BASE" ]] || MISSING_SIDECARS+=("$(basename "$UPLOADS_BASE")")
  for suffix in .sha256 .hmac .manifest .manifest.hmac; do
    [[ -s "$LATEST_BACKUP$suffix" ]] || MISSING_SIDECARS+=("$(basename "$LATEST_BACKUP$suffix")")
    [[ -s "$UPLOADS_BASE$suffix" ]] || MISSING_SIDECARS+=("$(basename "$UPLOADS_BASE$suffix")")
  done
  if [[ "${#MISSING_SIDECARS[@]}" -gt 0 ]]; then
    ISSUES+=("Newest backup is incomplete; missing: ${MISSING_SIDECARS[*]}")
  fi
fi

if [[ "$OFFSITE_REQUIRED" == "1" || -n "${BACKUP_S3_URI:-}" ]]; then
  if [[ -z "${BACKUP_S3_URI:-}" ]]; then
    ISSUES+=("OFFSITE_REQUIRED=1 but BACKUP_S3_URI is not configured.")
  elif ! command -v aws >/dev/null 2>&1; then
    ISSUES+=("BACKUP_S3_URI is configured but the aws CLI is not installed.")
  else
    OFFSITE_LIST="$(aws s3 ls "${BACKUP_S3_URI%/}/" 2>/dev/null || true)"
    OFFSITE_LINE="$(printf '%s\n' "$OFFSITE_LIST" \
      | awk '$4 ~ /^tillsamanas-.*\.dump\.enc$/ {print $1"|"$2"|"$3"|"$4}' \
      | sort | tail -1 || true)"
    if [[ -z "$OFFSITE_LINE" ]]; then
      ISSUES+=("No encrypted backup is visible at $BACKUP_S3_URI.")
    else
      OFFSITE_DATE="${OFFSITE_LINE%%|*}"
      OFFSITE_REST="${OFFSITE_LINE#*|}"
      OFFSITE_TIME="${OFFSITE_REST%%|*}"
      OFFSITE_REST="${OFFSITE_REST#*|}"
      OFFSITE_SIZE="${OFFSITE_REST%%|*}"
      OFFSITE_NAME="${OFFSITE_REST#*|}"
      if [[ "$OFFSITE_SIZE" -le 0 ]]; then
        ISSUES+=("Newest off-host backup is zero bytes: $OFFSITE_NAME")
      fi
      OFFSITE_UPLOADS="${OFFSITE_NAME%.enc}.uploads.tar.gz.enc"
      MISSING_OFFSITE=()
      for base in "$OFFSITE_NAME" "$OFFSITE_UPLOADS"; do
        object="$(basename "$base")"
        printf '%s\n' "$OFFSITE_LIST" | awk -v name="$object" '$4 == name { found = 1 } END { exit !found }' \
          || MISSING_OFFSITE+=("$object")
        for suffix in .sha256 .hmac .manifest .manifest.hmac; do
          object="$(basename "$base$suffix")"
          printf '%s\n' "$OFFSITE_LIST" | awk -v name="$object" '$4 == name { found = 1 } END { exit !found }' \
            || MISSING_OFFSITE+=("$object")
        done
      done
      if [[ "${#MISSING_OFFSITE[@]}" -gt 0 ]]; then
        ISSUES+=("Newest off-host backup is incomplete; missing: ${MISSING_OFFSITE[*]}")
      fi
      if OFFSITE_EPOCH="$(date -u -d "$OFFSITE_DATE $OFFSITE_TIME" +%s 2>/dev/null)"; then
        OFFSITE_AGE_MINUTES=$(((NOW - OFFSITE_EPOCH) / 60))
        if [[ "$OFFSITE_AGE_MINUTES" -gt "$OFFSITE_MAX_AGE_MINUTES" ]]; then
          ISSUES+=("Newest off-host backup is ${OFFSITE_AGE_MINUTES} minutes old (limit ${OFFSITE_MAX_AGE_MINUTES}): $OFFSITE_NAME")
        fi
      else
        ISSUES+=("Could not parse the off-host backup timestamp: $OFFSITE_LINE")
      fi
    fi
  fi
fi

if [[ "${#ISSUES[@]}" -gt 0 ]]; then
  send_ops_alert "Backup/restore freshness check FAILED" "$(printf '%s\n' "${ISSUES[@]}")"
  exit 1
fi

echo "[drill-check] restore drill and backup are fresh"
# A freshness check that stopped running is itself an outage; ping only after
# every freshness assertion passed.
bash "$ROOT/scripts/backup/heartbeat.sh"
