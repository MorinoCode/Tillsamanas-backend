#!/usr/bin/env bash
# Regression guard for the retention rule: once the local encrypted artifact is
# complete, a failed offsite upload must leave it in place. Deleting it turns a
# provider outage into data loss. Fake database binaries keep this offline; the
# encryption, checksums and HMACs are the real implementations.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-offsite.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

BIN="$TMP/bin"
mkdir -p "$BIN" "$TMP/backups" "$TMP/uploads"
KEY="$TMP/backup-key"
printf '0123456789abcdef0123456789abcdef\n' >"$KEY"

cat >"$BIN/psql" <<'FAKE_PSQL'
#!/usr/bin/env bash
case " $* " in
  *" -f "*)
    # The manifest query runs with -f; a non-empty result is what makes the
    # sidecar meaningful in this fixture.
    printf 'users=5\n'
    exit 0
    ;;
esac
input="$(cat)"
if [[ "$input" == *pg_export_snapshot* ]]; then
  printf '00000003-0000001B-1\n'
  # Real psql holds the exported snapshot open with pg_sleep; keep this fake
  # alive briefly so the parent cannot observe an empty file before the write.
  sleep 0.2
fi
exit 0
FAKE_PSQL
cat >"$BIN/pg_dump" <<'FAKE_DUMP'
#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    --file=*) printf 'fake custom dump\n' >"${arg#--file=}" ;;
  esac
done
exit 0
FAKE_DUMP
cat >"$BIN/pg_restore" <<'FAKE_RESTORE'
#!/usr/bin/env bash
exit 0
FAKE_RESTORE
cat >"$BIN/aws" <<'FAKE_AWS'
#!/usr/bin/env bash
exit 1
FAKE_AWS
chmod +x "$BIN"/*

set +e
PATH="$BIN:$PATH" \
  DATABASE_URL='postgresql://u:p@127.0.0.1:5432/db?schema=public&sslmode=require' \
  BACKUP_DIR="$TMP/backups" \
  UPLOADS_DIR="$TMP/uploads" \
  BACKUP_ENCRYPTION_KEY_FILE="$KEY" \
  BACKUP_S3_URI='s3://test-bucket/prefix' \
  bash "$ROOT/scripts/backup/backup-db.sh" >"$TMP/backup.log" 2>&1
status=$?
set -e

pass=0
fail=0
check() {
  local label="$1"
  shift
  if "$@"; then
    printf 'PASS %s\n' "$label"
    pass=$((pass + 1))
  else
    printf 'FAIL %s\n' "$label"
    cat "$TMP/backup.log"
    fail=$((fail + 1))
  fi
}

check "failed offsite upload exits non-zero" test "$status" -ne 0
BACKUP="$(ls -1 "$TMP/backups"/*.dump.enc 2>/dev/null | head -1 || true)"
check "verified local encrypted backup is retained" test -n "$BACKUP" -a -s "$BACKUP"
if [[ -n "$BACKUP" ]]; then
  for suffix in .sha256 .hmac .manifest .manifest.hmac; do
    check "retained sidecar $suffix" test -s "$BACKUP$suffix"
  done
  UPLOADS="${BACKUP%.enc}.uploads.tar.gz.enc"
  check "retained uploads archive" test -s "$UPLOADS"
  for suffix in .sha256 .hmac .manifest .manifest.hmac; do
    check "retained uploads sidecar $suffix" test -s "$UPLOADS$suffix"
  done
fi
check "no plaintext dump is left behind" test -z "$(find "$TMP/backups" -maxdepth 1 -name '*.dump' -print -quit)"
check "retention message names the local artifact" grep -q 'keeping verified local artifact' "$TMP/backup.log"
check "heartbeat was not sent" bash -c '! grep -q heartbeat "$1"' _ "$TMP/backup.log"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ "$fail" -eq 0 ]]
