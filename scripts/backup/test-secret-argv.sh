#!/usr/bin/env bash
# Offline proof that backup, alert and restore helpers keep credentials out of
# process argument lists and that the pure-bash HMAC fallback matches Node.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=backup-crypto.sh
source "$ROOT/scripts/backup/backup-crypto.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-secret-argv.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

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
expect_eq() {
  local label="$1" actual="$2" expected="$3"
  if [[ "$actual" == "$expected" ]]; then
    ok "$label"
  else
    bad "$label (want '$expected' got '$actual')"
  fi
}

node_hmac() {
  node -e '
    const { createHmac } = require("node:crypto");
    const { readFileSync } = require("node:fs");
    const key = readFileSync(process.argv[1], "utf8").replace(/[\r\n]/g, "");
    process.stdout.write(createHmac("sha256", key).update(readFileSync(process.argv[2])).digest("hex"));
  ' "$1" "$2"
}

# --- HMAC-SHA256: Node helper and bash/openssl fallback agree with RFC 4231 ---
printf 'Jefe' >"$TMP/rfc.key"
printf 'what do ya want for nothing?' >"$TMP/rfc.data"
RFC="5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
expect_eq "node HMAC matches RFC 4231" \
  "$(backup_hmac_file_with_key "$TMP/rfc.data" "$TMP/rfc.key")" "$RFC"
expect_eq "openssl fallback HMAC matches RFC 4231" \
  "$(backup_hmac_file_openssl "$TMP/rfc.data" "$TMP/rfc.key")" "$RFC"

printf 'payload-%s\n' "$$" >"$TMP/payload"
printf 'line-one-key\r\n' >"$TMP/crlf.key"
EXPECTED_CRLF="$(node_hmac "$TMP/crlf.key" "$TMP/payload")"
expect_eq "node HMAC trims a CRLF key" \
  "$(backup_hmac_file_with_key "$TMP/payload" "$TMP/crlf.key")" "$EXPECTED_CRLF"
expect_eq "fallback HMAC trims a CRLF key" \
  "$(backup_hmac_file_openssl "$TMP/payload" "$TMP/crlf.key")" "$EXPECTED_CRLF"

printf '%0100d' 0 | tr '0' 'k' >"$TMP/long.key"
EXPECTED_LONG="$(node_hmac "$TMP/long.key" "$TMP/payload")"
expect_eq "node HMAC hashes keys longer than 64 bytes" \
  "$(backup_hmac_file_with_key "$TMP/payload" "$TMP/long.key")" "$EXPECTED_LONG"
expect_eq "fallback HMAC hashes keys longer than 64 bytes" \
  "$(backup_hmac_file_openssl "$TMP/payload" "$TMP/long.key")" "$EXPECTED_LONG"

: >"$TMP/empty.key"
if backup_hmac_file_with_key "$TMP/payload" "$TMP/empty.key" >/dev/null 2>&1; then
  bad "node HMAC rejects an empty key"
else
  ok "node HMAC rejects an empty key"
fi
if backup_hmac_file_openssl "$TMP/payload" "$TMP/empty.key" >/dev/null 2>&1; then
  bad "fallback HMAC rejects an empty key"
else
  ok "fallback HMAC rejects an empty key"
fi
if grep -Eq 'dgst.*-hmac|openssl.*-hmac' "$ROOT/scripts/backup/backup-crypto.sh"; then
  bad "backup-crypto.sh does not pass the key with openssl -hmac"
else
  ok "backup-crypto.sh does not pass the key with openssl -hmac"
fi

# --- PostgreSQL URL password splitting ---------------------------------------
expect_eq "URL password is percent-decoded" \
  "$(database_url_password 'postgresql://user:p%40ss%3Aword@db.example:5432/app?sslmode=require')" \
  'p@ss:word'
expect_eq "URL without a password returns an empty password" \
  "$(database_url_password 'postgresql://user@db.example:5432/app')" ''
expect_eq "non-URL input has no password" "$(database_url_password 'not-a-url')" ''
expect_eq "URL password with a literal @ is split at the last @" \
  "$(database_url_password 'postgresql://user:p@ss@db.example/app')" 'p@ss'
expect_eq "URL without a password keeps user and TLS parameters" \
  "$(database_url_without_password 'postgresql://user:p%40ss@db.example:5432/app?sslmode=require')" \
  'postgresql://user@db.example:5432/app?sslmode=require'
expect_eq "passwordless URL is unchanged" \
  "$(database_url_without_password 'postgresql://user@db.example/app')" \
  'postgresql://user@db.example/app'
expect_eq "literal @ in the password is removed from the URL" \
  "$(database_url_without_password 'postgresql://user:p@ss@db.example/app')" \
  'postgresql://user@db.example/app'

# --- backup-db.sh keeps the database password out of psql/pg_dump argv ------
FAKE_BIN="$TMP/bin"
mkdir -p "$FAKE_BIN" "$TMP/backups" "$TMP/uploads"
PG_LOG="$TMP/pg.log"
export PG_LOG
: >"$PG_LOG"

