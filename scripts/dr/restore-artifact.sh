#!/usr/bin/env bash
# Restore one encrypted backup inside the disposable DR stack.
#
# Runs as the entrypoint of the postgres:16 (Debian) restore job, so the only
# tools used are the ones that image ships: bash, openssl, pg_restore, psql,
# sha256sum and tar. Nothing on the host is assumed beyond Docker.
#
# All artifacts are verified before the schema is dropped. The database and
# uploads are authenticated with the keyed HMAC, the restored manifest must
# equal the manifest written from the same PostgreSQL snapshot at backup time,
# and a restored database with zero User rows is rejected: an empty database is
# not restore evidence.
set -euo pipefail

BACKUP_FILE="${BACKUP_FILE:?BACKUP_FILE is required}"
ARTIFACT_DIR="${ARTIFACT_DIR:-/artifacts}"
UPLOADS_DIR="${UPLOADS_DIR:-/drills/uploads}"
UPLOADS_BACKUP="${UPLOADS_BACKUP:-${BACKUP_FILE%.enc}.uploads.tar.gz.enc}"
PGDATABASE="${PGDATABASE:?PGDATABASE is required}"

DUMP=""
UPLOADS_TMP=""
# Milliseconds keep a small-dataset restore from reporting 0s, which would be
# useless as RTO evidence. GNU date ships in the Debian postgres image.
now_ms() { date +%s%3N; }
TOTAL_START="$(now_ms)"

log() { printf '[dr-restore] %s\n' "$*"; }
fail() {
  printf '[dr-restore] ERROR: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  local status=$?
  [[ -n "$DUMP" ]] && rm -f "$DUMP"
  [[ -n "$UPLOADS_TMP" ]] && rm -f "$UPLOADS_TMP"
  if [[ "$status" -ne 0 ]]; then
    printf 'RESTORE_RESULT=FAIL exit=%s\n' "$status"
  fi
  return 0
}
trap cleanup EXIT

# shellcheck source=/opt/backup-crypto.sh
source /opt/backup-crypto.sh

sha256_of() {
  sha256sum "$1" | awk '{ print $1 }'
}

# Compare the digest instead of running `sha256sum -c`: sidecars created inside
# another container may record a path that does not exist here, while the
# digest itself is portable.
verify_checksum() {
  local file="$1" sidecar="$2" label="$3" expected actual
  [[ -f "$sidecar" ]] || fail "missing ${label} checksum sidecar: $sidecar"
  expected="$(awk 'NR == 1 { print $1 }' "$sidecar")"
  actual="$(sha256_of "$file")"
  [[ -n "$expected" && "$expected" == "$actual" ]] \
    || fail "${label} sha256 mismatch"
}

# The key that signs an artifact is resolved from the current key first, then
# the previous key kept during a rotation window. Every artifact in one backup
# must resolve to the same key; a mixed-key archive is rejected.
resolve() {
  local file="$1" sidecar="$2" label="$3"
  local resolved
  [[ -f "$sidecar" ]] || fail "missing ${label} HMAC sidecar: $sidecar"
  resolved="$(backup_resolve_key "$file" "$sidecar")" \
    || fail "${label} HMAC mismatch (tried the current and previous backup keys)"
  printf '%s\n' "$resolved"
}

log "verifying backup artifacts before touching the database"
verify_checksum "$BACKUP_FILE" "$BACKUP_FILE.sha256" database
verify_checksum "$UPLOADS_BACKUP" "$UPLOADS_BACKUP.sha256" uploads
DB_KEY="$(resolve "$BACKUP_FILE" "$BACKUP_FILE.hmac" database)"
MANIFEST_KEY="$(resolve "$BACKUP_FILE.manifest" "$BACKUP_FILE.manifest.hmac" manifest)"
UPLOADS_KEY="$(resolve "$UPLOADS_BACKUP" "$UPLOADS_BACKUP.hmac" uploads)"
UPLOADS_MANIFEST_KEY="$(resolve "$UPLOADS_BACKUP.manifest" "$UPLOADS_BACKUP.manifest.hmac" uploads manifest)"
for pair in "manifest:$MANIFEST_KEY" "uploads:$UPLOADS_KEY" "uploads-manifest:$UPLOADS_MANIFEST_KEY"; do
  label="${pair%%:*}"
  key="${pair#*:}"
  [[ "$key" == "$DB_KEY" ]] \
    || fail "${label} is signed with a different key than the database archive"
done

# Verify and restore uploads before the destructive database step so a missing
# or corrupt uploads sidecar cannot leave a half-restored stack.
UPLOADS_EXPECTED="$(sed -n 's/^file_count=//p' "$UPLOADS_BACKUP.manifest" 2>/dev/null | head -1)"
[[ "$UPLOADS_EXPECTED" =~ ^[0-9]+$ ]] || fail "uploads manifest has no numeric file_count"
UPLOADS_TMP="$(mktemp /tmp/tillsamanas-dr-uploads.XXXXXX.tar.gz)"
openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$DB_KEY" \
  -in "$UPLOADS_BACKUP" -out "$UPLOADS_TMP" \
  || fail "uploads archive could not be decrypted"
