#!/usr/bin/env bash
# Restore an encrypted backup into a DISPOSABLE database and prove the data is
# usable. This is deliberately separate from production DATABASE_URL so a drill
# cannot overwrite live data by accident.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=backup-crypto.sh
source "$ROOT/scripts/backup/backup-crypto.sh"
PGBIN="${PGBIN:-}"
PG_RESTORE="${PGBIN:+$PGBIN/}pg_restore"
PSQL="${PGBIN:+$PGBIN/}psql"
BACKUP="${1:-}"
MANIFEST_QUERY="$ROOT/scripts/backup/manifest-query.sql"
UPLOADS_BACKUP="${UPLOADS_BACKUP:-${BACKUP:+${BACKUP%.enc}.uploads.tar.gz.enc}}"

if [[ "${RESTORE_DRILL_CONFIRM:-}" != "YES" ]]; then
  echo "Set RESTORE_DRILL_CONFIRM=YES after verifying RESTORE_DATABASE_URL points to a disposable database." >&2
  exit 2
fi
if [[ -z "${RESTORE_DATABASE_URL:-}" || -z "$BACKUP" ]]; then
  echo "Usage: RESTORE_DATABASE_URL=... RESTORE_DRILL_CONFIRM=YES $0 <backup.dump.enc>" >&2
  exit 2
fi
RESTORE_URL="$(database_url_for_pg "$RESTORE_DATABASE_URL")"
# Keep the password out of psql/pg_restore arguments; pg_run_with_password
# passes it through PGPASSWORD for the duration of the drill.
PG_PASSWORD="$(database_url_password "$RESTORE_DATABASE_URL")"
RESTORE_URL="$(database_url_without_password "$RESTORE_URL")"
RESTORE_DB_NAME="${RESTORE_URL##*/}"
RESTORE_DB_NAME="${RESTORE_DB_NAME%%\?*}"
PROD_URL=""
if [[ -n "${DATABASE_URL:-}" ]]; then
  PROD_URL="$(database_url_for_pg "$DATABASE_URL")"
  PROD_URL="$(database_url_without_password "$PROD_URL")"
fi
if [[ "${DATABASE_URL:-}" == "$RESTORE_DATABASE_URL" || "$PROD_URL" == "$RESTORE_URL" ]]; then
  echo "Refusing to restore over DATABASE_URL. Use a separate drill database." >&2
  exit 2
fi
# Dropping the schema is destructive. Require an obviously disposable name so
# a typo in restore-drill.env cannot point this at the production database.
if [[ "$RESTORE_DB_NAME" != *restore* && "$RESTORE_DB_NAME" != *drill* ]]; then
  echo "Refusing to drop schema in '$RESTORE_DB_NAME': the database name must contain 'restore' or 'drill'." >&2
  exit 2
fi
if [[ ! -f "$BACKUP" ]]; then
  echo "Backup not found: $BACKUP" >&2
  exit 2
fi
if [[ ! -r "$MANIFEST_QUERY" ]]; then
  echo "Manifest query is missing: $MANIFEST_QUERY" >&2
  exit 2
fi
if [[ -f "$BACKUP.sha256" ]]; then
  (cd "$(dirname "$BACKUP")" && sha256sum -c "$(basename "$BACKUP").sha256")
fi
if [[ -z "${BACKUP_ENCRYPTION_KEY_FILE:-}" || ! -r "$BACKUP_ENCRYPTION_KEY_FILE" ]]; then
  echo "BACKUP_ENCRYPTION_KEY_FILE must point to the key used for this backup" >&2
  exit 2
fi
if [[ -n "${BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS:-}" && ! -r "$BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS" ]]; then
  echo "BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS is set but not readable" >&2
  exit 2
fi

# Resolve which key actually signs this artifact before touching the target
# schema. The current key is preferred; the previous key is accepted only while
# it is deliberately kept for a rotation window.
if [[ ! -f "$BACKUP.hmac" ]]; then
  echo "CHECK_FAIL database_hmac_missing=$BACKUP.hmac"
  exit 1
fi
if ! KEY_SOURCE="$(backup_resolve_key "$BACKUP" "$BACKUP.hmac")"; then
  echo "CHECK_FAIL database_hmac_mismatch"
  exit 1
fi
if [[ ! -f "$BACKUP.manifest" ]]; then
  echo "CHECK_FAIL manifest_missing_or_unauthenticated"
  exit 1
fi
if ! MANIFEST_KEY="$(backup_resolve_key "$BACKUP.manifest" "$BACKUP.manifest.hmac")"; then
  echo "CHECK_FAIL manifest_hmac_mismatch"
  exit 1
