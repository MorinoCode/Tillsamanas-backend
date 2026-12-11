#!/usr/bin/env bash
# Regression guard for restore artifact integrity. No database is needed: every
# case must fail in preflight, before restore-drill.sh drops the drill schema.
# This makes the HMAC/checksum/upload guards testable in CI, not only by hand.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=backup-crypto.sh
source "$ROOT/scripts/backup/backup-crypto.sh"
DRILL="$ROOT/scripts/backup/restore-drill.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-restore-guard.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

KEY="$TMP/backup.key"
printf 'test-only-backup-key-%s\n' "$(date +%s)-$$" >"$KEY"
chmod 600 "$KEY"
export BACKUP_ENCRYPTION_KEY_FILE="$KEY"
KEY_OPENSSL="$KEY"
if command -v cygpath >/dev/null 2>&1; then
  KEY_OPENSSL="$(cygpath -m "$KEY")"
fi

BACKUP_DIR="$TMP/backups"
mkdir -p "$BACKUP_DIR" "$TMP/uploads"
BACKUP="$BACKUP_DIR/tillsamanas-guard.dump.enc"
UPLOADS="$BACKUP_DIR/tillsamanas-guard.uploads.tar.gz.enc"

sha256sum_of() {
  (cd "$(dirname "$1")" && sha256sum "$(basename "$1")" >"$(basename "$1").sha256")
}

# A fake database archive is enough: every case below fails before decryption.
printf 'not a real database dump' >"$BACKUP"
sha256sum_of "$BACKUP"
backup_hmac_file "$BACKUP" >"$BACKUP.hmac"
printf 'guard=1\n' >"$BACKUP.manifest"
backup_hmac_file "$BACKUP.manifest" >"$BACKUP.manifest.hmac"

# A real, tiny, encrypted uploads archive so the success path would reach the
# database step if a guard were missing.
printf 'avatar-bytes' >"$TMP/uploads/avatar.txt"
tar -C "$TMP" -czf "$TMP/uploads.tar.gz" uploads
openssl enc -aes-256-cbc -salt -pbkdf2 -pass "file:$KEY_OPENSSL" \
  -in "$TMP/uploads.tar.gz" -out "$UPLOADS"
sha256sum_of "$UPLOADS"
backup_hmac_file "$UPLOADS" >"$UPLOADS.hmac"
printf 'file_count=1\n' >"$UPLOADS.manifest"
backup_hmac_file "$UPLOADS.manifest" >"$UPLOADS.manifest.hmac"

cp "$BACKUP" "$TMP/db.pristine"
cp "$BACKUP.hmac" "$TMP/db-hmac.pristine"
cp "$BACKUP.manifest" "$TMP/db-manifest.pristine"
cp "$BACKUP.manifest.hmac" "$TMP/db-manifest-hmac.pristine"
cp "$UPLOADS" "$TMP/uploads.pristine"
cp "$UPLOADS.sha256" "$TMP/uploads-sha.pristine"
cp "$UPLOADS.hmac" "$TMP/uploads-hmac.pristine"
cp "$UPLOADS.manifest" "$TMP/uploads-manifest.pristine"
cp "$UPLOADS.manifest.hmac" "$TMP/uploads-manifest-hmac.pristine"

restore_pristine() {
  cp "$TMP/db.pristine" "$BACKUP"
  cp "$TMP/db-hmac.pristine" "$BACKUP.hmac"
  cp "$TMP/db-manifest.pristine" "$BACKUP.manifest"
  cp "$TMP/db-manifest-hmac.pristine" "$BACKUP.manifest.hmac"
  cp "$TMP/uploads.pristine" "$UPLOADS"
  cp "$TMP/uploads-sha.pristine" "$UPLOADS.sha256"
  cp "$TMP/uploads-hmac.pristine" "$UPLOADS.hmac"
  cp "$TMP/uploads-manifest.pristine" "$UPLOADS.manifest"
  cp "$TMP/uploads-manifest-hmac.pristine" "$UPLOADS.manifest.hmac"
}

run_drill() {
  RESTORE_DATABASE_URL='postgresql://guard:guard@127.0.0.1:55432/tillsamanas_restore_guard' \
    DATABASE_URL='postgresql://guard:guard@127.0.0.1:55432/tillsamanas_guard_source' \
    RESTORE_DRILL_CONFIRM=YES \
    BACKUP_ENCRYPTION_KEY_FILE="$KEY" \
    UPLOADS_BACKUP="$UPLOADS" \
    PGBIN="$TMP/no-postgres-binaries-needed" \
    bash "$DRILL" "$BACKUP" >"$TMP/drill.log" 2>&1
}

pass=0
fail=0

expect_refusal() {
  local label="$1" marker="$2"
  if run_drill; then
    printf 'FAIL %s (expected non-zero exit)\n' "$label"
    cat "$TMP/drill.log"
    fail=$((fail + 1))
  elif ! grep -q "$marker" "$TMP/drill.log"; then
    printf 'FAIL %s (missing marker %s)\n' "$label" "$marker"
    cat "$TMP/drill.log"
    fail=$((fail + 1))
  elif grep -q '^\[drill\] restoring' "$TMP/drill.log"; then
    printf 'FAIL %s (refused only after starting the destructive restore)\n' "$label"
    cat "$TMP/drill.log"
    fail=$((fail + 1))
  else
    printf 'PASS %s\n' "$label"
    pass=$((pass + 1))
  fi
}

printf 'wrong-hmac\n' >"$BACKUP.hmac"
expect_refusal "tampered database HMAC" 'database_hmac_mismatch'
restore_pristine

printf 'wrong-manifest-hmac\n' >"$BACKUP.manifest.hmac"
expect_refusal "tampered manifest HMAC" 'manifest_hmac_mismatch'
restore_pristine

printf 'x' >>"$UPLOADS"
expect_refusal "tampered uploads checksum" 'uploads_checksum_mismatch'
restore_pristine

printf 'wrong-uploads-hmac\n' >"$UPLOADS.hmac"
expect_refusal "tampered uploads HMAC" 'uploads_hmac_mismatch'
restore_pristine

rm -f "$UPLOADS"
expect_refusal "missing uploads sidecar" 'uploads_backup_missing'
restore_pristine

rm -f "$UPLOADS.manifest"
expect_refusal "missing uploads manifest" 'uploads_manifest_missing_or_unauthenticated'
restore_pristine

printf 'file_count=2\n' >"$UPLOADS.manifest"
backup_hmac_file "$UPLOADS.manifest" >"$UPLOADS.manifest.hmac"
expect_refusal "uploads file count mismatch" 'uploads_file_count'
restore_pristine

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ "$fail" -eq 0 ]]
