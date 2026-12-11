#!/usr/bin/env bash
# `npm run test:retention`: Phase 5 acceptance on a disposable PostgreSQL.
#
# The suite creates its own database container, applies every migration (so the
# new retention indexes are exercised), and refuses to run unless the database
# name starts with `tillsamanas_retention`. It never touches the developer's
# database or the compose stack.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${RETENTION_TEST_DB_PORT:-55634}"
DB_NAME="tillsamanas_retention_test"
PG_USER="retention"
CONTAINER="${RETENTION_TEST_CONTAINER:-tillsamanas-retention-test-$RANDOM}"
STARTED=0

log() { printf '[retention] %s\n' "$*"; }
die() { printf '[retention] ERROR: %s\n' "$*" >&2; exit 1; }

case "$CONTAINER" in
  tillsamanas-retention-test*) ;;
  *) die "RETENTION_TEST_CONTAINER must start with 'tillsamanas-retention-test' (refusing to remove another container)" ;;
esac
case "$DB_NAME" in
  tillsamanas_retention*) ;;
  *) die "refusing to use database '$DB_NAME'" ;;
esac

docker info >/dev/null 2>&1 || die "Docker daemon is not running"

cleanup() {
  # Only remove a container this run started. `--rm` normally removes it, but
  # an interrupted docker run must not leave a stray database behind.
  if [[ "$STARTED" == "1" ]]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  return 0
}
trap cleanup EXIT

PASSWORD="$(node -e "process.stdout.write(require('crypto').randomBytes(16).toString('hex'))")"
[[ -n "$PASSWORD" ]] || die "could not generate a disposable database password"

log "starting disposable PostgreSQL on 127.0.0.1:${PORT}"
docker run -d --rm --name "$CONTAINER" \
  -e POSTGRES_USER="$PG_USER" \
  -e POSTGRES_PASSWORD="$PASSWORD" \
  -e POSTGRES_DB="$DB_NAME" \
  -p "127.0.0.1:${PORT}:5432" \
  postgres:16-alpine >/dev/null \
  || die "could not start PostgreSQL (is port ${PORT} free? set RETENTION_TEST_DB_PORT)"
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

export DATABASE_URL="postgresql://${PG_USER}:${PASSWORD}@127.0.0.1:${PORT}/${DB_NAME}?schema=public"
export NODE_ENV=test
export RETENTION_TEST_DATABASE=1
# Explicit windows keep the suite independent of the developer's .env. The
# worker-child test inherits these values and re-parses them through config.
export RETENTION_SESSION_DAYS=30
export RETENTION_AUTH_TOKEN_DAYS=7
export RETENTION_READ_NOTIFICATION_DAYS=90
export RETENTION_UNREAD_NOTIFICATION_DAYS=365
export RETENTION_SENT_EMAIL_DAYS=90
export RETENTION_FAILED_EMAIL_DAYS=180
export RETENTION_DRY_RUN=0

cd "$ROOT"

log "applying all migrations to the disposable database"
npx prisma migrate deploy

# Ownership is a source-level invariant as well as a behavioural one: a future
# refactor must not add a second complaint/bounce-pruning path here. The
# behavioural suite below is the primary proof; this catches a direct new
# access early.
if grep -Eq '(prisma|tx)[[:space:]]*\.[[:space:]]*email(Complaint|Bounce)' src/services/retention.ts; then
  die "retention.ts must not prune EmailComplaint/EmailBounce; opsMonitor owns those windows"
fi
# The production scheduler is the only thing that makes retention run without
# an operator. Retention now runs in the post-alert maintenance pass, so check
# that the call is still wired and that the pass is actually started.
if ! grep -Eq 'runRetention\(\)' src/services/opsMonitor.ts; then
  die "opsMonitor.ts must schedule runRetention() so the daily prune runs"
fi
if ! grep -Eq '^[[:space:]]*runMaintenance\(\);' src/services/opsMonitor.ts; then
  die "opsMonitor.ts must start its maintenance pass"
fi

log "running retention acceptance suite"
npx tsx scripts/retention/run.ts

docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
STARTED=0
LEFTOVER="$(docker ps -aq --filter "name=^/${CONTAINER}$")"
[[ -z "$LEFTOVER" ]] || die "disposable container still exists: $LEFTOVER"
trap - EXIT

log "teardown verified: no disposable container"
printf 'RESULT=PASS\n'
