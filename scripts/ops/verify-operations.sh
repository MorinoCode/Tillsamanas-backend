#!/usr/bin/env bash
# Operations proof: ask the host what is actually installed and running, then
# write one report an auditor can read.
#
# Documentation cannot show that a timer was enabled, that an alert reached the
# webhook, or that the newest restore drill passed. This script checks those
# facts on the host that runs them and records the result. It is deliberately
# read-only: it sends one clearly labelled test alert and writes one report.
#
# Usage:
#   bash scripts/ops/verify-operations.sh
#
# Environment:
#   OPS_REPORT_DIR        report directory (default: backups/ops)
#   OPS_TIMER_UNITS       timer units to prove (default: the five shipped units)
#   RESTORE_REPORT_DIR    where restore drill reports live (default: backups)
#   RESTORE_DRILL_MAX_AGE_DAYS, BACKUP_MAX_AGE_MINUTES   passed to the freshness gate
#   SYSTEMCTL             systemctl binary (default: systemctl; tests inject a stub)
#   OPS_ALERT_WEBHOOK_URL the real webhook. A proof without it cannot pass.
#   ENDPOINT_URLS, CERT_MIN_DAYS, PUBLIC_*   passed to check-endpoints.sh
#
# Exit 0 = every row passed and the report ends with RESULT=PASS.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=../backup/alert-webhook.sh
source "$ROOT/scripts/backup/alert-webhook.sh"

# SYSTEMCTL is a command prefix, not a path: the default is `systemctl`, and
# the offline test injects `bash <stub>` so it can prove the failure rows
# without a real systemd host. Split on whitespace without globbing; the value
# comes from the operator, never from user input.
read -r -a SYSTEMCTL_CMD <<< "${SYSTEMCTL:-systemctl}"
REPORT_DIR="${OPS_REPORT_DIR:-$ROOT/backups/ops}"
RESTORE_REPORT_DIR="${RESTORE_REPORT_DIR:-$ROOT/backups}"
MAX_DRILL_DAYS="${RESTORE_DRILL_MAX_AGE_DAYS:-35}"
TIMER_UNITS="${OPS_TIMER_UNITS:-tillsamanas-backup-frequent.timer tillsamanas-backup.timer tillsamanas-restore-drill.timer tillsamanas-restore-drill-check.timer tillsamanas-endpoint-check.timer}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
REPORT="$REPORT_DIR/ops-proof-$STAMP.md"
ROWS=()
FAILURES=0

if [[ ! "$MAX_DRILL_DAYS" =~ ^[0-9]+$ ]]; then
  echo "[ops-proof] ERROR: RESTORE_DRILL_MAX_AGE_DAYS must be a non-negative integer" >&2
  exit 2
fi

# The units read these files; the proof must use the same values, not the
# caller's shell alone. An unreadable or absent file is fine (local run).
for env_file in /etc/tillsamanas/backup.env /etc/tillsamanas/endpoint.env; do
  if [[ -r "$env_file" ]]; then
    set -a
    # shellcheck disable=SC1090
    . "$env_file"
    set +a
  fi
done

# Create the report directory before any check: a proof that pages and then
# dies without its report leaves no evidence.
if ! mkdir -p "$REPORT_DIR" 2>/dev/null || [[ ! -w "$REPORT_DIR" ]]; then
  echo "[ops-proof] ERROR: cannot write reports to $REPORT_DIR" >&2
  exit 2
fi

record() {
  local check="$1" result="$2" detail="${3//|/\\|}"
  ROWS+=("| $check | $result | $detail |")
  if [[ "$result" != "PASS" ]]; then FAILURES=$((FAILURES + 1)); fi
}

# 1. Timers: enabled, active, and scheduled. is-enabled alone can be true for a
# masked or stopped timer, and an active timer with no next elapse is a one-shot.
for unit in $TIMER_UNITS; do
  enabled="$("${SYSTEMCTL_CMD[@]}" is-enabled "$unit" 2>&1 || true)"
  active="$("${SYSTEMCTL_CMD[@]}" is-active "$unit" 2>&1 || true)"
  next="$("${SYSTEMCTL_CMD[@]}" show -p NextElapseUSecRealtime --value "$unit" 2>/dev/null || true)"
  last="$("${SYSTEMCTL_CMD[@]}" show -p LastTriggerUSec --value "$unit" 2>/dev/null || true)"
  if [[ "$enabled" == "enabled" && "$active" == "active" && -n "$next" && "$next" != "n/a" ]]; then
    record "timer \`$unit\`" PASS "enabled, active, next=$next, last=${last:-never}"
  else
    record "timer \`$unit\`" FAIL "enabled=$enabled active=$active next=${next:-none} last=${last:-never}"
  fi
