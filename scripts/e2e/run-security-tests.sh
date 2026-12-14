#!/usr/bin/env bash
# `npm run test:e2e:security`: Phase 7 acceptance on a disposable PostgreSQL.
#
# The app is booted in-process by scripts/e2e/account-security.ts, so this
# wrapper only owns the database, the temporary mail directory and teardown.
# It never touches the developer's database, compose stack or mail directory.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${SECURITY_TEST_DB_PORT:-55636}"
DB_NAME="tillsamanas_security_test"
PG_USER="security"
CONTAINER="${SECURITY_TEST_CONTAINER:-tillsamanas-security-test-$RANDOM}"
MAIL_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-security-mail.XXXXXX")"
STARTED=0

log() { printf '[security] %s\n' "$*"; }
die() { printf '[security] ERROR: %s\n' "$*" >&2; exit 1; }

case "$CONTAINER" in
  tillsamanas-security-test*) ;;
  *) die "SECURITY_TEST_CONTAINER must start with 'tillsamanas-security-test' (refusing to remove another container)" ;;
esac
case "$DB_NAME" in
  tillsamanas_security*) ;;
  *) die "refusing to use database '$DB_NAME'" ;;
esac

docker info >/dev/null 2>&1 || die "Docker daemon is not running"

cleanup() {
  if [[ "$STARTED" == "1" ]]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  rm -rf "$MAIL_DIR" >/dev/null 2>&1 || true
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
  || die "could not start PostgreSQL (is port ${PORT} free? set SECURITY_TEST_DB_PORT)"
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
export SECURITY_TEST_DATABASE=1
export SECURITY_TEST_CONTAINER="$CONTAINER"
export RATE_LIMITS_DISABLED=1
export JWT_SECRET="security-e2e-jwt-secret-not-a-production-value-000000"
export PUBLIC_WEB_URL="http://localhost:3344"
export PUBLIC_API_URL="http://localhost:4000/api/v1"
export CORS_ORIGIN="http://localhost:3344"
export MODERATION_IP_ALLOWLIST="127.0.0.1"
export MODERATOR_MFA_KEY="security-e2e-moderator-mfa-key-not-production-000"
export MEMBER_MFA_KEY="security-e2e-member-mfa-key-not-production-00000"
export WEBAUTHN_RP_ID="localhost"
export WEBAUTHN_ORIGIN="http://localhost:3344"
export MAIL_TRANSPORT=file
export MAIL_DIR="$MAIL_DIR"
export EMAIL_WORKER=on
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

log "running account-security acceptance suite"
npx tsx scripts/e2e/account-security.ts

log "running rate-limit proof with the limiter enabled"
RATE_LIMITS_DISABLED=0 npx tsx scripts/e2e/account-security-rate-limit.ts

docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
STARTED=0
LEFTOVER="$(docker ps -aq --filter "name=^/${CONTAINER}$")"
[[ -z "$LEFTOVER" ]] || die "disposable container still exists: $LEFTOVER"
rm -rf "$MAIL_DIR"
trap - EXIT

log "teardown verified: no disposable container and no fixture mail directory"
printf 'RESULT=PASS\n'
