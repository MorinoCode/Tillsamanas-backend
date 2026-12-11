#!/usr/bin/env bash
# Tests for backup-key rotation without a database.
#
# The contract under test:
#   - a new backup is always encrypted/signed with BACKUP_ENCRYPTION_KEY_FILE;
#   - a restore may decrypt with BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS while the
#     current key does not match (the 35-day overlap window);
#   - an artifact signed by neither key fails closed;
#   - the restore scripts actually use the resolver, not a hard-coded key.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=backup-crypto.sh
source "$ROOT/scripts/backup/backup-crypto.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-key-rotation.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

OLD_KEY="$TMP/backup-old.key"
NEW_KEY="$TMP/backup-new.key"
BAD_KEY="$TMP/backup-bad.key"
printf 'rotation-test-old-key-%s\n' "$(date +%s)-$$" >"$OLD_KEY"
printf 'rotation-test-new-key-%s\n' "$(date +%s)-$$" >"$NEW_KEY"
printf 'rotation-test-unrelated-key-%s\n' "$(date +%s)-$$" >"$BAD_KEY"
chmod 600 "$OLD_KEY" "$NEW_KEY" "$BAD_KEY"

# OpenSSL is native on Windows and does not translate POSIX paths inside
# `-pass file:`; the backup scripts convert the path for the same reason.
openssl_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$1"
  else
    printf '%s' "$1"
  fi
}

PLAIN="$TMP/manifest.plain"
CIPHER="$TMP/manifest.enc"
printf 'backup-content-%s\n' "$(date +%s)-$$" >"$PLAIN"
openssl enc -aes-256-cbc -salt -pbkdf2 -pass "file:$(openssl_path "$OLD_KEY")" \
  -in "$PLAIN" -out "$CIPHER"
BACKUP_ENCRYPTION_KEY_FILE="$OLD_KEY" backup_hmac_file "$CIPHER" >"$CIPHER.hmac"

pass=0
fail=0

ok() {
  printf 'PASS %s\n' "$1"
  pass=$((pass + 1))
}
bad() {
  printf 'FAIL %s\n' "$1"
  fail=$((fail + 1))
}

expect_key() {
  local label="$1" expected="$2" current="$3" previous="$4"
  local resolved
  if resolved="$(BACKUP_ENCRYPTION_KEY_FILE="$current" \
    BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS="$previous" \
    backup_resolve_key "$CIPHER" "$CIPHER.hmac")"; then
    if [[ "$resolved" == "$expected" ]]; then
      ok "$label"
    else
      bad "$label (resolved $resolved)"
    fi
  else
    bad "$label (resolver rejected a matching key)"
  fi
}

expect_refusal() {
  local label="$1" current="$2" previous="$3"
  if BACKUP_ENCRYPTION_KEY_FILE="$current" \
    BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS="$previous" \
    backup_resolve_key "$CIPHER" "$CIPHER.hmac" >/dev/null; then
    bad "$label (resolver accepted a key that does not sign the artifact)"
  else
    ok "$label"
  fi
}

# A backup made today verifies with the current key.
expect_key "current key verifies a current backup" "$OLD_KEY" "$OLD_KEY" "$NEW_KEY"
# During rotation the old backup is restored while the new key is primary.
expect_key "previous key verifies a pre-rotation backup" "$OLD_KEY" "$NEW_KEY" "$OLD_KEY"
# After the overlap window the old key is gone and the artifact must be rejected.
expect_refusal "old backup is rejected once the previous key is removed" "$NEW_KEY" ""
# A key that never signed the artifact must not be accepted merely because
# some other candidate is configured.
expect_refusal "two unrelated keys are rejected" "$BAD_KEY" "$NEW_KEY"
# The previous key is what makes a rotation window work, even if the current
# key is itself unreadable/wrong.
expect_key "previous key still works when the current key is unrelated" "$OLD_KEY" "$BAD_KEY" "$OLD_KEY"
# A tampered sidecar must fail no matter which keys are configured.
printf '0000000000000000000000000000000000000000000000000000000000000000\n' >"$TMP/tampered.hmac"
if BACKUP_ENCRYPTION_KEY_FILE="$NEW_KEY" BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS="$OLD_KEY" \
  backup_resolve_key "$CIPHER" "$TMP/tampered.hmac" >/dev/null; then
  bad "tampered HMAC sidecar is rejected"
else
  ok "tampered HMAC sidecar is rejected"
fi

# Decrypting with the resolved previous key must reproduce the plaintext, and
# the new primary key alone must not open the pre-rotation artifact.
RESOLVED="$(BACKUP_ENCRYPTION_KEY_FILE="$NEW_KEY" BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS="$OLD_KEY" \
  backup_resolve_key "$CIPHER" "$CIPHER.hmac")"
if openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$(openssl_path "$RESOLVED")" \
  -in "$CIPHER" -out "$TMP/restored.plain" 2>/dev/null && cmp -s "$PLAIN" "$TMP/restored.plain"; then
  ok "previous key decrypts the pre-rotation artifact"
else
  bad "previous key decrypts the pre-rotation artifact"
fi
if openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$(openssl_path "$NEW_KEY")" \
  -in "$CIPHER" -out "$TMP/wrong.plain" 2>/dev/null; then
  bad "the new primary key cannot decrypt a pre-rotation artifact"
else
  ok "the new primary key cannot decrypt a pre-rotation artifact"
fi

# A rotation is only useful if new backups keep using the current key. These
# guards fail if a future edit reads the previous key while writing a backup.
if grep -q 'BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS' "$ROOT/scripts/backup/backup-db.sh"; then
  bad "backup-db.sh never encrypts with the previous key"
else
  ok "backup-db.sh never encrypts with the previous key"
fi
for script in \
  "$ROOT/scripts/backup/restore-drill.sh" \
  "$ROOT/scripts/ci/migrate-from-snapshot.sh" \
  "$ROOT/scripts/dr/restore-artifact.sh"; do
  if grep -q 'backup_resolve_key' "$script" 2>/dev/null; then
    ok "$(basename "$script") uses the shared key resolver"
  else
    bad "$(basename "$script") uses the shared key resolver"
  fi
done

printf '\n%d passed, %d failed\n' "$pass" "$fail"
if [[ "$fail" -ne 0 ]]; then
  echo "RESULT=FAIL"
  exit 1
fi
echo "RESULT=PASS"
