#!/usr/bin/env bash
# Phase 2 gate: one artifact, two real API replicas, sticky LB, Redis adapter.
#
#   bash test/two-replica/run.sh              # positive gate + negative control
#   bash test/two-replica/run.sh --no-redis   # demo: both APIs without Redis (must fail)
#
# Everything is a separate Compose project on its own ports, so it never
# touches `tillsamanas-ci` (4100/3444) or the developer's stack:
#   4210 LB, 4212 api-a, 4213 api-b, 4214 Postgres.
#
# The default run is the gate:
#   1. positive: sticky HTTP + Socket.IO polling→websocket, delivery, read
#      receipt and hidden suppression across the two replicas;
#   2. negative control: recreate BOTH APIs with REDIS_URL empty and require the
#      cross-replica assertion to fail. A control that passes is a broken gate.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
ROOT_DIR="$(cd "$BACKEND_DIR/.." && pwd)"
CI_DIR="$ROOT_DIR/.ci"
LOG_DIR="$CI_DIR/logs"
PROJECT="${TWO_REPLICA_PROJECT:-tillsamanas-two-replica}"
LB_PORT="${TWO_REPLICA_LB_PORT:-4210}"
A_PORT="${TWO_REPLICA_A_PORT:-4212}"
B_PORT="${TWO_REPLICA_B_PORT:-4213}"
PG_PORT="${TWO_REPLICA_PG_PORT:-4214}"
DB_NAME="tillsamanas_two_replica"
export TWO_REPLICA_DB_PASSWORD="${TWO_REPLICA_DB_PASSWORD:-two-replica-local-only}"
DATABASE_URL="postgresql://tillsamanas_admin:${TWO_REPLICA_DB_PASSWORD}@127.0.0.1:${PG_PORT}/${DB_NAME}?schema=public"
COMPOSE=(docker compose --project-name "$PROJECT" -f "$SCRIPT_DIR/compose.yml")
MODE="${1:-gate}"

mkdir -p "$LOG_DIR"
if [[ "${CI_LOG:-1}" == "1" ]]; then
  exec > >(tee -a "$LOG_DIR/two-replica.log") 2>&1
fi
cd "$BACKEND_DIR"

log() { printf '[two-replica] %s\n' "$*"; }
die() { printf '[two-replica] ERROR: %s\n' "$*" >&2; exit 1; }

# `down -v` removes volumes. Never let an override point it at another project.
case "$PROJECT" in
  tillsamanas-two-replica*) ;;
  *) die "TWO_REPLICA_PROJECT must start with 'tillsamanas-two-replica' (refusing to remove another project's volumes)" ;;
esac

case "$MODE" in
  gate|--no-redis) ;;
  *) die "unknown mode '$MODE' (use no argument for the gate, or --no-redis)" ;;
esac

compose() { "${COMPOSE[@]}" "$@"; }

docker_ready() {
  if ! docker info >/dev/null 2>&1; then
    cat >&2 <<'MSG'
[two-replica] Docker daemon is not running.
[two-replica] Windows: start Docker Desktop and wait until `docker info` succeeds.
[two-replica] Linux: start docker (for example `systemctl start docker`) and retry.
MSG
    exit 2
  fi
}

wait_ready() {
  local url="$1" attempts="${2:-60}" _
  for _ in $(seq 1 "$attempts"); do
    if curl -fsS --connect-timeout 2 --max-time 3 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_all_ready() {
  wait_ready "http://127.0.0.1:${A_PORT}/api/ready" || {
    compose logs --no-color api-a | tail -60 >&2 || true
    die "api-a did not become ready on ${A_PORT}"
  }
  wait_ready "http://127.0.0.1:${B_PORT}/api/ready" || {
    compose logs --no-color api-b | tail -60 >&2 || true
    die "api-b did not become ready on ${B_PORT}"
  }
  wait_ready "http://127.0.0.1:${LB_PORT}/api/ready" || {
    compose logs --no-color lb | tail -40 >&2 || true
    die "the sticky LB did not become ready on ${LB_PORT}"
  }
}

assert_clean() {
  local label="${1:-teardown}" containers volumes
  containers="$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")"
  [[ -z "$containers" ]] || die "containers still exist after $label: $containers"
  volumes="$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT")"
  [[ -z "$volumes" ]] || die "volumes still exist after $label: $volumes"
  log "$label verified: no two-replica containers or volumes"
}

