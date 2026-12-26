#!/usr/bin/env bash
# Frequent encrypted logical backup. Run from cron/systemd, never from the web
# process. The archive is verified before it is kept and the encryption key is
# read from a file outside the repository.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=backup-crypto.sh
source "$ROOT/scripts/backup/backup-crypto.sh"
OUT_DIR="${BACKUP_DIR:-$ROOT/backups}"
PGBIN="${PGBIN:-}"
PG_DUMP="${PGBIN:+$PGBIN/}pg_dump"
PG_RESTORE="${PGBIN:+$PGBIN/}pg_restore"
PSQL="${PGBIN:+$PGBIN/}psql"
MANIFEST_QUERY="$ROOT/scripts/backup/manifest-query.sql"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_CLASS="${BACKUP_CLASS:-}"
FILE_PREFIX="tillsamanas${BACKUP_CLASS:+-$BACKUP_CLASS}-$STAMP"
BASE="$OUT_DIR/$FILE_PREFIX.dump"
PRUNE_PATTERN="tillsamanas${BACKUP_CLASS:+-$BACKUP_CLASS}-*"
UPLOADS_DIR="${UPLOADS_DIR:-$ROOT/uploads}"
UPLOADS_ARCHIVE=""
UPLOADS_MANIFEST=""
PG_URL=""
PG_PASSWORD=""
PG_SCHEMA="${PG_SCHEMA:-public}"
SNAPSHOT_PID=""
SNAPSHOT_FILE=""
SNAPSHOT=""
LOCAL_ARTIFACTS=0

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "DATABASE_URL is required" >&2
  exit 2
fi
# Keep sslmode and other libpq parameters; drop Prisma-only query parameters.
# The password is removed from the URL passed to psql/pg_dump and supplied
# through PGPASSWORD so it never appears in process arguments.
PG_URL="$(database_url_for_pg "$DATABASE_URL")"
PG_PASSWORD="$(database_url_password "$DATABASE_URL")"
PG_URL="$(database_url_without_password "$PG_URL")"
if [[ "${BACKUP_REQUIRE_OFFSITE:-0}" == "1" && -z "${BACKUP_S3_URI:-}" ]]; then
  echo "BACKUP_S3_URI is required when BACKUP_REQUIRE_OFFSITE=1: local-only backups do not survive host loss." >&2
  exit 2
fi
if [[ -z "${BACKUP_ENCRYPTION_KEY_FILE:-}" || ! -r "$BACKUP_ENCRYPTION_KEY_FILE" ]]; then
  echo "BACKUP_ENCRYPTION_KEY_FILE must point to a readable key file" >&2
  exit 2
fi
# OpenSSL is a native binary on Windows and does not translate the POSIX path
# embedded in "-pass file:..."; convert it here so local drills work too.
KEY_FILE="$BACKUP_ENCRYPTION_KEY_FILE"
if command -v cygpath >/dev/null 2>&1; then
  KEY_FILE="$(cygpath -m "$KEY_FILE")"
fi
if [[ ! -r "$MANIFEST_QUERY" ]]; then
  echo "Manifest query is missing: $MANIFEST_QUERY" >&2
  exit 2
fi
mkdir -p "$OUT_DIR"
umask 077
# Frequent and nightly timers must not run two full dumps at once. The lock is
# advisory and optional so the script still works on hosts without flock.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$OUT_DIR/.backup.lock"
  if ! flock -n 9; then
    echo "[backup] another backup is already running; skipping this tick"
    exit 0
  fi
fi

cleanup_partial() {
  if [[ -n "$SNAPSHOT_PID" ]]; then
    kill "$SNAPSHOT_PID" 2>/dev/null || true
    wait "$SNAPSHOT_PID" 2>/dev/null || true
    SNAPSHOT_PID=""
  fi
  rm -f "$SNAPSHOT_FILE" "$BASE" "$UPLOADS_ARCHIVE"
  if [[ "$LOCAL_ARTIFACTS" == "1" ]]; then
    # A completed local artifact is the last good copy. If the offsite upload
    # fails, keep it and exit non-zero; deleting it turns a provider outage
    # into data loss. The failed heartbeat still alerts the operator.
    printf '[backup] offsite step failed; keeping verified local artifact %s\n' "$BASE.enc" >&2
    return 0
  fi
  rm -f "$BASE.enc" "$BASE.enc.sha256" "$BASE.enc.hmac" "$BASE.enc.manifest" \
    "$BASE.enc.manifest.hmac" "$UPLOADS_ARCHIVE.enc" \
    "$UPLOADS_ARCHIVE.enc.sha256" "$UPLOADS_ARCHIVE.enc.hmac" "$UPLOADS_MANIFEST" \
    "$UPLOADS_MANIFEST.hmac"
}

