#!/usr/bin/env bash
# Phase 3 database gate: prove migrations run against a copy of real data.
#
#   1. start a disposable PostgreSQL (Docker, 127.0.0.1 only);
#   2. newest backups/*.dump.enc (verified, decrypted, restored) — or, when no
#      backup exists, a fresh migrated database explicitly labelled SNAPSHOT=seeded;
#   3. `prisma migrate deploy` -> `migrate status` with no pending migration;
#   4. `prisma migrate diff --from-schema-datasource ... --exit-code` -> zero drift;
#   5. a read/write smoke on a real table;
#   6. teardown, asserted.
#
# A seeded run is NOT production evidence; the log says so and must not be
# reported as a restore proof.
#
# Usage:
#   bash scripts/ci/migrate-from-snapshot.sh
#   BACKUP_FILE=backups/....dump.enc BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/key \
#     bash scripts/ci/migrate-from-snapshot.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INVOKE_DIR="$PWD"
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
BACKUP_FILE="${BACKUP_FILE:-}"
# Resolve a relative BACKUP_DIR/BACKUP_FILE before changing directory, otherwise running
# from the repo root would look in backend/backend/backups and silently take
# the seeded path instead of restoring the backup that was named.
case "$BACKUP_DIR" in
  /*|[A-Za-z]:*) ;;
  *) BACKUP_DIR="$INVOKE_DIR/$BACKUP_DIR" ;;
esac
if [[ -n "$BACKUP_FILE" && "$BACKUP_FILE" != /* && "$BACKUP_FILE" != [A-Za-z]:* ]]; then
  BACKUP_FILE="$INVOKE_DIR/$BACKUP_FILE"
fi
# All prisma paths below are relative to backend/; the npm script already runs
# there, and this keeps a direct `bash backend/scripts/...` call correct too.
cd "$ROOT"
DB_NAME="${MIGRATION_GATE_DB:-migration_gate}"
PG_USER="migration_gate"
PORT="${MIGRATION_GATE_PORT:-4217}"
IMAGE="${MIGRATION_GATE_IMAGE:-postgres:16-alpine}"
CONTAINER="${MIGRATION_GATE_CONTAINER:-tillsamanas-migration-gate-$RANDOM}"
DUMP_TMP=""
ENV_FILE=""
PROBE_DIR=""
SNAPSHOT_KIND=""
STARTED=0

log() { printf '[migrate-gate] %s\n' "$*"; }
die() { printf '[migrate-gate] ERROR: %s\n' "$*" >&2; exit 1; }

case "$CONTAINER" in
  tillsamanas-migration-gate*) ;;
  *) die "MIGRATION_GATE_CONTAINER must start with 'tillsamanas-migration-gate' (refusing to remove another container)" ;;
esac

docker info >/dev/null 2>&1 || die "Docker daemon is not running"

PASSWORD="$(openssl rand -hex 16)"
SCRATCH_URL="postgresql://${PG_USER}:${PASSWORD}@127.0.0.1:${PORT}/${DB_NAME}?schema=public"
PG_URL="postgresql://${PG_USER}:${PASSWORD}@127.0.0.1:${PORT}/${DB_NAME}"

# The gate must never be the developer's or production database.
if [[ -n "${DATABASE_URL:-}" && "${DATABASE_URL%%\?*}" == "$PG_URL" ]]; then
  die "refusing to run against DATABASE_URL; the gate owns a disposable database"
fi

cleanup() {
  # Only remove a container this run actually started. If docker run failed
  # because the name already exists, that container belongs to someone else.
  if [[ "$STARTED" == "1" ]]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  # Must return 0: this runs both from an explicit call and from the EXIT
  # trap, and a false [[ ]] under `set -e` would abort the seeded path.
  if [[ -n "$DUMP_TMP" ]]; then
    rm -f "$DUMP_TMP"
  fi
  if [[ -n "$ENV_FILE" ]]; then
    rm -f "$ENV_FILE"
  fi
  if [[ -n "$PROBE_DIR" ]]; then
    rm -rf "$PROBE_DIR"
  fi
  return 0
}
trap cleanup EXIT

psql_gate() {
  docker exec -i "$CONTAINER" psql -U "$PG_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 "$@"
}

# Keep the disposable database password out of docker argv. The 0600 env
# file is readable only by this gate user and removed by cleanup().
ENV_FILE="$(mktemp "${TMPDIR:-/tmp}/tillsamanas-migrate-env.XXXXXX")"
chmod 600 "$ENV_FILE"
printf 'POSTGRES_PASSWORD=%s\n' "$PASSWORD" > "$ENV_FILE"

log "starting disposable PostgreSQL on 127.0.0.1:${PORT}"
docker run -d --rm --name "$CONTAINER" \
  -e POSTGRES_USER="$PG_USER" \
  --env-file "$ENV_FILE" \
  -e POSTGRES_DB="$DB_NAME" \
  -p "127.0.0.1:${PORT}:5432" \
  "$IMAGE" >/dev/null \
  || die "could not start PostgreSQL (is port ${PORT} free? set MIGRATION_GATE_PORT)"
STARTED=1

for attempt in $(seq 1 60); do
  if docker exec "$CONTAINER" pg_isready -U "$PG_USER" -d "$DB_NAME" >/dev/null 2>&1; then
    break
  fi
  if [[ "$attempt" == "60" ]]; then
    docker logs "$CONTAINER" >&2 || true
    die "PostgreSQL did not become ready"
  fi
  sleep 1
done

if [[ -z "$BACKUP_FILE" ]]; then
  BACKUP_FILE="$(ls -1t "$BACKUP_DIR"/*.dump.enc 2>/dev/null | head -1 || true)"
fi

if [[ -n "$BACKUP_FILE" ]]; then
  [[ -f "$BACKUP_FILE" ]] || die "backup not found: $BACKUP_FILE"
  [[ -f "$BACKUP_FILE.sha256" ]] || die "missing checksum sidecar for $BACKUP_FILE"
  [[ -f "$BACKUP_FILE.hmac" ]] || die "missing HMAC sidecar for $BACKUP_FILE"
  [[ -n "${BACKUP_ENCRYPTION_KEY_FILE:-}" && -r "$BACKUP_ENCRYPTION_KEY_FILE" ]] \
    || die "BACKUP_ENCRYPTION_KEY_FILE is required to restore $BACKUP_FILE (refusing to fall back silently)"
  if [[ -n "${BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS:-}" && ! -r "$BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS" ]]; then
    die "BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS is set but not readable"
  fi

  log "verifying checksum and HMAC before decryption"
  # Compare digests instead of `sha256sum -c`: a sidecar written inside a
  # container records an absolute container path that does not exist on the
  # host, while the digest itself is portable.
  expected_sha="$(awk 'NR == 1 { print $1 }' "$BACKUP_FILE.sha256")"
  actual_sha="$(sha256sum "$BACKUP_FILE" | awk '{ print $1 }')"
  [[ -n "$expected_sha" && "$expected_sha" == "$actual_sha" ]] \
    || die "sha256 mismatch for $BACKUP_FILE"
  # shellcheck source=../backup/backup-crypto.sh
  source "$ROOT/scripts/backup/backup-crypto.sh"
  # A backup made before a rotation is still restorable while its previous key
  # is kept; one signed by neither key fails before decryption.
  KEY_SOURCE="$(backup_resolve_key "$BACKUP_FILE" "$BACKUP_FILE.hmac")" \
    || die "HMAC mismatch for $BACKUP_FILE (tried the current and previous backup keys)"

  KEY_FILE="$KEY_SOURCE"
  if command -v cygpath >/dev/null 2>&1; then
    KEY_FILE="$(cygpath -m "$KEY_FILE")"
  fi
  DUMP_TMP="$(mktemp "${TMPDIR:-/tmp}/tillsamanas-migrate.XXXXXX.dump")"
  log "decrypting $(basename "$BACKUP_FILE")"
  openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$KEY_FILE" \
    -in "$BACKUP_FILE" -out "$DUMP_TMP"

  log "restoring into the disposable database"
  # The dump is schema-scoped, and pg_dump omits CREATE EXTENSION from schema
  # dumps. Restore in sections, install pg_trgm between pre-data and post-data
  # (the GIN indexes depend on it), and abort on the first error instead of
  # pg_restore's default "warnings, exit 0".
  psql_gate -c 'DROP SCHEMA IF EXISTS public CASCADE' >/dev/null
  docker exec -i "$CONTAINER" pg_restore -U "$PG_USER" -d "$DB_NAME" \
    --no-owner --no-acl --section=pre-data --exit-on-error --single-transaction < "$DUMP_TMP"
  # The only extension used by prisma/migrations today; a schema-scoped dump
  # does not carry CREATE EXTENSION, so extend this line when a migration adds
  # another extension (the restore drill has the same rule).
  psql_gate -c 'CREATE EXTENSION IF NOT EXISTS pg_trgm' >/dev/null
  docker exec -i "$CONTAINER" pg_restore -U "$PG_USER" -d "$DB_NAME" \
    --no-owner --no-acl --section=data --exit-on-error --single-transaction < "$DUMP_TMP"
  docker exec -i "$CONTAINER" pg_restore -U "$PG_USER" -d "$DB_NAME" \
    --no-owner --no-acl --section=post-data --exit-on-error --single-transaction < "$DUMP_TMP"
  SNAPSHOT_KIND="backup"
  log "SNAPSHOT=backup $(basename "$BACKUP_FILE")"
else
  SNAPSHOT_KIND="seeded"
  log "SNAPSHOT=seeded (no backups/*.dump.enc found)"
  log "This proves migrations on a seeded database, NOT on production data."
fi

log "applying migrations to the restored database"
DATABASE_URL="$SCRATCH_URL" npx prisma migrate deploy

log "checking migrate status"
if ! STATUS="$(DATABASE_URL="$SCRATCH_URL" npx prisma migrate status 2>&1)"; then
  printf '%s\n' "$STATUS"
  die "prisma migrate status failed"
fi
printf '%s\n' "$STATUS"
grep -qi "up to date" <<<"$STATUS" || die "migrate status did not report an up-to-date schema"
if grep -qi "not yet been applied" <<<"$STATUS"; then
  die "migrate status reports pending migrations"
fi

log "checking schema drift (migrations vs schema.prisma)"
# The scratch URL is passed only through the process environment; the Prisma
# process argv must never carry the password-bearing URL.
if ! DIFF="$(DATABASE_URL="$SCRATCH_URL" npx prisma migrate diff \
  --from-schema-datasource prisma/schema.prisma \
  --to-schema-datamodel prisma/schema.prisma \
  --exit-code 2>&1)"; then
  printf '%s\n' "$DIFF"
  die "schema drift detected: the database built from migrations differs from schema.prisma"
fi
printf '%s\n' "$DIFF"

log "smoke: reading restored rows"
for table in User Event Message EmailOutbox; do
  count="$(psql_gate -tAc "SELECT count(*) FROM \"$table\"")"
  [[ "$count" =~ ^[0-9]+$ ]] || die "cannot read $table"
  log "rows $table=$count"
done
if [[ "$SNAPSHOT_KIND" == "backup" ]]; then
  # A fully migrated but empty dump would otherwise pass as restore evidence.
  users="$(psql_gate -tAc 'SELECT count(*) FROM "User"')"
  [[ "$users" =~ ^[0-9]+$ && "$users" -ge 1 ]] \
    || die "restored backup has ${users:-?} User rows; an empty database is not a restore proof"
fi
exists="$(psql_gate -tAc "SELECT to_regclass('public.\"EmailOutbox\"') IS NOT NULL")"
[[ "$exists" == "t" ]] || die "EmailOutbox is missing after deploy"

log "smoke: write/update/delete on a real table"
SMOKE_KEY="migration-gate-$(date -u +%s)-$$"
psql_gate -c "INSERT INTO \"EmailOutbox\" (id, \"to\", subject, text, kind, \"dedupeKey\") VALUES (gen_random_uuid()::text, 'gate@example.test', 'migration gate', 'write smoke', 'migration_gate', '${SMOKE_KEY}')" >/dev/null
state="$(psql_gate -tAc "SELECT status FROM \"EmailOutbox\" WHERE \"dedupeKey\" = '${SMOKE_KEY}'")"
[[ "$state" == "PENDING" ]] || die "inserted row is not readable (status='${state}')"
psql_gate -c "UPDATE \"EmailOutbox\" SET status = 'SENT', \"sentAt\" = now() WHERE \"dedupeKey\" = '${SMOKE_KEY}'" >/dev/null
state="$(psql_gate -tAc "SELECT status FROM \"EmailOutbox\" WHERE \"dedupeKey\" = '${SMOKE_KEY}'")"
[[ "$state" == "SENT" ]] || die "update did not persist (status='${state}')"
psql_gate -c "DELETE FROM \"EmailOutbox\" WHERE \"dedupeKey\" = '${SMOKE_KEY}'" >/dev/null
left="$(psql_gate -tAc "SELECT count(*) FROM \"EmailOutbox\" WHERE \"dedupeKey\" = '${SMOKE_KEY}'")"
[[ "$left" == "0" ]] || die "smoke row was not deleted"

# Every earlier deploy is a no-op on a restored database (the dump already has
# all applied migrations). Apply one additive probe migration to prove that a
# *pending* migration really runs against the restored data, using a temporary
# copy so the repository's migration history is never touched.
log "smoke: a pending migration applies to this database"
PROBE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-probe.XXXXXX")"
cp "$ROOT/prisma/schema.prisma" "$PROBE_DIR/schema.prisma"
cp -R "$ROOT/prisma/migrations" "$PROBE_DIR/migrations"
mkdir -p "$PROBE_DIR/migrations/99999999999999_migration_gate_probe"
printf 'CREATE TABLE "_migration_gate_probe" ("id" TEXT NOT NULL PRIMARY KEY);\n' \
  > "$PROBE_DIR/migrations/99999999999999_migration_gate_probe/migration.sql"
DATABASE_URL="$SCRATCH_URL" npx prisma migrate deploy --schema "$PROBE_DIR/schema.prisma"
probe="$(psql_gate -tAc "SELECT to_regclass('public.\"_migration_gate_probe\"') IS NOT NULL")"
[[ "$probe" == "t" ]] || die "the probe migration did not apply to the restored database"
log "PENDING_MIGRATION_APPLIED=_migration_gate_probe"

cleanup
trap - EXIT
leftover="$(docker ps -aq --filter "name=^/${CONTAINER}$")"
[[ -z "$leftover" ]] || die "the disposable container still exists: $leftover"

log "RESULT=PASS snapshot=${SNAPSHOT_KIND}"