fi
# One backup run uses one key for every artifact. Mixing keys would mean the
# manifest or uploads belong to a different archive, so refuse it.
if [[ "$MANIFEST_KEY" != "$KEY_SOURCE" ]]; then
  echo "CHECK_FAIL manifest_hmac_mismatch (signed with a different key than the database)"
  exit 1
fi
# OpenSSL is a native binary on Windows and does not translate the POSIX path
# embedded in "-pass file:..."; convert it here so local drills work too.
KEY_FILE="$KEY_SOURCE"
if command -v cygpath >/dev/null 2>&1; then
  KEY_FILE="$(cygpath -m "$KEY_FILE")"
fi

# Verify every artifact before the destructive restore. A missing uploads
# sidecar or a bad HMAC must fail here, not after the schema has been dropped.
if [[ ! -f "$UPLOADS_BACKUP" ]]; then
  echo "CHECK_FAIL uploads_backup_missing=$UPLOADS_BACKUP"
  exit 1
fi
if [[ -f "$UPLOADS_BACKUP.sha256" ]]; then
  if ! (cd "$(dirname "$UPLOADS_BACKUP")" && sha256sum -c "$(basename "$UPLOADS_BACKUP").sha256"); then
    echo "CHECK_FAIL uploads_checksum_mismatch"
    exit 1
  fi
fi
if [[ ! -f "$UPLOADS_BACKUP.hmac" ]]; then
  echo "CHECK_FAIL uploads_hmac_missing=$UPLOADS_BACKUP.hmac"
  exit 1
fi
if ! UPLOADS_KEY="$(backup_resolve_key "$UPLOADS_BACKUP" "$UPLOADS_BACKUP.hmac")"; then
  echo "CHECK_FAIL uploads_hmac_mismatch"
  exit 1
fi
if [[ "$UPLOADS_KEY" != "$KEY_SOURCE" ]]; then
  echo "CHECK_FAIL uploads_hmac_mismatch (signed with a different key than the database)"
  exit 1
fi
if [[ ! -f "$UPLOADS_BACKUP.manifest" ]]; then
  echo "CHECK_FAIL uploads_manifest_missing_or_unauthenticated"
  exit 1
fi
if ! UPLOADS_MANIFEST_KEY="$(backup_resolve_key "$UPLOADS_BACKUP.manifest" "$UPLOADS_BACKUP.manifest.hmac")"; then
  echo "CHECK_FAIL uploads_manifest_missing_or_unauthenticated"
  exit 1
fi
if [[ "$UPLOADS_MANIFEST_KEY" != "$KEY_SOURCE" ]]; then
  echo "CHECK_FAIL uploads_manifest_missing_or_unauthenticated (signed with a different key than the database)"
  exit 1
fi

TMP="$(mktemp "${TMPDIR:-/tmp}/tillsamanas-restore.XXXXXX.dump")"
UPLOADS_TMP=""
UPLOADS_EXTRACT=""
RESTORED_MANIFEST=""
cleanup_tmp() {
  rm -f "$TMP" "$UPLOADS_TMP" "$RESTORED_MANIFEST"
  [[ -n "$UPLOADS_EXTRACT" ]] && rm -rf "$UPLOADS_EXTRACT"
}
trap cleanup_tmp EXIT

UPLOADS_TMP="$(mktemp "${TMPDIR:-/tmp}/tillsamanas-uploads.XXXXXX.tar.gz")"
UPLOADS_EXTRACT="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-uploads.XXXXXX")"
if ! openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$KEY_FILE" \
  -in "$UPLOADS_BACKUP" -out "$UPLOADS_TMP"; then
  echo "CHECK_FAIL uploads_archive_decrypt_failed"
  exit 1
fi
if ! tar -xzf "$UPLOADS_TMP" -C "$UPLOADS_EXTRACT"; then
  echo "CHECK_FAIL uploads_archive_unreadable"
  exit 1
fi
UPLOADS_ACTUAL="$(find "$UPLOADS_EXTRACT" -type f | wc -l | tr -d ' ')"
UPLOADS_EXPECTED="$(sed -n 's/^file_count=//p' "$UPLOADS_BACKUP.manifest" 2>/dev/null | head -1)"
if [[ "${UPLOADS_EXPECTED:-0}" != "$UPLOADS_ACTUAL" ]]; then
  echo "CHECK_FAIL uploads_file_count expected=${UPLOADS_EXPECTED:-0} actual=$UPLOADS_ACTUAL"
  exit 1
fi

openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$KEY_FILE" \
  -in "$BACKUP" -out "$TMP"

echo "[drill] restoring into disposable database"
pg_run_with_password "$PSQL" "$RESTORE_URL" -v ON_ERROR_STOP=1 -c \
  "DROP SCHEMA IF EXISTS public CASCADE;" >/dev/null