# OpenSSL's aes-256-cbc is not authenticated. A keyed HMAC over the ciphertext
# prevents someone with write access to the backup store from replacing both
# the archive and its adjacent SHA-256 checksum without the key. The recipe is
# shared with the restore drill and its tests (backup-crypto.sh).
trap cleanup_partial EXIT

# Export one PostgreSQL snapshot and use it for both pg_dump and the manifest.
# Without this, a write between the two commands (for example an EmailOutbox
# status update) makes a perfectly valid dump fail its own drill comparison.
echo "[backup] exporting consistent PostgreSQL snapshot"
SNAPSHOT_FILE="$(mktemp "$OUT_DIR/.snapshot.XXXXXX")"
(
  pg_run_with_password "$PSQL" "$PG_URL" -qAt -v ON_ERROR_STOP=1 <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT pg_export_snapshot();
SELECT pg_sleep(3600);
COMMIT;
SQL
) >"$SNAPSHOT_FILE" 2>/dev/null &
SNAPSHOT_PID=$!
for _ in $(seq 1 100); do
  SNAPSHOT="$(grep -m1 -E '^[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9A-Fa-f]+$' "$SNAPSHOT_FILE" 2>/dev/null | tr -d '\r' || true)"
  [[ -n "$SNAPSHOT" ]] && break
  if ! kill -0 "$SNAPSHOT_PID" 2>/dev/null; then
    break
  fi
  sleep 0.1
done
if [[ -z "$SNAPSHOT" ]]; then
  echo "could not export a PostgreSQL snapshot" >&2
  exit 2
fi

echo "[backup] dumping database at snapshot $SNAPSHOT"
pg_run_with_password "$PG_DUMP" "$PG_URL" --schema="$PG_SCHEMA" --format=custom --no-owner --no-acl \
  --snapshot="$SNAPSHOT" --file="$BASE"

echo "[backup] verifying archive structure"
"$PG_RESTORE" --list "$BASE" >/dev/null

echo "[backup] recording manifest from the same snapshot"
MANIFEST="$BASE.enc.manifest"
pg_run_with_password "$PSQL" "$PG_URL" -qAt -v ON_ERROR_STOP=1 \
  -c "BEGIN ISOLATION LEVEL REPEATABLE READ;" \
  -c "SET TRANSACTION SNAPSHOT '$SNAPSHOT';" \
  -f "$MANIFEST_QUERY" \
  -c "COMMIT;" > "$MANIFEST"
kill "$SNAPSHOT_PID" 2>/dev/null || true
wait "$SNAPSHOT_PID" 2>/dev/null || true
SNAPSHOT_PID=""
rm -f "$SNAPSHOT_FILE"
SNAPSHOT_FILE=""

echo "[backup] encrypting"
openssl enc -aes-256-cbc -salt -pbkdf2 -pass "file:$KEY_FILE" \
  -in "$BASE" -out "$BASE.enc"
rm -f "$BASE"
( cd "$(dirname "$BASE.enc")" && sha256sum "$(basename "$BASE.enc")" ) > "$BASE.enc.sha256"
backup_hmac_file "$BASE.enc" > "$BASE.enc.hmac"
backup_hmac_file "$BASE.enc.manifest" > "$BASE.enc.manifest.hmac"

