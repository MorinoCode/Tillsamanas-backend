#!/usr/bin/env bash
# Disaster-recovery rehearsal on a clean, disposable environment.
#
# It copies only what an operator would actually have after a host loss — the
# encrypted database archive and sidecars, the encrypted uploads archive and
# the encryption key — into a fresh directory, restores them into an empty
# PostgreSQL container, boots the API from the image recorded by `run.sh
# build`, and runs /api/ready, restored login/feed and a real chat.
#
# What this proves: the artifact is self-sufficient and the image serves it.
# What it does NOT prove: that a real host loss is survivable — that rehearsal
# belongs on a fresh VM in Staging, because this host already has Docker, the
# source tree and the image cache.
#
# Usage:
#   BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/backup.key \
#     bash backend/scripts/dr/rehearse-local.sh
#
# Optional:
#   BACKUP_FILE=backups/....dump.enc   archive to restore (default: newest)
#   DRILL_LOGIN_EMAIL / DRILL_LOGIN_PASSWORD
#                                      a restored member, exercises login on
#                                      restored data (both or neither)
#   DR_API_IMAGE=<tag|id>              override the recorded backend image
#   DR_API_PORT=4330                   loopback port for the drill API
#   DR_KEEP=1                          leave the drill stack running for inspection
#   DR_LOG=0                           do not write .ci/dr-*.log evidence
#
# The project name is fixed to `tillsamanas-dr`; it never touches the normal
# `backend` compose project, its volumes, or its database. The stack, its
# volumes and the copied artifacts are removed on success and on failure
# (unless DR_KEEP=1).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
ROOT_DIR="$(cd "$BACKEND_DIR/.." && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/compose.yml"
DRILL_PROJECT="tillsamanas-dr"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DRILL_BASE="${DR_DRILL_DIR:-$BACKEND_DIR/.drill}"
DRILL_DIR="$DRILL_BASE/$STAMP"
ARTIFACT_DIR="$DRILL_DIR/artifacts"
ENV_FILE="$DRILL_DIR/dr.env"
RESTORE_LOG="$DRILL_DIR/restore.log"
API_PORT="${DR_API_PORT:-4330}"
KEEP="${DR_KEEP:-0}"
API_IMAGE=""
DB_USER="drill"
DB_NAME="tillsamanas_drill"
DB_PASSWORD=""

log() { printf '[dr] %s\n' "$*"; }
die() { printf '[dr] ERROR: %s\n' "$*" >&2; exit 1; }

case "$DRILL_PROJECT" in
  tillsamanas-dr*) ;;
  *) die "refusing to target compose project '$DRILL_PROJECT'" ;;
esac
case "$API_PORT" in
  '' | *[!0-9]*) die "DR_API_PORT must be numeric, got '$API_PORT'" ;;
esac

docker info >/dev/null 2>&1 || die "Docker daemon is not running"

# Convert a Windows path from the environment (for example C:\Users\...\key)
# into the POSIX form Git Bash tools understand before taking its dirname.
to_posix() {
  local p="$1"
  if command -v cygpath >/dev/null 2>&1; then
    case "$p" in
      [A-Za-z]:[\\/]*) cygpath -u "$p" && return 0 ;;
    esac
  fi
  printf '%s' "$p"
}

