#!/usr/bin/env bash
# `npm run test:mail`: the email launch gate on a disposable database and API.
#
# The suite previously needed a developer to start an API by hand, which made
# adding it to `run.sh verify` a false promise. This wrapper starts both the
# database and the real server, then runs the HTTP/file-transport assertions.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${MAIL_TEST_API_PORT:-55637}"
DB_PORT="${MAIL_TEST_DB_PORT:-55636}"
DB_NAME="tillsamanas_mail_test"
PG_USER="mailgate"
CONTAINER="${MAIL_TEST_CONTAINER:-tillsamanas-mail-test-$RANDOM}"
MAIL_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-mail-test.XXXXXX")"
API_LOG="$MAIL_DIR/api.log"
STARTED=0
API_PID=""

log() { printf '[mail-gate] %s\n' "$*"; }
die() { printf '[mail-gate] ERROR: %s\n' "$*" >&2; exit 1; }

case "$CONTAINER" in
  tillsamanas-mail-test*) ;;
  *) die "MAIL_TEST_CONTAINER must start with 'tillsamanas-mail-test' (refusing to remove another container)" ;;
esac
case "$DB_NAME" in
  tillsamanas_mail*) ;;
  *) die "refusing to use database '$DB_NAME'" ;;
esac

docker info >/dev/null 2>&1 || die "Docker daemon is not running"

cleanup() {
  local code=$?
  if [[ -n "$API_PID" ]]; then
    kill "$API_PID" >/dev/null 2>&1 || true
    wait "$API_PID" >/dev/null 2>&1 || true
  fi
  if [[ "$code" != "0" && -f "$API_LOG" ]]; then
    printf '\n[mail-gate] API log (tail):\n' >&2
    tail -80 "$API_LOG" >&2 || true
  fi
  if [[ "$STARTED" == "1" ]]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  rm -rf "$MAIL_DIR"
  return "$code"
}
trap cleanup EXIT

PASSWORD="$(node -e "process.stdout.write(require('crypto').randomBytes(16).toString('hex'))")"
[[ -n "$PASSWORD" ]] || die "could not generate a disposable database password"

log "starting disposable PostgreSQL on 127.0.0.1:${DB_PORT}"
docker run -d --rm --name "$CONTAINER" \
  -e POSTGRES_USER="$PG_USER" \
  -e POSTGRES_PASSWORD="$PASSWORD" \
  -e POSTGRES_DB="$DB_NAME" \
  -p "127.0.0.1:${DB_PORT}:5432" \
  postgres:16-alpine >/dev/null \
  || die "could not start PostgreSQL (is port ${DB_PORT} free? set MAIL_TEST_DB_PORT)"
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

export DATABASE_URL="postgresql://${PG_USER}:${PASSWORD}@127.0.0.1:${DB_PORT}/${DB_NAME}?schema=public"
export NODE_ENV=test
export RATE_LIMITS_DISABLED=1
export MAIL_TRANSPORT=file
export MAIL_DIR
# This is a fake, loopback-only credential for the disposable test process.
export MAIL_WEBHOOK_SECRET="mail-gate-webhook-secret-not-a-real-secret"
export METRICS_TOKEN="mail-gate-metrics-token-not-a-real-secret"
export MAIL_CANARY_TO="canary@example.test"
export MAIL_CANARY_MAX_AGE_HOURS=26
export EMAIL_WORKER=off
# A developer .env may point at a real webhook; this disposable API must never
# be able to page that sink. The suite wires its own loopback sink explicitly.
export OPS_ALERT_WEBHOOK_URL=
export SENTRY_DSN=
export PORT="$PORT"
export E2E_ORIGIN="http://127.0.0.1:${PORT}"
export PUBLIC_API_URL="http://127.0.0.1:${PORT}/api/v1"

cd "$ROOT"

log "applying all migrations to the disposable database"
npx prisma migrate deploy

# Source invariants make an accidental unwiring visible in this gate instead of
# only after a day with no canary or a bounce table that grows forever.
CANARY_LINE=$(grep -n 'await startEmailCanary()' src/server.ts | head -1 | cut -d: -f1 || true)
OPS_LINE=$(grep -n 'startOpsMonitor()' src/server.ts | head -1 | cut -d: -f1 || true)
[[ -n "$CANARY_LINE" && -n "$OPS_LINE" && "$CANARY_LINE" -lt "$OPS_LINE" ]] \
  || die "server.ts must await startEmailCanary() before startOpsMonitor()"
grep -Eq 'pruneOldBounces\(\)' src/services/opsMonitor.ts \
  || die "opsMonitor.ts no longer prunes EmailBounce"

log "starting the API on 127.0.0.1:${PORT} with file mail transport"
node --import tsx src/server.ts >"$API_LOG" 2>&1 &
API_PID=$!

ready=0
for attempt in $(seq 1 60); do
  if curl -fsS --connect-timeout 2 --max-time 3 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != "1" ]]; then
  die "API did not become ready on 127.0.0.1:${PORT}"
fi

log "running the email launch-gate acceptance suite"
node --import tsx scripts/e2e/email-launch-gate.ts

kill "$API_PID" >/dev/null 2>&1 || true
wait "$API_PID" >/dev/null 2>&1 || true
API_PID=""

docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
STARTED=0
LEFTOVER="$(docker ps -aq --filter "name=^/${CONTAINER}$")"
[[ -z "$LEFTOVER" ]] || die "disposable container still exists: $LEFTOVER"

trap - EXIT
rm -rf "$MAIL_DIR"
log "teardown verified: no disposable container or API process"
printf 'RESULT=PASS\n'
