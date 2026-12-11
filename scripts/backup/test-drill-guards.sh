#!/usr/bin/env bash
# Regression guard for the freshness gate. This needs no database: it proves
# that a stale backup, a stale drill, a failed drill or an incomplete artifact
# set makes the checker exit non-zero, rather than relying on a manual
# production-only test.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CHECK="$ROOT/scripts/backup/check-restore-drill.sh"
# shellcheck source=backup-crypto.sh
source "$ROOT/scripts/backup/backup-crypto.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-drill-guard.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

BACKUP_DIR="$TMP/backups"
REPORT_DIR="$TMP/reports"
mkdir -p "$BACKUP_DIR" "$REPORT_DIR"
BACKUP="$BACKUP_DIR/tillsamanas-test.dump.enc"
UPLOADS="${BACKUP%.enc}.uploads.tar.gz.enc"
REPORT="$REPORT_DIR/restore-drill-test.txt"

write_sidecars() {
  mkdir -p "$(dirname "$UPLOADS")"
  printf 'test\n' >"$BACKUP"
  for suffix in .sha256 .hmac .manifest .manifest.hmac; do
    printf 'test\n' >"$BACKUP$suffix"
  done
  printf 'test\n' >"$UPLOADS"
  for suffix in .sha256 .hmac .manifest .manifest.hmac; do
    printf 'test\n' >"$UPLOADS$suffix"
  done
}

run_check() {
  RESTORE_REPORT_DIR="$REPORT_DIR" \
    BACKUP_DIR="$BACKUP_DIR" \
    RESTORE_DRILL_MAX_AGE_DAYS=35 \
    OPS_ALERT_WEBHOOK_URL='' \
    OPS_HEARTBEAT_URL='' \
    OPS_HEARTBEAT_REQUIRED=0 \
    BACKUP_S3_URI='' \
    bash "$CHECK" >"$TMP/check.log" 2>&1
}

pass=0
fail=0
run_check_offsite_required() {
  RESTORE_REPORT_DIR="$REPORT_DIR" \
    BACKUP_DIR="$BACKUP_DIR" \
    RESTORE_DRILL_MAX_AGE_DAYS=35 \
    OFFSITE_REQUIRED=1 \
    OPS_ALERT_WEBHOOK_URL='' \
    OPS_HEARTBEAT_URL='' \
    OPS_HEARTBEAT_REQUIRED=0 \
    BACKUP_S3_URI='' \
    bash "$CHECK" >"$TMP/check.log" 2>&1
}

# Fake `aws s3 ls` so the off-host completeness check is exercised without
# network access or credentials.
FAKE_BIN="$TMP/bin"
mkdir -p "$FAKE_BIN"
cat >"$FAKE_BIN/aws" <<'FAKE_AWS'
#!/usr/bin/env bash
if [[ "$1" == "s3" && "$2" == "ls" ]]; then
  cat "${FAKE_OFFSITE_LIST:?FAKE_OFFSITE_LIST is required}"
  exit 0
fi
exit 1
FAKE_AWS
chmod +x "$FAKE_BIN/aws"

run_check_offsite_list() {
  local list_file="$1"
  PATH="$FAKE_BIN:$PATH" \
    FAKE_OFFSITE_LIST="$list_file" \
    RESTORE_REPORT_DIR="$REPORT_DIR" \
    BACKUP_DIR="$BACKUP_DIR" \
    RESTORE_DRILL_MAX_AGE_DAYS=35 \
    OFFSITE_REQUIRED=1 \
    BACKUP_S3_URI='s3://test-bucket/prefix' \
    OPS_ALERT_WEBHOOK_URL='' \
    OPS_HEARTBEAT_URL='' \
    OPS_HEARTBEAT_REQUIRED=0 \
    bash "$CHECK" >"$TMP/check.log" 2>&1
}

expect_ok() {
  local label="$1"
  if run_check; then
    printf 'PASS %s\n' "$label"
    pass=$((pass + 1))
  else
    printf 'FAIL %s (expected success)\n' "$label"
    cat "$TMP/check.log"
    fail=$((fail + 1))
  fi
}
expect_fail() {
  local label="$1"
  if run_check; then
    printf 'FAIL %s (expected non-zero exit)\n' "$label"
    fail=$((fail + 1))
  else
    printf 'PASS %s\n' "$label"
    pass=$((pass + 1))
  fi
}
expect_url() {
  local input="$1" want="$2" got
  got="$(database_url_for_pg "$input")"
  if [[ "$got" == "$want" ]]; then
    printf 'PASS url conversion keeps libpq TLS: %s\n' "$input"
    pass=$((pass + 1))
  else
    printf 'FAIL url conversion for %s\n  want: %s\n  got:  %s\n' "$input" "$want" "$got"
    fail=$((fail + 1))
  fi
}