# The dump owns CREATE SCHEMA public, so restore pre-data first, then install
# pg_trgm before post-data creates the GIN indexes that depend on it.
pg_run_with_password "$PG_RESTORE" --no-owner --no-acl --exit-on-error --section=pre-data \
  --dbname="$RESTORE_URL" "$TMP"
pg_run_with_password "$PSQL" "$RESTORE_URL" -v ON_ERROR_STOP=1 -c \
  "CREATE EXTENSION IF NOT EXISTS pg_trgm;" >/dev/null
pg_run_with_password "$PG_RESTORE" --no-owner --no-acl --exit-on-error --section=data \
  --dbname="$RESTORE_URL" "$TMP"
pg_run_with_password "$PG_RESTORE" --no-owner --no-acl --exit-on-error --section=post-data \
  --dbname="$RESTORE_URL" "$TMP"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
REPORT_DIR="${RESTORE_REPORT_DIR:-$ROOT/backups}"
REPORT="$REPORT_DIR/restore-drill-$STAMP.txt"
mkdir -p "$REPORT_DIR"
umask 077

sqlval() {
  pg_run_with_password "$PSQL" "$RESTORE_URL" -At -v ON_ERROR_STOP=1 -c "$1"
}

FAILED=0
expect_eq() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$expected" != "$actual" ]]; then
    printf 'CHECK_FAIL %s expected=%s actual=%s\n' "$label" "$expected" "$actual"
    FAILED=1
  else
    printf 'CHECK_OK %s=%s\n' "$label" "$actual"
  fi
}