abspath() {
  local p
  p="$(to_posix "$1")"
  case "$p" in
    /*) ;;
    *) p="$PWD/$p" ;;
  esac
  if [[ -d "$p" ]]; then
    (cd "$p" && pwd)
  else
    printf '%s/%s\n' "$(cd "$(dirname "$p")" && pwd)" "$(basename "$p")"
  fi
}

# Docker Desktop needs a native path inside compose interpolation; MSYS does
# not translate values carried in environment variables.
docker_path() {
  local p="$1"
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$p"
  else
    printf '%s' "$p"
  fi
}

if [[ -n "${DRILL_LOGIN_EMAIL:-}" && -z "${DRILL_LOGIN_PASSWORD:-}" ]] ||
  [[ -z "${DRILL_LOGIN_EMAIL:-}" && -n "${DRILL_LOGIN_PASSWORD:-}" ]]; then
  die "DRILL_LOGIN_EMAIL and DRILL_LOGIN_PASSWORD must be set together"
fi

# --- the artifact an operator would have -------------------------------------
BACKUP_INPUT="${BACKUP_FILE:-}"
if [[ -z "$BACKUP_INPUT" ]]; then
  BACKUP_INPUT="$(ls -1t "$BACKEND_DIR"/backups/*.dump.enc 2>/dev/null | head -1 || true)"
fi
[[ -n "$BACKUP_INPUT" ]] \
  || die "no encrypted backup found; make one with scripts/backup/backup-db.sh or set BACKUP_FILE"
BACKUP_FILE="$(abspath "$BACKUP_INPUT")"
[[ -f "$BACKUP_FILE" ]] || die "backup not found: $BACKUP_FILE"
BACKUP_NAME="$(basename "$BACKUP_FILE")"
UPLOADS_FILE="${UPLOADS_BACKUP:-${BACKUP_FILE%.enc}.uploads.tar.gz.enc}"
UPLOADS_FILE="$(abspath "$UPLOADS_FILE")"
UPLOADS_NAME="$(basename "$UPLOADS_FILE")"

for suffix in .sha256 .hmac .manifest .manifest.hmac; do
  [[ -f "$BACKUP_FILE$suffix" ]] || die "missing $BACKUP_FILE$suffix"
  [[ -f "$UPLOADS_FILE$suffix" ]] || die "missing $UPLOADS_FILE$suffix"
done

[[ -n "${BACKUP_ENCRYPTION_KEY_FILE:-}" ]] \
  || die "BACKUP_ENCRYPTION_KEY_FILE is required to restore $BACKUP_NAME"
KEY_CURRENT_HOST="$(abspath "$BACKUP_ENCRYPTION_KEY_FILE")"
[[ -r "$KEY_CURRENT_HOST" ]] || die "backup key is not readable: $KEY_CURRENT_HOST"
KEY_PREVIOUS_HOST="$KEY_CURRENT_HOST"
if [[ -n "${BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS:-}" ]]; then
  KEY_PREVIOUS_HOST="$(abspath "$BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS")"
  [[ -r "$KEY_PREVIOUS_HOST" ]] || die "previous backup key is not readable: $KEY_PREVIOUS_HOST"
fi

# --- the recorded API image, never a fresh build -----------------------------
if [[ -n "${DR_API_IMAGE:-}" ]]; then
  API_IMAGE="$DR_API_IMAGE"
else
  IDS_FILE="$ROOT_DIR/.ci/image-ids.txt"
  [[ -f "$IDS_FILE" ]] \
    || die "missing .ci/image-ids.txt; run 'bash backend/scripts/ci/run.sh build' so the rehearsal uses the recorded API image"
  API_IMAGE="$(awk '$1 ~ /(^|-)backend$/ { print $2; exit }' "$IDS_FILE")"
  [[ -n "$API_IMAGE" ]] || die ".ci/image-ids.txt has no backend image ID"
fi
docker image inspect "$API_IMAGE" >/dev/null 2>&1 \
  || die "API image '$API_IMAGE' is not present locally; run 'bash backend/scripts/ci/run.sh build'"
# Pin the exact image ID: a tag rebuilt between build and rehearsal must not
# silently change what is being tested.
API_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$API_IMAGE")"
IMAGE_HEALTHCHECK="$(docker image inspect --format '{{json .Config.Healthcheck.Test}}' "$API_IMAGE_ID")"
[[ "$IMAGE_HEALTHCHECK" == *'/api/ready'* ]] \
  || die "API image $API_IMAGE_ID healthcheck is not /api/ready: ${IMAGE_HEALTHCHECK:-missing}"
RESTORE_IMAGE="${DR_RESTORE_IMAGE:-postgres:16}"

# --- isolated workspace ------------------------------------------------------
if [[ "${DR_LOG:-1}" == "1" ]]; then
  mkdir -p "$ROOT_DIR/.ci"
fi
mkdir -p "$ARTIFACT_DIR"
chmod 700 "$DRILL_BASE" "$DRILL_DIR" 2>/dev/null || true
cp "$BACKUP_FILE" "$ARTIFACT_DIR/"
for suffix in .sha256 .hmac .manifest .manifest.hmac; do
  cp "$BACKUP_FILE$suffix" "$ARTIFACT_DIR/"
done
cp "$UPLOADS_FILE" "$ARTIFACT_DIR/"
for suffix in .sha256 .hmac .manifest .manifest.hmac; do
  cp "$UPLOADS_FILE$suffix" "$ARTIFACT_DIR/"
done

# A random drill-only password: this database is thrown away, and the backup
# credentials are never reused for it.
DB_PASSWORD="$(node -e "process.stdout.write(require('crypto').randomBytes(16).toString('hex'))")"
[[ -n "$DB_PASSWORD" ]] || die "could not generate a drill database password"

{
  cat "$BACKEND_DIR/.env.ci"
  printf '\n# Generated by scripts/dr/rehearse-local.sh; disposable drill only.\n'
  printf 'NODE_ENV=production\n'
  printf 'PORT=4000\n'
  printf 'DATABASE_URL=postgresql://%s:%s@postgres:5432/%s?schema=public&connection_limit=5&pool_timeout=10\n' \
    "$DB_USER" "$DB_PASSWORD" "$DB_NAME"
  printf 'REDIS_URL=\n'
  printf 'EMAIL_WORKER=off\n'
} >"$ENV_FILE"
chmod 600 "$ENV_FILE"

export DR_API_IMAGE="$API_IMAGE_ID"
export DR_RESTORE_IMAGE="$RESTORE_IMAGE"
export DR_DB_USER="$DB_USER"
export DR_DB_PASSWORD="$DB_PASSWORD"
export DR_DB_NAME="$DB_NAME"
export DR_ARTIFACT_DIR="$(docker_path "$ARTIFACT_DIR")"
export DR_BACKUP_NAME="$BACKUP_NAME"
export DR_UPLOADS_NAME="$UPLOADS_NAME"
export DR_KEY_CURRENT="$(docker_path "$KEY_CURRENT_HOST")"
export DR_KEY_PREVIOUS="$(docker_path "$KEY_PREVIOUS_HOST")"
export DR_ENV_FILE="$(docker_path "$ENV_FILE")"
export DR_API_PORT="$API_PORT"

COMPOSE_FILE_NATIVE="$(docker_path "$COMPOSE_FILE")"
ENV_FILE_NATIVE="$(docker_path "$ENV_FILE")"

compose() {
  docker compose \
    --project-name "$DRILL_PROJECT" \
    --env-file "$ENV_FILE_NATIVE" \
    -f "$COMPOSE_FILE_NATIVE" \
    "$@"
}

assert_no_leftovers() {
  local label="$1" containers volumes
  containers="$(docker ps -aq --filter "label=com.docker.compose.project=$DRILL_PROJECT" 2>/dev/null || true)"
  volumes="$(docker volume ls -q --filter "label=com.docker.compose.project=$DRILL_PROJECT" 2>/dev/null || true)"
  if [[ -n "$containers$volumes" ]]; then
    die "$label: drill leftovers remain (containers='$containers' volumes='$volumes')"
  fi
}

cleanup() {
  local status=$?
  trap - EXIT
  if [[ "$KEEP" == "1" ]]; then
    log "DR_KEEP=1: leaving project $DRILL_PROJECT running on http://127.0.0.1:$API_PORT"
    log "drill files kept in $DRILL_DIR; remove with: docker compose -p $DRILL_PROJECT down -v"
    exit "$status"
  fi
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  local containers volumes
  containers="$(docker ps -aq --filter "label=com.docker.compose.project=$DRILL_PROJECT" 2>/dev/null || true)"
  volumes="$(docker volume ls -q --filter "label=com.docker.compose.project=$DRILL_PROJECT" 2>/dev/null || true)"
  if [[ -n "$containers$volumes" ]]; then
    printf '[dr] ERROR: teardown left containers=%s volumes=%s\n' "$containers" "$volumes" >&2
    [[ "$status" -eq 0 ]] && status=1
  else
    log "teardown verified: no drill containers or volumes"
  fi
  rm -rf "$DRILL_DIR"
  rmdir "$DRILL_BASE" 2>/dev/null || true
  exit "$status"
}
trap cleanup EXIT

if curl -fsS --max-time 1 "http://127.0.0.1:$API_PORT/api/ready" >/dev/null 2>&1; then
  die "port $API_PORT already answers /api/ready; set DR_API_PORT to a free port"
fi

log "clean start: removing any previous $DRILL_PROJECT stack"
compose down -v --remove-orphans >/dev/null 2>&1 || true
assert_no_leftovers "clean start"

log "starting the empty PostgreSQL container"
if ! compose up -d --wait --wait-timeout 90 postgres; then
  compose logs --no-color postgres 2>/dev/null | tail -80 >&2 || true
  die "the empty PostgreSQL container did not become ready"
fi

log "restoring artifact $BACKUP_NAME (api image $API_IMAGE_ID)"
set +e
compose run --rm restore 2>&1 | tee "$RESTORE_LOG"
restore_status="${PIPESTATUS[0]}"
set -e
if [[ "$restore_status" -ne 0 ]]; then
  compose logs --no-color postgres 2>/dev/null | tail -40 >&2 || true
  die "restore job failed (exit $restore_status); see $RESTORE_LOG"
fi
grep -q '^RESTORE_RESULT=PASS$' "$RESTORE_LOG" \
  || die "restore job did not report RESTORE_RESULT=PASS"
RESTORE_SECONDS="$(sed -n 's/^RESTORE_SECONDS=//p' "$RESTORE_LOG" | tail -1)"
RESTORE_MS="$(sed -n 's/^RESTORE_MS=//p' "$RESTORE_LOG" | tail -1)"
[[ "$RESTORE_SECONDS" =~ ^[0-9]+([.][0-9]+)?$ ]] \
  || die "restore job did not report a numeric RESTORE_SECONDS"
[[ "$RESTORE_MS" =~ ^[0-9]+$ ]] || die "restore job did not report a numeric RESTORE_MS"
UPLOAD_FILES="$(sed -n 's/^UPLOAD_FILES=//p' "$RESTORE_LOG" | tail -1)"
ROWS_USER="$(sed -n 's/^ROWS_USER=//p' "$RESTORE_LOG" | tail -1)"
log "restore passed in ${RESTORE_SECONDS}s / ${RESTORE_MS}ms (users=$ROWS_USER uploads=${UPLOAD_FILES:-?})"

log "booting the API from $API_IMAGE_ID"
compose up -d --no-deps api

ready=0
for _ in $(seq 1 90); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$API_PORT/api/ready" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [[ "$ready" != "1" ]]; then
  compose logs --no-color api 2>/dev/null | tail -80 >&2 || true
  die "the API did not become ready on http://127.0.0.1:$API_PORT after 180s"
fi
log "API ready on http://127.0.0.1:$API_PORT"

LOGIN_MODE="disposable"
if [[ -n "${DRILL_LOGIN_EMAIL:-}" ]]; then
  LOGIN_MODE="restored"
fi
node "$SCRIPT_DIR/drill-smoke.mjs" "http://127.0.0.1:$API_PORT"

SUMMARY="$(printf 'RESULT=PASS backup=%s restore_seconds=%s restore_ms=%s users=%s uploads=%s api_image=%s login=%s port=%s finished=%s' \
  "$BACKUP_NAME" "$RESTORE_SECONDS" "$RESTORE_MS" "${ROWS_USER:-?}" "${UPLOAD_FILES:-?}" "$API_IMAGE_ID" "$LOGIN_MODE" "$API_PORT" \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"
printf '%s\n' "$SUMMARY"
if [[ "${DR_LOG:-1}" == "1" ]]; then
  printf '%s\n' "$SUMMARY" >"$ROOT_DIR/.ci/dr-rehearse-summary.txt"
  cp "$RESTORE_LOG" "$ROOT_DIR/.ci/dr-restore.log" 2>/dev/null || true
fi