write_sidecars
printf 'RESULT=PASS\n' >"$REPORT"
expect_ok "fresh complete backup and passing drill"

rm -f "$BACKUP.hmac"
expect_fail "backup missing an HMAC sidecar"
write_sidecars

rm -f "$UPLOADS"
expect_fail "backup missing the uploads archive"
write_sidecars

: >"$BACKUP"
expect_fail "zero-byte local backup"
write_sidecars

if run_check_offsite_required; then
  printf 'FAIL offsite-required without configuration (expected non-zero exit)\n'
  fail=$((fail + 1))
else
  printf 'PASS offsite-required without configuration\n'
  pass=$((pass + 1))
fi

DATE_UTC="$(date -u '+%Y-%m-%d')"
TIME_UTC="$(date -u '+%H:%M:%S')"
DUMP_NAME="$(basename "$BACKUP")"
UPLOADS_NAME="$(basename "$UPLOADS")"
printf '%s %s %s %s\n' "$DATE_UTC" "$TIME_UTC" 1 "$DUMP_NAME" >"$TMP/offsite-partial.txt"
if run_check_offsite_list "$TMP/offsite-partial.txt"; then
  printf 'FAIL off-host dump without sidecars (expected non-zero exit)\n'
  fail=$((fail + 1))
else
  printf 'PASS off-host dump without sidecars\n'
  pass=$((pass + 1))
fi

cp "$TMP/offsite-partial.txt" "$TMP/offsite-no-uploads.txt"
for suffix in .sha256 .hmac .manifest .manifest.hmac; do
  printf '%s %s %s %s\n' "$DATE_UTC" "$TIME_UTC" 1 "$DUMP_NAME$suffix" >>"$TMP/offsite-no-uploads.txt"
  printf '%s %s %s %s\n' "$DATE_UTC" "$TIME_UTC" 1 "$UPLOADS_NAME$suffix" >>"$TMP/offsite-no-uploads.txt"
done
if run_check_offsite_list "$TMP/offsite-no-uploads.txt"; then
  printf 'FAIL off-host sidecars without the uploads archive (expected non-zero exit)\n'
  fail=$((fail + 1))
else
  printf 'PASS off-host sidecars without the uploads archive\n'
  pass=$((pass + 1))
fi

cp "$TMP/offsite-no-uploads.txt" "$TMP/offsite-complete.txt"
printf '%s %s %s %s\n' "$DATE_UTC" "$TIME_UTC" 1 "$UPLOADS_NAME" >>"$TMP/offsite-complete.txt"
if run_check_offsite_list "$TMP/offsite-complete.txt"; then
  printf 'PASS complete off-host artifact set\n'
  pass=$((pass + 1))
else
  printf 'FAIL complete off-host artifact set (expected success)\n'
  cat "$TMP/check.log"
  fail=$((fail + 1))
fi

awk -v name="$DUMP_NAME" 'BEGIN { OFS=" " } $4 == name { $3 = 0 } { print }' \
  "$TMP/offsite-complete.txt" >"$TMP/offsite-zero.txt"
if run_check_offsite_list "$TMP/offsite-zero.txt"; then
  printf 'FAIL zero-byte off-host dump (expected non-zero exit)\n'
  fail=$((fail + 1))
else
  printf 'PASS zero-byte off-host dump\n'
  pass=$((pass + 1))
fi

touch -d '20 minutes ago' "$BACKUP"
expect_fail "stale backup at 20 minutes"
write_sidecars

printf 'RESULT=FAIL\n' >"$REPORT"
expect_fail "failed drill report"

printf 'RESULT=PASS\n' >"$REPORT"
touch -d '40 days ago' "$REPORT"
expect_fail "stale drill report"
touch "$REPORT"

expect_url \
  'postgresql://u:p@h:5432/db?schema=public&sslmode=require&connection_limit=5' \
  'postgresql://u:p@h:5432/db?sslmode=require'
expect_url \
  'postgresql://u:p@h:5432/db' \
  'postgresql://u:p@h:5432/db'
expect_url \
  'postgresql://u:p@h:5432/db?schema=public' \
  'postgresql://u:p@h:5432/db'

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ "$fail" -eq 0 ]]