cat >"$FAKE_BIN/psql" <<'FAKE_PSQL'
#!/usr/bin/env bash
{
  printf 'psql'
  printf ' %q' "$@"
  printf '\n'
  [[ -z "${PGPASSWORD:-}" ]] || printf 'env PGPASSWORD=%q\n' "$PGPASSWORD"
} >>"$PG_LOG"
case " $* " in
  *" -f "*) printf 'users=5\n'; exit 0 ;;
esac
input="$(cat)"
if [[ "$input" == *pg_export_snapshot* ]]; then
  printf '00000003-0000001B-1\n'
  sleep 0.1
fi
exit 0
FAKE_PSQL
cat >"$FAKE_BIN/pg_dump" <<'FAKE_DUMP'
#!/usr/bin/env bash
{
  printf 'pg_dump'
  printf ' %q' "$@"
  printf '\n'
  [[ -z "${PGPASSWORD:-}" ]] || printf 'env PGPASSWORD=%q\n' "$PGPASSWORD"
} >>"$PG_LOG"
for arg in "$@"; do
  case "$arg" in
    --file=*) printf 'fake custom dump\n' >"${arg#--file=}" ;;
  esac
done
exit 0
FAKE_DUMP
cat >"$FAKE_BIN/pg_restore" <<'FAKE_RESTORE'
#!/usr/bin/env bash
exit 0
FAKE_RESTORE
chmod +x "$FAKE_BIN"/*

printf '0123456789abcdef0123456789abcdef\n' >"$TMP/backup.key"
DB_URL='postgresql://appuser:s3cr%40t-pass@db.example:5432/tillsamanas?schema=public&sslmode=require'
if PATH="$FAKE_BIN:$PATH" \
  DATABASE_URL="$DB_URL" \
  BACKUP_DIR="$TMP/backups" \
  UPLOADS_DIR="$TMP/uploads" \
  BACKUP_ENCRYPTION_KEY_FILE="$TMP/backup.key" \
  OPS_HEARTBEAT_URL='' \
  bash "$ROOT/scripts/backup/backup-db.sh" >"$TMP/backup.log" 2>&1; then
  ok "backup-db.sh completes with a password-protected URL"
else
  bad "backup-db.sh completes with a password-protected URL"
  cat "$TMP/backup.log"
fi
if grep -E '^(psql|pg_dump) ' "$PG_LOG" | grep -Eq 's3cr|t-pass|%40'; then
  bad "database password is not in psql/pg_dump argv (log: $(tr '\n' ' ' <"$PG_LOG"))"
else
  ok "database password is not in psql/pg_dump argv"
fi
if grep -q "env PGPASSWORD=s3cr@t-pass" "$PG_LOG"; then
  ok "database password reaches psql/pg_dump through PGPASSWORD"
else
  bad "database password reaches psql/pg_dump through PGPASSWORD"
fi
if grep -q 'sslmode=require' "$PG_LOG" && ! grep -Eq '[?&](schema|connection_limit)=' "$PG_LOG"; then
  ok "database URL keeps TLS settings and drops Prisma-only parameters"
else
  bad "database URL keeps TLS settings and drops Prisma-only parameters"
fi
BACKUP_FILE="$(ls -1 "$TMP/backups"/*.dump.enc 2>/dev/null | head -1 || true)"
if [[ -s "${BACKUP_FILE:-}" && -s "${BACKUP_FILE:-}.hmac" && -s "${BACKUP_FILE:-}.sha256" ]]; then
  ok "backup-db.sh still writes encrypted archives and sidecars"
else
  bad "backup-db.sh still writes encrypted archives and sidecars"
fi

# Static guard for restore-drill.sh: no raw URL argv, uses the shared helpers.
DRILL="$ROOT/scripts/backup/restore-drill.sh"
if grep '"\$PSQL" "\$RESTORE_URL"' "$DRILL" | grep -vq 'pg_run_with_password'; then
  bad "restore-drill.sh never passes RESTORE_URL directly to psql"
else
  ok "restore-drill.sh never passes RESTORE_URL directly to psql"
fi
if grep '--dbname="\$RESTORE_URL"' "$DRILL" | grep -vq 'pg_run_with_password'; then
  bad "restore-drill.sh never passes RESTORE_URL directly to pg_restore"
else
  ok "restore-drill.sh never passes RESTORE_URL directly to pg_restore"
fi
if grep -q 'database_url_without_password "\$RESTORE_URL"' "$DRILL" \
  && grep -q 'pg_run_with_password' "$DRILL"; then
  ok "restore-drill.sh strips the password and uses PGPASSWORD"
else
  bad "restore-drill.sh strips the password and uses PGPASSWORD"
fi
if grep -Eq '^[[:space:]]*("\$PSQL" "\$PG_URL"|"\$PG_DUMP" "\$PG_URL")' "$ROOT/scripts/backup/backup-db.sh"; then
  bad "backup-db.sh never passes PG_URL directly to psql/pg_dump"
else
  ok "backup-db.sh never passes PG_URL directly to psql/pg_dump"
fi

# --- heartbeat.sh and alert-webhook.sh pass credential URLs via curl config -
cat >"$FAKE_BIN/curl" <<'FAKE_CURL'
#!/usr/bin/env bash
printf '%s\n' "$*" >"${FAKE_CURL_ARGV:?}"
cat >"${FAKE_CURL_STDIN:?}"
exit "${FAKE_CURL_EXIT:-0}"
FAKE_CURL
chmod +x "$FAKE_BIN/curl"

HOLD_URL='http://127.0.0.1:9/ping/heartbeat-secret-token'
if PATH="$FAKE_BIN:$PATH" \
  FAKE_CURL_ARGV="$TMP/hb.argv" \
  FAKE_CURL_STDIN="$TMP/hb.cfg" \
  OPS_HEARTBEAT_URL="$HOLD_URL" \
  bash "$ROOT/scripts/backup/heartbeat.sh" >"$TMP/hb.log" 2>&1; then
  ok "heartbeat.sh succeeds with the config-based curl call"
else
  bad "heartbeat.sh succeeds with the config-based curl call"
  cat "$TMP/hb.log"
fi
if grep -q 'heartbeat-secret-token' "$TMP/hb.argv"; then
  bad "heartbeat URL is not in curl argv"
else
  ok "heartbeat URL is not in curl argv"
fi
if grep -q 'heartbeat-secret-token' "$TMP/hb.cfg"; then
  ok "heartbeat URL reaches curl through --config"
else
  bad "heartbeat URL reaches curl through --config"
fi
if grep -q 'heartbeat-secret-token' "$TMP/hb.log"; then
  bad "heartbeat output never prints the URL"
else
  ok "heartbeat output never prints the URL"
fi

WEBHOOK_URL='https://hooks.example.test/services/secret-webhook-token'
if PATH="$FAKE_BIN:$PATH" \
  FAKE_CURL_ARGV="$TMP/wh.argv" \
  FAKE_CURL_STDIN="$TMP/wh.cfg" \
  OPS_ALERT_WEBHOOK_URL="$WEBHOOK_URL" \
  bash -c 'source "$1"; send_ops_alert "Subject" "Body"' _ \
  "$ROOT/scripts/backup/alert-webhook.sh" >"$TMP/wh.log" 2>&1; then
  ok "alert-webhook.sh succeeds with the config-based curl call"
else
  bad "alert-webhook.sh succeeds with the config-based curl call"
  cat "$TMP/wh.log"
fi
if grep -q 'secret-webhook-token' "$TMP/wh.argv"; then
  bad "webhook URL is not in curl argv"
else
  ok "webhook URL is not in curl argv"
fi
if grep -q 'secret-webhook-token' "$TMP/wh.cfg"; then
  ok "webhook URL reaches curl through --config"
else
  bad "webhook URL reaches curl through --config"
fi

# --- migrate-from-snapshot.sh keeps the scratch DB password out of argv ----
MIGRATE="$ROOT/scripts/ci/migrate-from-snapshot.sh"
if bash -n "$MIGRATE"; then
  ok "migrate-from-snapshot.sh is valid bash"
else
  bad "migrate-from-snapshot.sh is valid bash"
fi
if grep -q -- '-e POSTGRES_PASSWORD=' "$MIGRATE"; then
  bad "migrate-from-snapshot.sh never passes the scratch password to docker argv"
else
  ok "migrate-from-snapshot.sh never passes the scratch password to docker argv"
fi
if grep -q -- '--env-file "\$ENV_FILE"' "$MIGRATE" \
  && grep -q 'chmod 600 "\$ENV_FILE"' "$MIGRATE"; then
  ok "migrate-from-snapshot.sh gives docker the password through a 0600 env file"
else
  bad "migrate-from-snapshot.sh gives docker the password through a 0600 env file"
fi
if grep -q -- '--from-url' "$MIGRATE"; then
  bad "migrate-from-snapshot.sh never passes the scratch URL to prisma argv"
else
  ok "migrate-from-snapshot.sh never passes the scratch URL to prisma argv"
fi
if grep -q -- '--from-schema-datasource prisma/schema.prisma' "$MIGRATE" \
  && grep -q 'DATABASE_URL="\$SCRATCH_URL" npx prisma migrate diff' "$MIGRATE"; then
  ok "migrate-from-snapshot.sh supplies the scratch URL to prisma through the environment"
else
  bad "migrate-from-snapshot.sh supplies the scratch URL to prisma through the environment"
fi
printf '\n%d passed, %d failed\n' "$pass" "$fail"
if [[ "$fail" -ne 0 ]]; then
  echo "RESULT=FAIL"
  exit 1
fi
echo "RESULT=PASS"
