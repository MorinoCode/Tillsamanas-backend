#!/usr/bin/env bash
# One local entry point for the checks that will also run in GitHub Actions.
#
# Phase 1 verifies the deployable artifact: build the images, bring up the
# isolated CI stack (Postgres, Redis, two backend replicas, web, nginx), migrate
# a fresh database, seed disposable demo rows for the web/feed assertions, and
# run the real register/login/feed smoke through the LB.
#
# Usage (from anywhere):
#   bash backend/scripts/ci/run.sh <config|preflight|build|nginx|migrate|smoke|health|verify:local|verify|down|all>
#
# Environment:
#   KEEP_STACK=1           leave compose services running after `all`
#   CI_BUILD_NO_CACHE=1    rebuild backend, migrate and web images without Docker cache
#   HEALTH_WAIT_SECONDS=N  max wait for the two-replica health gate (default 120)
#   CI_SMOKE_DROP_AUTH=1   negative test: omit the feed Authorization header
#   WEB_API_INTERNAL_URL=… runtime override for the web server's API origin
#   VERIFY_TESTS=a,b       override the gates run by `verify` (npm script names);
#                          defaults to every recorded gate: two-replica,
#                          both migration gates, backup, retention, metrics,
#                          account security, contract, mail and DR
#   CI_FULL=0              skip the verify stage from `all` (default: run it);
#                          CI_SKIP_VERIFY=1 is the equivalent alias
set -euo pipefail

INVOKE_DIR="$PWD"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
ROOT_DIR="$(cd "$BACKEND_DIR/.." && pwd)"
CI_DIR="$ROOT_DIR/.ci"
LOG_DIR="$CI_DIR/logs"
COMPOSE_PROJECT="${COMPOSE_PROJECT:-tillsamanas-ci}"
ENV_FILE="${ENV_FILE:-$BACKEND_DIR/.env.ci}"
COMPOSE_FILES="${COMPOSE_FILES:-docker-compose.yml}"
COMPOSE=(docker compose --project-name "$COMPOSE_PROJECT" --env-file "$ENV_FILE")
for compose_file in $COMPOSE_FILES; do
  COMPOSE+=(-f "$compose_file")
done

mkdir -p "$LOG_DIR"
# The fast freeze gate must not append to the canonical ten-gate run log.
if [[ "${CI_LOG:-1}" == "1" && "${1:-}" != "verify:local" ]]; then
  exec > >(tee -a "$LOG_DIR/run.log") 2>&1
fi
cd "$BACKEND_DIR"