mkdir -p "$UPLOADS_DIR"
# UPLOADS_DIR is a mount point; delete its contents, never the directory itself.
find "$UPLOADS_DIR" -mindepth 1 -delete
tar -xzf "$UPLOADS_TMP" -C "$(dirname "$UPLOADS_DIR")" \
  || fail "uploads archive could not be extracted"
UPLOADS_ACTUAL="$(find "$UPLOADS_DIR" -type f | wc -l | tr -d ' ')"
[[ "$UPLOADS_EXPECTED" == "$UPLOADS_ACTUAL" ]] \
  || fail "uploads file count expected=$UPLOADS_EXPECTED actual=$UPLOADS_ACTUAL"
# The API runs as a non-root user in the runner image.
chmod -R a+rX "$UPLOADS_DIR"
log "uploads restored: ${UPLOADS_ACTUAL} files"

log "decrypting $(basename "$BACKUP_FILE")"
DUMP="$(mktemp /tmp/tillsamanas-dr.XXXXXX.dump)"
DECRYPT_START="$(now_ms)"
openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$DB_KEY" \
  -in "$BACKUP_FILE" -out "$DUMP" \
  || fail "database archive could not be decrypted"
DECRYPT_MS=$(( $(now_ms) - DECRYPT_START ))

log "restoring into the fresh database"
RESTORE_START="$(now_ms)"
psql -q -v ON_ERROR_STOP=1 -c 'DROP SCHEMA IF EXISTS public CASCADE'
# pg_dump omits CREATE EXTENSION from a schema-scoped dump, and the GIN indexes
# in post-data depend on pg_trgm. Install it between the two sections; extend
# this line if a migration adds another extension.
pg_restore --no-owner --no-acl --section=pre-data --exit-on-error \
  --single-transaction --dbname "$PGDATABASE" "$DUMP"
psql -q -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS pg_trgm'
pg_restore --no-owner --no-acl --section=data --exit-on-error \
  --single-transaction --dbname "$PGDATABASE" "$DUMP"
pg_restore --no-owner --no-acl --section=post-data --exit-on-error \
  --single-transaction --dbname "$PGDATABASE" "$DUMP"
RESTORE_MS=$(( $(now_ms) - RESTORE_START ))
# Bash arithmetic, not awk: the restore image need not carry awk.
RESTORE_SECONDS="$((RESTORE_MS / 1000)).$(printf '%03d' $((RESTORE_MS % 1000)))"
log "restore sections completed in ${RESTORE_SECONDS}s (${RESTORE_MS}ms)"

log "comparing the restored manifest with the backup manifest"
psql -qAt -v ON_ERROR_STOP=1 -f /opt/manifest-query.sql > /tmp/restored.manifest
if ! diff -u "$BACKUP_FILE.manifest" /tmp/restored.manifest; then
  fail "restored content does not match the manifest written at backup time"
fi
log "CHECKSUM_MATCH"

log "reading restored rows"
declare -A COUNTS=()
for table in User Event Message EmailOutbox; do
  count="$(psql -qAt -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM \"$table\"")"
  [[ "$count" =~ ^[0-9]+$ ]] || fail "cannot read $table"
  COUNTS[$table]="$count"
  log "rows $table=$count"
done
[[ "${COUNTS[User]}" -ge 1 ]] \
  || fail "restored backup has ${COUNTS[User]} User rows; an empty database is not a restore proof"

TOTAL_MS=$(( $(now_ms) - TOTAL_START ))
TOTAL_SECONDS="$((TOTAL_MS / 1000)).$(printf '%03d' $((TOTAL_MS % 1000)))"
log "RESTORE_SECONDS=$RESTORE_SECONDS DECRYPT_MS=$DECRYPT_MS TOTAL_SECONDS=$TOTAL_SECONDS UPLOAD_FILES=$UPLOADS_ACTUAL"
printf 'RESTORE_RESULT=PASS\n'
printf 'RESTORE_SECONDS=%s\n' "$RESTORE_SECONDS"
printf 'RESTORE_MS=%s\n' "$RESTORE_MS"
printf 'DECRYPT_MS=%s\n' "$DECRYPT_MS"
printf 'TOTAL_SECONDS=%s\n' "$TOTAL_SECONDS"
printf 'UPLOAD_FILES=%s\n' "$UPLOADS_ACTUAL"
printf 'ROWS_USER=%s\n' "${COUNTS[User]}"
printf 'ROWS_EVENT=%s\n' "${COUNTS[Event]}"
printf 'ROWS_MESSAGE=%s\n' "${COUNTS[Message]}"
trap - EXIT
rm -f "$DUMP" "$UPLOADS_TMP"
