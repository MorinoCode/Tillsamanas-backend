#!/usr/bin/env bash
# `npm run test:account-safety`: the two-account and safety acceptance suites.
#
# Both suites talk to a real API over HTTP and share a disposable PostgreSQL
# database. This wrapper owns the database and the API process, so CI and a
# developer run exactly the same steps and teardown.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${ACCOUNT_TEST_API_PORT:-55640}"
DB_PORT="${ACCOUNT_TEST_DB_PORT:-55641}"
DB_NAME="tillsamanas_account_test"
PG_USER="accountgate"
CONTAINER="${ACCOUNT_TEST_CONTAINER:-tillsamanas-account-test-$RANDOM}"
MAIL_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-account-mail.XXXXXX")"
API_LOG="$MAIL_DIR/api.log"
STARTED=0
API_PID=""

log() { printf '[account-safety] %s\n' "$*"; }
die() { printf '[account-safety] ERROR: %s\n' "$*" >&2; exit 1; }

case "$CONTAINER" in
  tillsamanas-account-test*) ;;
  *) die "ACCOUNT_TEST_CONTAINER must start with 'tillsamanas-account-test' (refusing to remove another container)" ;;
esac
case "$DB_NAME" in
  tillsamanas_account*) ;;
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
    printf '\n[account-safety] API log (tail):\n' >&2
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
  || die "could not start PostgreSQL (is port ${DB_PORT} free? set ACCOUNT_TEST_DB_PORT)"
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
export PORT="$PORT"
export RATE_LIMITS_DISABLED=1
export E2E_ORIGIN="http://127.0.0.1:${PORT}"
export PUBLIC_API_URL="http://127.0.0.1:${PORT}/api/v1"
export PUBLIC_WEB_URL="http://127.0.0.1:3344"
export CORS_ORIGIN="http://127.0.0.1:3344"
export JWT_SECRET="account-safety-jwt-secret-not-a-production-value-000"
export MODERATOR_JWT_SECRET="account-safety-moderator-jwt-secret-not-production"
export APPEAL_SECRET="account-safety-appeal-secret-not-production-000"
export EMAIL_PREFERENCES_SECRET="account-safety-email-prefs-secret-not-production"
export MODERATION_IP_ALLOWLIST="127.0.0.1"
# The suites call the API directly, so a spoofed X-Forwarded-For must not be
# trusted. A trusted loopback proxy would make the spoof check see the header.
# Set an explicit empty value so the developer's .env cannot change the result.
export MODERATION_TRUSTED_PROXY_IPS=""
# One API process is enough; do not inherit a developer Redis or cookie mode.
export REDIS_URL=""
export AUTH_REFRESH_COOKIE=0
export SAFETY_SLA_OWNER="Nightly safety owner"
export SAFETY_SLA_BACKUP="Nightly safety backup"
export SAFETY_ESCALATION_EMAIL="safety@example.test"
export REPORT_NOTIFICATION_EMAIL="reports@example.test"
export MAIL_TRANSPORT=file
export MAIL_DIR
export MAIL_FROM="Tillsamman <no-reply@example.test>"
export EMAIL_WORKER=on
export MAIL_CANARY_DISABLED=1
export RETENTION_DRY_RUN=1
export SENTRY_DSN=
export OPS_ALERT_WEBHOOK_URL=

cd "$ROOT"

log "applying all migrations to the disposable database"
npx prisma migrate deploy

log "starting the API on 127.0.0.1:${PORT}"
node --import tsx src/server.ts >"$API_LOG" 2>&1 &
API_PID=$!

ready=0
for attempt in $(seq 1 90); do
  if curl -fsS --connect-timeout 2 --max-time 3 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != "1" ]]; then
  die "API did not become ready on 127.0.0.1:${PORT}"
fi

log "running the two-account acceptance suite"
npm run test:e2e

log "running the safety/access acceptance suite"
npm run test:safety

log "running the event management acceptance suite"
npm run test:event-management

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