# Both services must run the same build; otherwise "two replicas" is two
# different artifacts and the delivery result means nothing.
assert_same_image() {
  local a b image_a image_b
  a="$(compose ps -q api-a)"
  b="$(compose ps -q api-b)"
  [[ -n "$a" && -n "$b" ]] || die "api-a/api-b are not both running"
  image_a="$(docker inspect --format '{{.Image}}' "$a")"
  image_b="$(docker inspect --format '{{.Image}}' "$b")"
  [[ "$image_a" == "$image_b" ]] \
    || die "api-a ($image_a) and api-b ($image_b) run different images"
  log "both replicas run image $image_a"
}

run_scenario() {
  node --import tsx scripts/e2e/two-replica.ts --scenario="$1"
}

cleanup() {
  if [[ "${KEEP_STACK:-0}" == "1" ]]; then
    log "KEEP_STACK=1: leaving the two-replica stack up"
    return 0
  fi
  compose down -v --remove-orphans >/dev/null 2>&1 || true
}

docker_ready

# A previous failed run must not leave a schema or rows behind: the hidden and
# read-receipt assertions read the database directly.
compose down -v --remove-orphans >/dev/null 2>&1 || true
assert_clean "clean start"

log "building the migrate stage and one API artifact"
compose build migrate api-a

# The negative demo starts without a Redis URL; the gate starts with one and
# flips it later, so both paths prove the same thing about the adapter.
if [[ "$MODE" == "--no-redis" ]]; then
  export REDIS_URL=""
else
  export REDIS_URL="redis://redis:6379"
fi

trap cleanup EXIT
compose up -d --wait postgres redis
log "applying migrations to a fresh database"
compose run --rm migrate

log "starting api-a, api-b and the sticky LB"
compose up -d api-a api-b lb
wait_all_ready
assert_same_image

export DATABASE_URL
export E2E_ORIGIN="http://127.0.0.1:${LB_PORT}"
export REPLICA_A_ORIGIN="http://127.0.0.1:${A_PORT}"
export REPLICA_B_ORIGIN="http://127.0.0.1:${B_PORT}"
export INSTANCE_A="api-a"
export INSTANCE_B="api-b"

if [[ "$MODE" == "--no-redis" ]]; then
  log "no-redis demo: the cross-replica assertion must fail (exit 1)"
  # A failure here is the expected outcome and is deliberately propagated.
  run_scenario no-redis
  die "the no-redis scenario passed: the gate cannot detect a missing Redis adapter"
fi

log "positive gate"
run_scenario positive

log "negative control: recreating both replicas without Redis"
export REDIS_URL=""
compose up -d --no-deps --force-recreate api-a api-b
wait_all_ready

# The control must fail, and it must fail at the cross-replica assertion, not
# because a container did not start. Requiring both the exit code and the
# marker keeps a boot failure from masquerading as a passing check.
if output="$(run_scenario no-redis 2>&1)"; then
  printf '%s\n' "$output"
  die "negative control passed without Redis: cross-replica delivery was not detected"
fi
printf '%s\n' "$output"
grep -q '^NEGATIVE_CONTROL_CONFIRMED' <<<"$output" \
  || die "negative control failed for the wrong reason (no NEGATIVE_CONTROL_CONFIRMED marker)"

if [[ "${KEEP_STACK:-0}" == "1" ]]; then
  # Left in the post-control state on purpose: both APIs have REDIS_URL empty.
  # Re-run without KEEP_STACK (or `compose down -v`) after inspecting them.
  log "KEEP_STACK=1: leaving the stack up without Redis for inspection"
else
  log "tearing down the two-replica stack"
  compose down -v --remove-orphans
  assert_clean
fi
trap - EXIT
log "two-replica gate passed (positive + negative control)"
