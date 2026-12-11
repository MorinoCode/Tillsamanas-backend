#!/usr/bin/env bash
# `npm run test:metrics`: Phase 6 acceptance on a disposable PostgreSQL.
#
# The suite starts the real Express app on a loopback port, scrapes
# `/api/metrics`, then kills the database container and proves the endpoint
# still answers 200 with `tillsamanas_db_up 0` while `/api/ready` turns 503.
# It never touches the developer's database or compose stack.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${METRICS_TEST_DB_PORT:-55635}"
DB_NAME="tillsamanas_metrics_test"
PG_USER="metrics"
CONTAINER="${METRICS_TEST_CONTAINER:-tillsamanas-metrics-test-$RANDOM}"
STARTED=0

log() { printf '[metrics] %s\n' "$*"; }
die() { printf '[metrics] ERROR: %s\n' "$*" >&2; exit 1; }

case "$CONTAINER" in
  tillsamanas-metrics-test*) ;;
  *) die "METRICS_TEST_CONTAINER must start with 'tillsamanas-metrics-test' (refusing to remove another container)" ;;
esac
case "$DB_NAME" in
  tillsamanas_metrics*) ;;
  *) die "refusing to use database '$DB_NAME'" ;;
esac

docker info >/dev/null 2>&1 || die "Docker daemon is not running"

cleanup() {
  # The suite kills the container itself; this is the interrupted-run guard.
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
  || die "could not start PostgreSQL (is port ${PORT} free? set METRICS_TEST_DB_PORT)"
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
export METRICS_TEST_DATABASE=1
export METRICS_TEST_CONTAINER="$CONTAINER"
# A fixed, fake token: this process is the only reader and the endpoint is
# loopback-only. It is not a production credential.
export METRICS_TOKEN="metrics-test-token-not-a-secret"
export RATE_LIMITS_DISABLED=1
# Keep config parsing independent of the developer's .env.
export RETENTION_SESSION_DAYS=30
export RETENTION_AUTH_TOKEN_DAYS=7
export RETENTION_READ_NOTIFICATION_DAYS=90
export RETENTION_UNREAD_NOTIFICATION_DAYS=365
export RETENTION_SENT_EMAIL_DAYS=90
export RETENTION_FAILED_EMAIL_DAYS=180
export RETENTION_DRY_RUN=1

cd "$ROOT"

log "applying all migrations to the disposable database"
npx prisma migrate deploy

# The scheduler contract is a source invariant: the interval 5xx/p95 rules only
# run if startOpsMonitor still drives the tick, and retention must stay scheduled
# (now from the post-alert maintenance pass).
if ! grep -Eq 'runRetention\(\)' src/services/opsMonitor.ts; then
  die "opsMonitor.ts lost its runRetention() call"
fi
if ! grep -Eq '^[[:space:]]*runMaintenance\(\);' src/services/opsMonitor.ts; then
  die "opsMonitor.ts no longer starts its maintenance pass"
fi

log "running metrics/correlation acceptance suite"
npx tsx scripts/metrics/run.ts

docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
STARTED=0
LEFTOVER="$(docker ps -aq --filter "name=^/${CONTAINER}$")"
[[ -z "$LEFTOVER" ]] || die "disposable container still exists: $LEFTOVER"

# The browser scrub policy is a pure TS module with no website dependencies, so
# the backend gate can run it with the same tsx already installed here. This is
# what keeps client scrub drift from passing every automated check.
log "running the browser Sentry scrub policy test"
npx tsx ../frontend/scripts/test-sentry-scrub.ts

trap - EXIT

log "teardown verified: no disposable container"
printf 'RESULT=PASS\n'