{
  echo "restore drill $STAMP"
  echo "backup: $BACKUP"
  echo "target: $(printf '%s' "$RESTORE_URL" | sed -E 's#(://)[^/@]+@#\1***@#')"
  echo ""

  echo "== row counts =="
  pg_run_with_password "$PSQL" "$RESTORE_URL" -At -v ON_ERROR_STOP=1 -c \
    "SELECT 'User', count(*) FROM \"User\" UNION ALL SELECT 'Session', count(*) FROM \"Session\" UNION ALL SELECT 'AuthToken', count(*) FROM \"AuthToken\" UNION ALL SELECT 'Event', count(*) FROM \"Event\" UNION ALL SELECT 'EventAttendee', count(*) FROM \"EventAttendee\" UNION ALL SELECT 'ChatConversation', count(*) FROM \"ChatConversation\" UNION ALL SELECT 'Message', count(*) FROM \"Message\" UNION ALL SELECT 'Report', count(*) FROM \"Report\" UNION ALL SELECT 'ModerationAction', count(*) FROM \"ModerationAction\" UNION ALL SELECT 'EmailOutbox', count(*) FROM \"EmailOutbox\" UNION ALL SELECT 'Moderator', count(*) FROM \"Moderator\" UNION ALL SELECT 'ModeratorSession', count(*) FROM \"ModeratorSession\" UNION ALL SELECT 'ModeratorMfaChallenge', count(*) FROM \"ModeratorMfaChallenge\" UNION ALL SELECT 'ModeratorAuthEvent', count(*) FROM \"ModeratorAuthEvent\";"
  echo ""

  echo "== safety evidence and audit =="
  REPORTS="$(sqlval 'SELECT count(*) FROM "Report";')"
  REPORTS_WITH_EVIDENCE="$(sqlval 'SELECT count(*) FROM "Report" WHERE evidence IS NOT NULL;')"
  INVALID_EVIDENCE_SHAPE="$(sqlval "SELECT count(*) FROM \"Report\" WHERE evidence IS NOT NULL AND jsonb_typeof(evidence) NOT IN ('object','array');")"
  echo "reports=$REPORTS"
  echo "reports_with_evidence=$REPORTS_WITH_EVIDENCE"
  echo "invalid_evidence_shape=$INVALID_EVIDENCE_SHAPE"
  echo "moderation_actions=$(sqlval 'SELECT count(*) FROM "ModerationAction";')"
  echo "auth_events=$(sqlval 'SELECT count(*) FROM "ModeratorAuthEvent";')"
  echo "moderator_sessions=$(sqlval 'SELECT count(*) FROM "ModeratorSession";')"
  echo "mfa_challenges=$(sqlval 'SELECT count(*) FROM "ModeratorMfaChallenge";')"
  echo "outbox_pending=$(sqlval 'SELECT count(*) FROM "EmailOutbox" WHERE status = '"'"'PENDING'"'"';')"
  echo "outbox_sent=$(sqlval 'SELECT count(*) FROM "EmailOutbox" WHERE status = '"'"'SENT'"'"';')"
  echo "outbox_failed=$(sqlval 'SELECT count(*) FROM "EmailOutbox" WHERE status = '"'"'FAILED'"'"';')"
  echo ""

  echo "== content checksums =="
  pg_run_with_password "$PSQL" "$RESTORE_URL" -At -v ON_ERROR_STOP=1 -f "$MANIFEST_QUERY"
  echo ""

  echo "== source/restore manifest comparison =="
  RESTORED_MANIFEST="$(mktemp "${TMPDIR:-/tmp}/tillsamanas-restored-manifest.XXXXXX")"
  pg_run_with_password "$PSQL" "$RESTORE_URL" -At -v ON_ERROR_STOP=1 -f "$MANIFEST_QUERY" > "$RESTORED_MANIFEST"
  if [[ -r "$BACKUP.manifest" ]]; then
    if diff -u "$BACKUP.manifest" "$RESTORED_MANIFEST"; then
      echo "CHECKSUM_MATCH"
    else
      echo "CHECKSUM_MISMATCH: restore does not match the backup manifest"
      FAILED=1
    fi
  else
    echo "WARNING: no $BACKUP.manifest; run the drill against a freshly made backup for source comparison"
    FAILED=1
  fi
  echo ""

  echo "== auth/session usability =="
  echo "users_with_email=$(sqlval 'SELECT count(*) FROM "User" WHERE email IS NOT NULL AND "deletedAt" IS NULL;')"
  echo "users_with_password_hash=$(sqlval 'SELECT count(*) FROM "User" WHERE password IS NOT NULL AND "deletedAt" IS NULL;')"
  echo "active_member_sessions=$(sqlval 'SELECT count(*) FROM "Session" WHERE "expiresAt" > now() AND "revokedAt" IS NULL;')"
  echo "unused_auth_tokens=$(sqlval 'SELECT count(*) FROM "AuthToken" WHERE "usedAt" IS NULL AND "expiresAt" > now();')"
  echo "active_moderator_sessions=$(sqlval 'SELECT count(*) FROM "ModeratorSession" WHERE "revokedAt" IS NULL AND "absoluteExpiresAt" > now();')"
  echo "unused_mfa_challenges=$(sqlval 'SELECT count(*) FROM "ModeratorMfaChallenge" WHERE "usedAt" IS NULL AND "expiresAt" > now();')"
  echo ""

  echo "== feed/chat/uploads =="
  echo "visible_events=$(sqlval 'SELECT count(*) FROM "Event" WHERE "hiddenAt" IS NULL AND "cancelledAt" IS NULL;')"
  echo "chat_messages=$(sqlval 'SELECT count(*) FROM "Message" WHERE "hiddenAt" IS NULL;')"
  echo "avatars=$(sqlval 'SELECT count(*) FROM "User" WHERE length("avatarUrl") > 0;')"
  # Integrity and file count were verified in preflight, before the schema was
  # dropped. Reuse those results so the report still records them.
  echo "upload_files=$UPLOADS_ACTUAL"
  expect_eq uploads_file_count "${UPLOADS_EXPECTED:-0}" "$UPLOADS_ACTUAL"
  echo ""

  echo "== constraints =="
  UNVALIDATED_FKS="$(sqlval "SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND NOT convalidated;")"
  ORPHAN_REPORTERS="$(sqlval 'SELECT count(*) FROM "Report" r LEFT JOIN "User" u ON u.id = r."reporterId" WHERE u.id IS NULL;')"
  ORPHAN_MOD_ACTIONS="$(sqlval 'SELECT count(*) FROM "ModerationAction" a LEFT JOIN "Moderator" m ON m.id = a."moderatorId" WHERE m.id IS NULL;')"
  INVALID_EVIDENCE="$(sqlval "SELECT count(*) FROM \"Report\" WHERE evidence IS NOT NULL AND jsonb_typeof(evidence) NOT IN ('object','array');")"
  expect_eq unvalidated_foreign_keys 0 "$UNVALIDATED_FKS"
  expect_eq orphan_reporters 0 "$ORPHAN_REPORTERS"
  expect_eq orphan_moderation_actions 0 "$ORPHAN_MOD_ACTIONS"
  expect_eq invalid_evidence_shape 0 "$INVALID_EVIDENCE"
  echo "public_tables=$(sqlval "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';")"
  echo ""

  echo "Config/secrets are environment-owned: verify DATABASE_URL, JWT_SECRET, MAIL_API_KEY,"
  echo "MODERATOR_JWT_SECRET, MODERATION_IP_ALLOWLIST, EMAIL_PREFERENCES_SECRET, SENTRY_DSN"
  echo "and METRICS_TOKEN separately."
  echo ""
  if [[ "$FAILED" -ne 0 ]]; then
    echo "RESULT=FAIL"
  else
    echo "RESULT=PASS"
  fi
} > "$REPORT"
cat "$REPORT"

if [[ "$FAILED" -ne 0 ]]; then
  echo "[drill] result: FAIL; report: $REPORT" >&2
  exit 1
fi

echo "[drill] result: PASS; report: $REPORT"