# Resolve backup paths before any command changes directory. A relative
# BACKUP_DIR/BACKUP_FILE belongs to the caller's directory, not backend/.
BACKUP_DIR="${BACKUP_DIR:-$BACKEND_DIR/backups}"
case "$BACKUP_DIR" in
  /*|[A-Za-z]:*) ;;
  *) BACKUP_DIR="$INVOKE_DIR/$BACKUP_DIR" ;;
esac
BACKUP_FILE="${BACKUP_FILE:-}"
if [[ -n "$BACKUP_FILE" && "$BACKUP_FILE" != /* && "$BACKUP_FILE" != [A-Za-z]:* ]]; then
  BACKUP_FILE="$INVOKE_DIR/$BACKUP_FILE"
fi
export BACKUP_DIR BACKUP_FILE

log() { printf '[ci] %s\n' "$*"; }
die() { printf '[ci] ERROR: %s\n' "$*" >&2; exit 1; }

# The full gate must name the candidate tree it verified. Plan facts have a
# null tree; a candidate/final facts file supplies the value later in the
# closeout sequence. No marker is invented when the value is absent.
log_gate_tree() {
  local facts="$ROOT_DIR/snapshots/release-facts.json" tree=""
  [[ -f "$facts" ]] || return 0
  tree="$(node -e 'const f=require(process.argv[1]); process.stdout.write(String(f.treeSha256 || ""))' "$facts" 2>/dev/null || true)"
  [[ -n "$tree" ]] && log "GATE_TREE_SHA256=$tree"
}
if [[ "${1:-}" == "all" || "${1:-}" == "verify" ]]; then
  log_gate_tree
fi

# `down -v` is destructive. Never let an override point it at the developer's
# real `backend` compose project.
case "$COMPOSE_PROJECT" in
  tillsamanas-ci*) ;;
  *) die "COMPOSE_PROJECT must start with 'tillsamanas-ci' (refusing to target another project's volumes)" ;;
esac

compose() { "${COMPOSE[@]}" "$@"; }

docker_ready() {
  if ! docker info >/dev/null 2>&1; then
    cat >&2 <<'MSG'
[ci] Docker daemon is not running.
[ci] Windows: start Docker Desktop and wait until `docker info` succeeds.
[ci] Linux: start docker (for example `systemctl start docker`) and retry.
MSG
    exit 2
  fi
}

require_env_file() {
  [[ -f "$ENV_FILE" ]] || die "missing $ENV_FILE"
  for key in POSTGRES_PASSWORD JWT_SECRET CORS_ORIGIN; do
    grep -q "^${key}=." "$ENV_FILE" || die "$ENV_FILE is missing a non-empty $key"
  done
}

env_value() {
  grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '[:space:]'
}

port_is_open() {
  command -v node >/dev/null 2>&1 || die "preflight: node is required to check ports"
  local rc=0
  # Probe both loopback families, then try the wildcard bind Docker will use.
  # This catches IPv6-only listeners and a Linux listener on a non-loopback
  # address, not just 127.0.0.1.
  node -e '
    const net = require("net");
    const port = Number(process.argv[1]);
    let settled = false;
    function finish(code) { if (settled) return; settled = true; process.exit(code); }
    function tryConnect(host, next) {
      const socket = net.connect({ host, port });
      let done = false;
      const advance = () => { if (done) return; done = true; socket.destroy(); next(); };
      socket.setTimeout(400);
      socket.once("connect", () => {
        if (done) return;
        done = true;
        socket.destroy();
        finish(0);
      });
      socket.once("error", advance);
      socket.once("timeout", advance);
    }
    function tryBind(host, next) {
      const server = net.createServer();
      server.once("error", (error) => {
        if (error.code === "EADDRINUSE" || error.code === "EACCES") { finish(0); return; }
        if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") { next(); return; }
        console.error(`probe error ${error.code || error.message}`);
        finish(2);
      });
      server.listen({ host, port, exclusive: true }, () => server.close(() => next()));
    }
    tryConnect("127.0.0.1", () => tryConnect("::1", () => tryBind("0.0.0.0", () => tryBind("::", () => finish(1)))));
  ' "$1" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) return 0 ;;
    1) return 1 ;;
    *) die "preflight: port probe failed for $1 (exit $rc)" ;;
  esac
}

port_owned_by_compose() {
  local port="$1"
  docker ps \
    --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" \
    --format '{{.Ports}}' 2>/dev/null \
    | grep -Eq "(^|[, ])(0\\.0\\.0\\.0|127\\.0\\.0\\.1|\\[::\\]|:::):${port}->"
}

preflight_assets() {
  if [[ "${PREFLIGHT_SKIP_ASSETS:-0}" == "1" ]]; then
    log "preflight: key/backup checks skipped (PREFLIGHT_SKIP_ASSETS=1)"
    return 0
  fi
  local key="${BACKUP_ENCRYPTION_KEY_FILE:-}"
  local backup="${BACKUP_FILE:-}" candidate newest=""
  [[ -n "$key" ]] || die "preflight: BACKUP_ENCRYPTION_KEY_FILE is not set"
  [[ -f "$key" && -r "$key" && -s "$key" ]] \
    || die "preflight: BACKUP_ENCRYPTION_KEY_FILE is not a non-empty readable file: $key"
  if [[ -n "${BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS:-}" && ! -r "$BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS" ]]; then
    die "preflight: BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS is set but not readable"
  fi
  if [[ -z "$backup" ]]; then
    [[ -d "$BACKUP_DIR" ]] || die "preflight: BACKUP_DIR is not a directory: $BACKUP_DIR"
    for candidate in "$BACKUP_DIR"/*.dump.enc; do
      [[ -f "$candidate" ]] || continue
      if [[ -z "$newest" || "$candidate" -nt "$newest" ]]; then
        newest="$candidate"
      fi
    done
    [[ -n "$newest" ]] || die "preflight: no *.dump.enc backup found in $BACKUP_DIR"
    backup="$newest"
  fi
  [[ -s "$backup" ]] || die "preflight: backup is empty: $backup"
  [[ -s "$backup.sha256" ]] || die "preflight: missing or empty checksum sidecar for $backup"
  [[ -s "$backup.hmac" ]] || die "preflight: missing or empty HMAC sidecar for $backup"
  log "preflight: readable key; backup $(basename "$backup") with checksum/HMAC sidecars"
}

preflight_disk() {
  local min_mb="${PREFLIGHT_MIN_FREE_MB:-2048}" available_kb
  [[ "$min_mb" =~ ^[0-9]+$ ]] || die "preflight: PREFLIGHT_MIN_FREE_MB must be a non-negative integer"
  available_kb="$(df -Pk "$BACKEND_DIR" | awk 'NR == 2 { print $4 }')"
  [[ "$available_kb" =~ ^[0-9]+$ ]] || die "preflight: cannot read free disk space for $BACKEND_DIR"
  (( available_kb >= min_mb * 1024 )) \
    || die "preflight: only ${available_kb}KB free, need at least ${min_mb}MB"
  log "preflight: disk free ${available_kb}KB >= ${min_mb}MB"
}

preflight_port() {
  local mode="$1" name="$2" value="$3"
  [[ -n "$value" ]] || die "preflight: $name is empty in $ENV_FILE"
  [[ "$value" =~ ^[0-9]+$ ]] && (( value >= 1 && value <= 65535 )) \
    || die "preflight: $name is not a valid TCP port: $value"
  if port_is_open "$value"; then
    if [[ "$mode" == "allow-own" ]] && port_owned_by_compose "$value"; then
      log "preflight: $name=$value is held by $COMPOSE_PROJECT; allowed for this operation"
    else
      die "preflight: $name=$value is already in use"
    fi
  else
    log "preflight: $name=$value is free"
  fi
}

preflight_ports() {
  local mode="$1" name value migration_default
  for name in POSTGRES_PORT REDIS_PORT BACKEND_PORT WEB_PORT; do
    value="$(env_value "$name")"
    preflight_port "$mode" "$name" "$value"
  done
  migration_default="$(grep -E '^PORT=.*MIGRATION_GATE_PORT' "$SCRIPT_DIR/migrate-from-snapshot.sh" 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"
  value="${MIGRATION_GATE_PORT:-$migration_default}"
  [[ -n "$value" ]] || die "preflight: cannot determine MIGRATION_GATE_PORT from migrate-from-snapshot.sh"
  preflight_port "$mode" MIGRATION_GATE_PORT "$value"
}

preflight() {
  local mode="${1:-strict}"
  docker_ready
  require_env_file
  preflight_assets
  preflight_disk
  preflight_ports "$mode"
  log "preflight passed (mode=$mode, BACKUP_DIR=$BACKUP_DIR)"
}

wait_for_http() {
  local url="$1" attempts="$2" timeout="$3"
  local _
  for _ in $(seq 1 "$attempts"); do
    if curl -fsS --connect-timeout 2 --max-time "$timeout" "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

assert_backend_replicas() {
  local elapsed=0 count=0 healthy=0 ids id status ready healthcheck image image_healthcheck container_image expected_image max_wait
  max_wait="${HEALTH_WAIT_SECONDS:-120}"
  while (( elapsed < max_wait )); do
    ids="$(docker ps -q \
      --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" \
      --filter "label=com.docker.compose.service=backend")"
    count="$(printf '%s\n' "$ids" | sed '/^$/d' | wc -l | tr -d ' ')"
    if [[ "$count" == "2" ]]; then
      healthy=0
      while IFS= read -r id; do
        [[ -n "$id" ]] || continue
        status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || echo missing)"
        # Docker's status is only meaningful if the check is the one this phase
        # requires. A stale image (or a Compose override) with /api/health can
        # be "healthy" while the database is unreachable; refuse that here.
        healthcheck="$(docker inspect --format '{{json .Config.Healthcheck.Test}}' "$id" 2>/dev/null || true)"
        [[ "$healthcheck" == *'/api/ready'* ]] \
          || die "backend replica $id effective healthcheck is not /api/ready: ${healthcheck:-missing}"
        image="$(docker inspect --format '{{.Config.Image}}' "$id" 2>/dev/null || true)"
        image_healthcheck="$(docker image inspect --format '{{json .Config.Healthcheck.Test}}' "$image" 2>/dev/null || true)"
        [[ "$image_healthcheck" == *'/api/ready'* ]] \
          || die "backend image ${image:-unknown} healthcheck is not /api/ready: ${image_healthcheck:-missing}"
        [[ -f "$CI_DIR/image-ids.txt" ]] \
          || die "missing .ci/image-ids.txt; run 'run.sh build' so the replica image is provenance-checked"
        expected_image="$(awk '$1 ~ /(^|-)backend$/ {print $2; exit}' "$CI_DIR/image-ids.txt")"
        [[ -n "$expected_image" ]] || die ".ci/image-ids.txt has no backend image ID"
        container_image="$(docker inspect --format '{{.Image}}' "$id" 2>/dev/null || true)"
        if [[ "$container_image" != "$expected_image" ]]; then
          die "backend replica $id runs image $container_image, not the recorded build $expected_image"
        fi
        # Docker's retry window can report healthy for ~90s after the database
        # disappears. Probe the actual endpoint from inside the container on
        # every gate pass so a dead DB fails this assertion immediately.
        ready=0
        if docker exec "$id" wget --no-verbose --tries=1 --spider http://localhost:4000/api/ready >/dev/null 2>&1; then
          ready=1
        fi
        [[ "$status" == "healthy" && "$ready" == "1" ]] && healthy=$((healthy + 1))
      done <<< "$ids"
      if [[ "$healthy" == "2" ]]; then
        log "backend replicas healthy: 2 (/api/ready in container and image, recorded build)"
        return 0
      fi
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done
  die "expected 2 backend replicas with a successful /api/ready probe and Docker health after ${max_wait}s, found $healthy of $count"
}

assert_staging_health() {
  local service ids id status count healthy elapsed max_wait
  max_wait="${HEALTH_WAIT_SECONDS:-120}"
  for service in postgres redis backend lb web; do
    elapsed=0
    healthy=0
    count=0
    while (( elapsed < max_wait )); do
      ids="$(docker ps -q \
        --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" \
        --filter "label=com.docker.compose.service=$service")"
      count="$(printf '%s\n' "$ids" | sed '/^$/d' | wc -l | tr -d ' ')"
      healthy=0
      while IFS= read -r id; do
        [[ -n "$id" ]] || continue
        status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || echo missing)"
        [[ "$status" == "healthy" ]] && healthy=$((healthy + 1))
      done <<< "$ids"
      if (( count > 0 && healthy == count )); then
        log "health: $service $healthy/$count healthy"
        break
      fi
      sleep 2
      elapsed=$((elapsed + 2))
    done
    if (( count == 0 || healthy != count )); then
      die "$service did not report healthy after ${max_wait}s ($healthy/$count)"
    fi
  done
}

assert_ci_clean() {
  local label="${1:-teardown}"
  local containers volumes
  containers="$(docker ps -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT")"
  [[ -z "$containers" ]] || die "CI containers still exist after $label: $containers"
  volumes="$(docker volume ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT")"
  [[ -z "$volumes" ]] || die "CI volumes still exist after $label: $volumes"
  log "$label verified: no CI containers or volumes"
}

check_docker_context() {
  node "$SCRIPT_DIR/check-context.mjs" || die "Docker build-context exclusions are incomplete"
}

cmd_config() {
  require_env_file
  check_docker_context
  log "validating docker compose with .env.ci"
  compose config --format json >"$CI_DIR/compose.json" \
    || die "docker compose config failed"
  [[ -d node_modules/tsx ]] || die "backend/node_modules/tsx is missing; run 'cd backend && npm ci' first (config must not pass with unverified production gates)"
  log "validating fixture and Compose-resolved production gates"
  node --import tsx "$SCRIPT_DIR/check-config.mjs" "$CI_DIR/compose.json" \
    || die "production config gates rejected .env.ci or the Compose environment"
  log "compose config OK"
}

cmd_build() {
  preflight strict
  check_docker_context
  local build_flags=()
  if [[ "${CI_BUILD_NO_CACHE:-0}" == "1" ]]; then
    log "building backend, migrate and web images without cache"
    build_flags+=(--no-cache)
  else
    log "building backend, migrate and web images"
  fi
  compose build "${build_flags[@]}" backend migrate web

  {
    echo "# generated $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    while IFS= read -r image; do
      [[ -n "$image" ]] || continue
      id="$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || echo unknown)"
      printf '%s %s\n' "$image" "$id"
    done < <(compose config --images | sort -u)
  } >"$CI_DIR/image-ids.txt"
  log "image ids written to .ci/image-ids.txt"
}

cmd_nginx() {
  docker_ready
  require_env_file
  local images image conf="${NGINX_CONF:-$BACKEND_DIR/nginx.conf}"
  case "$conf" in
    /*|[A-Za-z]:*) ;;
    *) conf="$BACKEND_DIR/$conf" ;;
  esac
  images="$(compose config --images)" || die "compose config --images failed"
  image="$(printf '%s\n' "$images" | grep -E 'nginx:' | sed -n '1p' || true)"
  [[ -n "$image" ]] || die "docker compose does not report an nginx image"
  if command -v cygpath >/dev/null 2>&1; then
    conf="$(cygpath -w "$conf")"
  fi
  log "nginx -t with $image (network disabled; no fixed-IP conflict)"
  docker run --rm --network none \
    -v "$conf:/etc/nginx/nginx.conf:ro" \
    "$image" nginx -t
}

start_services() {
  log "starting postgres and redis"
  compose up -d --wait postgres redis
}

ensure_db() {
  start_services
  log "applying migrations through the migrator stage"
  compose run --rm migrate
}

seed_db() {
  # The disposable CI database gets the repo's demo data so the web render and
  # auth-dependent feed checks have real API rows to distinguish from fallback.
  # This is deliberately separate from `migrate`: applying migrations must not
  # wipe and repopulate a database as a side effect.
  start_services
  log "seeding disposable CI demo data"
  compose run --rm -e SEED_DEMO_DATA=1 -e ALLOW_DESTRUCTIVE_SEED=1 migrate npm run db:seed
}

cmd_migrate() {
  docker_ready
  require_env_file
  ensure_db
  log "migration status"
  compose run --rm migrate npx prisma migrate status
}

cmd_health() {
  docker_ready
  require_env_file
  assert_backend_replicas
}

verify_tests() {
  # Comma-separated npm script names, one per line. Each later phase appends its
  # own test here; a name that is not an npm script fails the gate instead of
  # being silently skipped.
  printf '%s\n' "${VERIFY_TESTS:-test:two-replica,test:migrations,test:migrations:db,test:backup,test:retention,test:metrics,test:e2e:security,contract:check,test:mail,test:dr}" \
    | tr ',' '\n' \
    | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' \
    | sed '/^$/d'
}

require_npm_script() {
  local name="$1"
  node -e '
    const scripts = require("./package.json").scripts || {};
    if (!scripts[process.argv[1]]) {
      console.error(`[ci] npm script ${process.argv[1]} is not defined in package.json`);
      process.exit(1);
    }
  ' "$name" || die "verify test '$name' is not an npm script in backend/package.json"
}

cmd_verify() {
  # A real verify always requires the key/backup preflight, even if a caller
  # exported PREFLIGHT_SKIP_ASSETS=1 for a no-verify smoke.
  PREFLIGHT_SKIP_ASSETS=0 preflight allow-own
  local list name out
  local -a tests=() skipped=()
  list="$(verify_tests)"
  [[ -n "$list" ]] || die "VERIFY_TESTS resolved to an empty list"
  log "verify gate: $(printf '%s' "$list" | tr '\n' ' ')"
  # Read the whole list before running anything: npm inherits stdin, and a
  # test that reads it would otherwise consume the remaining names and make
  # the loop stop early while still reporting success.
  while IFS= read -r name; do
    [[ -n "$name" ]] && tests+=("$name")
  done <<< "$list"
  for name in "${tests[@]}"; do
    require_npm_script "$name"
    log "verify: $name"
    # Capture the output so an explicit RESULT=SKIP cannot hide behind a zero
    # exit status. The gate still exits 0 for a clean checkout, but it must say
    # out loud that no restore evidence exists; DR_REQUIRE=1 makes it fatal.
    if ! out="$(npm run --silent "$name" </dev/null 2>&1)"; then
      printf '%s\n' "$out"
      die "verify test '$name' failed"
    fi
    printf '%s\n' "$out"
    if grep -q '^RESULT=SKIP' <<<"$out"; then
      skipped+=("$name")
    fi
  done
  if [[ "${#skipped[@]}" -gt 0 ]]; then
    log "verify gate incomplete: ${skipped[*]} skipped (this is not restore evidence)"
    die "verify gate skipped ${skipped[*]}; provide a backup and readable key, or run CI_FULL=0 for a no-verify smoke"
  fi
  log "verify gate passed"
}

run_in() {
  local dir="$1"
  shift
  (cd "$dir" && "$@")
}

LOCAL_STEPS=(
  backend-lint
  backend-typecheck
  website-lint
  website-tsc
  website-sentry
  security-backend
  security-website
  freeze-checker
  gate-tree-test
  witness-test
)
local_step_known() {
  local name="$1" step
  for step in "${LOCAL_STEPS[@]}"; do
    [[ "$step" == "$name" ]] && return 0
  done
  return 1
}

# One fail-fast step. The injectable name is deliberately part of the permanent
# test contract: it must fail before the next step can run.
run_local_step() {
  local name="$1"
  shift
  local_step_known "$name" || die "verify:local: unknown step: $name"
  if [[ "${VERIFY_LOCAL_FORCE_FAIL:-}" == "$name" ]]; then
    log "verify:local: forced failure: $name"
    exit 1
  fi
  if [[ "${VERIFY_LOCAL_DRY_RUN:-0}" == "1" ]]; then
    log "verify:local: would run $name"
    return 0
  fi
  log "verify:local: $name"
  "$@" || die "verify:local: $name failed"
}

cmd_verify_local() {
  # Fast, Docker-free closeout guard. The heavy build stays in the ten-gate
  # `verify`; this dispatcher is the cheapest feedback loop and does not append
  # to the canonical `.ci/logs/run.log`.
  case "${VERIFY_LOCAL_DRY_RUN:-0}" in
    0|1) ;;
    *) die "VERIFY_LOCAL_DRY_RUN must be 0 or 1" ;;
  esac
  if [[ -n "${VERIFY_LOCAL_FORCE_FAIL:-}" ]] && ! local_step_known "$VERIFY_LOCAL_FORCE_FAIL"; then
    die "VERIFY_LOCAL_FORCE_FAIL names an unknown step: $VERIFY_LOCAL_FORCE_FAIL"
  fi
  log "verify:local: lint, typecheck, audit, freeze parity, gate-tree and WITNESS (no Docker)"
  run_local_step backend-lint run_in "$BACKEND_DIR" npm run lint
  run_local_step backend-typecheck run_in "$BACKEND_DIR" npm run test:typecheck
  run_local_step website-lint run_in "$ROOT_DIR/website" npm run lint
  run_local_step website-tsc run_in "$ROOT_DIR/website" npx tsc --noEmit
  run_local_step website-sentry run_in "$ROOT_DIR/website" npm run test:sentry
  run_local_step security-backend run_in "$ROOT_DIR" node security/audit-gate.mjs backend
  run_local_step security-website run_in "$ROOT_DIR" node security/audit-gate.mjs website
  run_local_step freeze-checker run_in "$ROOT_DIR" env FREEZE_CHECK_MODE="${FREEZE_CHECK_MODE:-plan}" node scripts/check-snapshot-freeze.mjs
  run_local_step gate-tree-test run_in "$ROOT_DIR" node scripts/test-gate-tree.mjs
  run_local_step witness-test run_in "$ROOT_DIR" node scripts/test-snapshot-freeze.mjs
  log "verify:local passed"
}

cmd_smoke() {
  docker_ready
  require_env_file
  local port web_port
  port="$(env_value BACKEND_PORT)"; port="${port:-4100}"
  web_port="$(env_value WEB_PORT)"; web_port="${web_port:-3444}"

  if [[ "${SKIP_ENSURE_DB:-0}" != "1" ]]; then
    ensure_db
  fi
  if [[ "${SKIP_SEED:-0}" != "1" ]]; then
    seed_db
  fi

  log "running the auth deployment release gate"
  compose run --rm auth-config-check

  log "starting backend (2 replicas), web and lb"
  compose up -d --no-deps backend lb web
  assert_backend_replicas

  log "waiting for /api/ready through the LB on port $port"
  if ! wait_for_http "http://127.0.0.1:${port}/api/ready" 60 5; then
    compose logs --no-color backend lb | tail -80 >&2 || true
    die "API did not become ready on port $port"
  fi

  log "waiting for the web app on port $web_port"
  if ! wait_for_http "http://127.0.0.1:${web_port}/" 30 10; then
    compose logs --no-color web | tail -80 >&2 || true
    die "web did not answer on port $web_port"
  fi
  log "web ready"
  local smoke_web="http://127.0.0.1:${web_port}"
  if [[ "${SMOKE_WEB_SAME_ORIGIN:-0}" == "1" ]]; then
    smoke_web="http://127.0.0.1:${port}"
    # nginx can start before Docker DNS publishes the web container. Waiting on
    # the direct web port is not enough; require the same-origin route too.
    log "waiting for the web through nginx on port $port"
    if ! wait_for_http "${smoke_web}/" 60 10; then
      compose logs --no-color lb web | tail -80 >&2 || true
      die "web did not answer through nginx on port $port"
    fi
    log "smoke checks the web through the same nginx origin on port $port"
  fi
  node "$SCRIPT_DIR/smoke.mjs" "http://127.0.0.1:${port}" "$smoke_web"
  # The replicas must still both be healthy after the flow, not only at boot.
  assert_backend_replicas
  if [[ "${SMOKE_ASSERT_HEALTH:-0}" == "1" ]]; then
    assert_staging_health
  fi
}

cleanup() {
  if [[ "${KEEP_STACK:-0}" == "1" ]]; then
    log "KEEP_STACK=1: leaving the compose stack up"
    return 0
  fi
  compose down -v --remove-orphans >/dev/null 2>&1 || true
}

cmd_down() {
  # Full preflight before the destructive teardown. Ports owned by this CI
  # project are allowed because this command is about to remove them.
  preflight allow-own
  compose down -v --remove-orphans
  assert_ci_clean "teardown"
}

cmd_preflight() {
  PREFLIGHT_SKIP_ASSETS=0 preflight strict
}

cmd_all() {
  if [[ "${CI_FULL:-1}" == "1" && "${CI_SKIP_VERIFY:-0}" != "1" ]]; then
    # A verify run owns the asset invariant even if the caller exported a skip
    # for a one-off down/build. Only the no-verify path may skip assets.
    export PREFLIGHT_SKIP_ASSETS=0
  else
    # A no-verify smoke has no restore evidence to protect; keep its documented
    # clean-checkout path usable. Disk and ports are still checked.
    export PREFLIGHT_SKIP_ASSETS=1
  fi
  # `cmd_down` runs the full preflight before its destructive teardown, then
  # `build`/`verify` recheck once this project's ports are released.
  # `all` must prove a fresh database, not inherit a previous run's volumes.
  # Install the cleanup trap only after the preflight/down succeeds: a failed
  # preflight must not trigger an unguarded teardown.
  cmd_down
  trap cleanup EXIT
  cmd_config
  cmd_build
  cmd_nginx
  cmd_migrate
  seed_db
  SKIP_ENSURE_DB=1 SKIP_SEED=1 cmd_smoke

  if [[ "${KEEP_STACK:-0}" == "1" ]]; then
    log "KEEP_STACK=1: leaving the compose stack up"
  else
    log "tearing down the CI stack"
    compose down -v --remove-orphans
    assert_ci_clean
  fi

  # Phase gates run after the phase-1 stack is gone: each owns a separate
  # Compose project and port range. CI_FULL=0 opts out for a quick phase-1 run.
  if [[ "${CI_FULL:-1}" == "1" && "${CI_SKIP_VERIFY:-0}" != "1" ]]; then
    log "local gate: dispatcher self-test"
    bash "$ROOT_DIR/scripts/test-verify-local.sh" || die "local gate self-test failed"
    # This is the real positive gate; test-only modes must never make all
    # green by default when they happen to be exported by the caller.
    if ! ( unset VERIFY_LOCAL_DRY_RUN VERIFY_LOCAL_FORCE_FAIL; cmd_verify_local ) > "$LOG_DIR/verify-local-all.log" 2>&1; then
      tail -30 "$LOG_DIR/verify-local-all.log" >&2 || true
      die "local gate positive run failed"
    fi
    log "local gate: positive dispatcher passed"
    cmd_verify
  else
    log "verify stage skipped (CI_FULL=0 or CI_SKIP_VERIFY=1)"
  fi

  log "all checks passed"
  trap - EXIT
}

usage() {
  cat <<'EOF'
Usage: bash backend/scripts/ci/run.sh <config|preflight|build|nginx|migrate|smoke|health|verify:local|verify|down|all>

  config   validate compose and fixture/Compose production gates (no daemon)
  preflight  check key, backup, absolute BACKUP_DIR, disk and all five ports
  build    build backend, migrate and web images; record image IDs in .ci/
  nginx    run `nginx -t` with the Compose image
  migrate  start postgres/redis, apply migrations, print migrate status (no seed)
  smoke    migrate + seed disposable rows, start backend+web+lb, run the real smoke
  health   assert both backend replicas are healthy by the /api/ready healthcheck (needs prior build)
  verify:local  run backend/website lint, typecheck and audit plus freeze parity,
           the gate-tree regression and the permanent WITNESS-row test (no Docker)
  verify   run the recorded phase gates (VERIFY_TESTS; default: two-replica,
           both migration gates, backup guards, retention, metrics, account
           security, contract, mail and DR);
           a skipped gate fails verify instead of reporting green
  down     preflight, then stop this compose project and remove its volumes
  all      preflight -> down -> config -> build -> nginx -> migrate -> seed -> smoke -> down -> local self-test + positive gate -> verify

Environment: VERIFY_LOCAL_FORCE_FAIL=<step> injects a known fail-fast failure
in the local gate; VERIFY_LOCAL_DRY_RUN=1 prints the ten local steps without
executing them; KEEP_STACK=1 keeps services after `all`; CI_BUILD_NO_CACHE=1
rebuilds all three images without cache; HEALTH_WAIT_SECONDS overrides the health gate;
CI_FULL=0 (or CI_SKIP_VERIFY=1) skips the verify stage and its key/backup
preflight (disk/ports are still checked); VERIFY_TESTS overrides the gate list.
PREFLIGHT_MIN_FREE_MB raises/lowers the 2048MB disk floor;
PREFLIGHT_SKIP_ASSETS=1 bypasses only the key/backup checks (disk/ports still run).
EOF
}

case "${1:-}" in
  config) cmd_config ;;
  preflight) cmd_preflight ;;
  build) cmd_build ;;
  nginx) cmd_nginx ;;
  migrate) cmd_migrate ;;
  smoke) cmd_smoke ;;
  health) cmd_health ;;
  verify:local) cmd_verify_local ;;
  verify) cmd_verify ;;
  down) cmd_down ;;
  all) cmd_all ;;
  *) usage; exit 2 ;;
esac