done

# 2. Freshness gate: the same script the five-minute timer runs.
if output="$(bash "$ROOT/scripts/backup/check-restore-drill.sh" 2>&1)"; then
  record "backup and drill freshness" PASS "$(printf '%s\n' "$output" | tail -1)"
else
  record "backup and drill freshness" FAIL "$(printf '%s\n' "$output" | tail -3 | tr '\n' ' ')"
fi

# 3. The newest restore drill report must exist, pass, and be recent.
newest=""
if [[ -d "$RESTORE_REPORT_DIR" ]]; then
  newest="$(find "$RESTORE_REPORT_DIR" -maxdepth 1 -type f -name 'restore-drill-*.txt' \
    -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -1 | cut -d' ' -f2- || true)"
fi
if [[ -n "$newest" && -f "$newest" ]] && grep -q '^RESULT=PASS$' "$newest"; then
  age_days=$((($(date +%s) - $(stat -c %Y "$newest")) / 86400))
  if ((age_days <= MAX_DRILL_DAYS)); then
    record "restore evidence" PASS "\`$(basename "$newest")\` is ${age_days} day(s) old and ends with RESULT=PASS"
  else
    record "restore evidence" FAIL "newest PASS report is ${age_days} day(s) old (limit ${MAX_DRILL_DAYS}): $newest"
  fi
else
  record "restore evidence" FAIL "no restore-drill report with RESULT=PASS in $RESTORE_REPORT_DIR"
fi

# 4. Public uptime and certificate expiry.
if output="$(bash "$ROOT/scripts/ops/check-endpoints.sh" 2>&1)"; then
  record "uptime and certificates" PASS "$(printf '%s\n' "$output" | tail -1)"
else
  detail="$(printf '%s\n' "$output" | grep -E 'FAIL |ERROR' | head -3 | tr '\n' ' ')"
  if [[ -z "$detail" ]]; then detail="$(printf '%s\n' "$output" | tail -2 | tr '\n' ' ')"; fi
  record "uptime and certificates" FAIL "$detail"
fi

# 5. A real alert through the configured webhook. Without a delivered alert the
# proof fails: an alert path that only exists in documentation is not a gate.
if [[ -z "${OPS_ALERT_WEBHOOK_URL:-}" ]]; then
  record "alert delivery" FAIL "OPS_ALERT_WEBHOOK_URL is not set"
elif send_ops_alert "Tillsamanas operations proof (test alert)" \
  "Synthetic proof from $(hostname) at $STAMP UTC. No action needed."; then
  record "alert delivery" PASS "the webhook accepted a test message"
else
  record "alert delivery" FAIL "the webhook rejected or failed the test message"
fi

{
  echo "# Operations proof — $STAMP UTC"
  echo
  echo "- Host: \`$(hostname)\`"
  echo "- Commit: \`$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)\`"
  echo "- Timer units: \`$TIMER_UNITS\`"
  echo
  echo "| Check | Result | Detail |"
  echo "| --- | --- | --- |"
  printf '%s\n' "${ROWS[@]+"${ROWS[@]}"}"
  echo
  if ((FAILURES == 0)); then
    echo "RESULT=PASS"
  else
    echo "RESULT=FAIL"
    echo
    echo "$FAILURES check(s) failed. Fix them and run this command again; the"
    echo "report is evidence only when it ends with \`RESULT=PASS\`."
  fi
} >"$REPORT"

if ((${#ROWS[@]} > 0)); then
  for row in "${ROWS[@]}"; do printf '[ops-proof] %s\n' "$row"; done
fi

if ((FAILURES == 0)); then
  echo "[ops-proof] result: PASS; report: $REPORT"
  exit 0
fi
echo "[ops-proof] result: FAIL ($FAILURES check(s)); report: $REPORT" >&2
exit 1