# Local uploads are not rows in PostgreSQL. Back up the configured volume too,
# otherwise a database-only drill cannot verify user-uploaded files.
if [[ -n "$UPLOADS_DIR" ]]; then
  # A fresh install may not have the volume directory yet. Archive an empty
  # directory so every backup has an uploads sidecar and the drill is never
  # silently DB-only.
  mkdir -p "$UPLOADS_DIR"
  UPLOADS_ARCHIVE="$BASE.uploads.tar.gz"
  echo "[backup] archiving uploads"
  # `pwd` normalizes Git Bash's /d/... path so tar does not interpret the
  # drive letter in D:/... as a remote host. On Linux this is unchanged.
  UPLOADS_PARENT="$(cd "$(dirname "$UPLOADS_DIR")" && pwd)"
  UPLOADS_ARCHIVE_TAR="$UPLOADS_ARCHIVE"
  if command -v cygpath >/dev/null 2>&1; then
    UPLOADS_PARENT="$(cygpath -u "$UPLOADS_PARENT")"
    UPLOADS_ARCHIVE_TAR="$(cygpath -u "$UPLOADS_ARCHIVE")"
  fi
  UPLOADS_NAME="$(basename "$UPLOADS_DIR")"
  tar -C "$UPLOADS_PARENT" -czf "$UPLOADS_ARCHIVE_TAR" "$UPLOADS_NAME"
  openssl enc -aes-256-cbc -salt -pbkdf2 -pass "file:$KEY_FILE" \
    -in "$UPLOADS_ARCHIVE" -out "$UPLOADS_ARCHIVE.enc"
  rm -f "$UPLOADS_ARCHIVE"
  ( cd "$(dirname "$UPLOADS_ARCHIVE.enc")" && sha256sum "$(basename "$UPLOADS_ARCHIVE.enc")" ) > "$UPLOADS_ARCHIVE.enc.sha256"
  backup_hmac_file "$UPLOADS_ARCHIVE.enc" > "$UPLOADS_ARCHIVE.enc.hmac"
  UPLOADS_COUNT="$(find "$UPLOADS_DIR" -type f | wc -l | tr -d ' ')"
  if [[ "${UPLOADS_REQUIRED:-0}" == "1" && "$UPLOADS_COUNT" -eq 0 ]]; then
    echo "UPLOADS_DIR is empty but UPLOADS_REQUIRED=1; check that the volume is mounted at $UPLOADS_DIR" >&2
    exit 2
  fi
  UPLOADS_MANIFEST="$UPLOADS_ARCHIVE.enc.manifest"
  printf 'file_count=%s\n' "$UPLOADS_COUNT" > "$UPLOADS_MANIFEST"
  backup_hmac_file "$UPLOADS_MANIFEST" > "$UPLOADS_MANIFEST.hmac"
fi

# From here on every local file is complete and verified. A later failure must
# not run the partial-cleanup path that deletes the only good local copy.
LOCAL_ARTIFACTS=1
if [[ -n "${BACKUP_S3_URI:-}" ]]; then
  echo "[backup] uploading to $BACKUP_S3_URI"
  aws s3 cp "$BASE.enc" "$BACKUP_S3_URI/$(basename "$BASE.enc")" --only-show-errors
  aws s3 cp "$BASE.enc.sha256" "$BACKUP_S3_URI/$(basename "$BASE.enc.sha256")" --only-show-errors
  aws s3 cp "$BASE.enc.hmac" "$BACKUP_S3_URI/$(basename "$BASE.enc.hmac")" --only-show-errors
  aws s3 cp "$MANIFEST" "$BACKUP_S3_URI/$(basename "$MANIFEST")" --only-show-errors
  aws s3 cp "$MANIFEST.hmac" "$BACKUP_S3_URI/$(basename "$MANIFEST.hmac")" --only-show-errors
  if [[ -n "$UPLOADS_ARCHIVE" ]]; then
    aws s3 cp "$UPLOADS_ARCHIVE.enc" "$BACKUP_S3_URI/$(basename "$UPLOADS_ARCHIVE.enc")" --only-show-errors
    aws s3 cp "$UPLOADS_ARCHIVE.enc.sha256" "$BACKUP_S3_URI/$(basename "$UPLOADS_ARCHIVE.enc.sha256")" --only-show-errors
    aws s3 cp "$UPLOADS_ARCHIVE.enc.hmac" "$BACKUP_S3_URI/$(basename "$UPLOADS_ARCHIVE.enc.hmac")" --only-show-errors
    aws s3 cp "$UPLOADS_MANIFEST" "$BACKUP_S3_URI/$(basename "$UPLOADS_MANIFEST")" --only-show-errors
    aws s3 cp "$UPLOADS_MANIFEST.hmac" "$BACKUP_S3_URI/$(basename "$UPLOADS_MANIFEST.hmac")" --only-show-errors
  fi
fi

RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
if [[ ! "$RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
  echo "BACKUP_RETENTION_DAYS must be a non-negative integer" >&2
  exit 2
fi
find "$OUT_DIR" -maxdepth 1 -name "$PRUNE_PATTERN" -mtime "+$RETENTION_DAYS" -delete
trap - EXIT
echo "[backup] complete: $BASE.enc"
# Only a successful backup reaches this line. The ping is what turns a broken
# schedule (or a host that never runs the timer) into an external alert.
bash "$ROOT/scripts/backup/heartbeat.sh"
