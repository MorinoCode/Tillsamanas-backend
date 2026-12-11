#!/usr/bin/env bash
# P0.1 regression matrix: negative cases must fail before any build, and the
# clean case must print the absolute backup path and all five free ports.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
RUN="$SCRIPT_DIR/run.sh"
ROOT_DIR="$(cd "$BACKEND_DIR/.." && pwd)"
ENV_FILE="$BACKEND_DIR/.env.ci"
MIGRATION_SCRIPT="$SCRIPT_DIR/migrate-from-snapshot.sh"
IMAGE_IDS_FILE="$ROOT_DIR/.ci/image-ids.txt"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-preflight.XXXXXX")"
KEY="$TMP/key"
EMPTY="$TMP/empty"
LISTENER_LOG="$TMP/listener.log"
IMAGE_IDS_BACKUP="$TMP/image-ids.before"
IMAGES_BACKUP="$TMP/images.before"
: >"$IMAGES_BACKUP"
if [[ -f "$IMAGE_IDS_FILE" ]]; then cp "$IMAGE_IDS_FILE" "$IMAGE_IDS_BACKUP"; fi
if command -v docker >/dev/null 2>&1; then
  docker images --format '{{.ID}} {{.Repository}}' 2>/dev/null | awk '$2 ~ /^tillsamanas-ci-/ {print $1}' | sort -u >"$IMAGES_BACKUP" || true
fi
listener_pid=""
pass=0
fail=0
case_no=0

printf 'p0.1-test-key\n' >"$KEY"
chmod 600 "$KEY"
mkdir -p "$EMPTY"

cleanup() {
  if [[ -n "$listener_pid" ]]; then
    kill "$listener_pid" 2>/dev/null || true
    wait "$listener_pid" 2>/dev/null || true
  fi
  # A failed guard must not leave a build artifact behind. Restore the image
  # pointer, then remove only CI image IDs that did not exist before this test.
  if [[ -f "$IMAGE_IDS_BACKUP" ]]; then
    cp "$IMAGE_IDS_BACKUP" "$IMAGE_IDS_FILE"
  else
    rm -f "$IMAGE_IDS_FILE"
  fi
  if command -v docker >/dev/null 2>&1; then
    while read -r image_id; do
      [[ -n "$image_id" ]] || continue
      grep -qx "$image_id" "$IMAGES_BACKUP" || docker image rm -f "$image_id" >/dev/null 2>&1 || true
    done < <(docker images --format '{{.ID}} {{.Repository}}' 2>/dev/null | awk '$2 ~ /^tillsamanas-ci-/ {print $1}' | sort -u)
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

stop_listener() {
  if [[ -n "$listener_pid" ]]; then
    kill "$listener_pid" 2>/dev/null || true
    wait "$listener_pid" 2>/dev/null || true
    listener_pid=""
  fi
}

start_listener() {
  local host="$1" port="$2"
  : >"$LISTENER_LOG"
  node -e '
    const net = require("net");
    const server = net.createServer();
    server.listen(Number(process.argv[1]), process.argv[2], () => console.log("ready"));
    setInterval(() => {}, 1000);
  ' "$port" "$host" >"$LISTENER_LOG" 2>&1 &
  listener_pid=$!
  for _ in $(seq 1 50); do
    grep -q ready "$LISTENER_LOG" 2>/dev/null && return 0
    sleep 0.1
  done
  cat "$LISTENER_LOG" >&2 || true
  return 1
}

run_clean() {
  env -u PREFLIGHT_SKIP_ASSETS -u BACKUP_DIR -u BACKUP_FILE -u PREFLIGHT_MIN_FREE_MB \
    -u BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS -u CI_FULL -u CI_SKIP_VERIFY -u KEEP_STACK \
    "$@"
}

check() {
  local label="$1" expected_rc="$2" pattern="$3"
  shift 3
  local out rc
  out="$("$@" 2>&1)"
  rc=$?
  case_no=$((case_no + 1))
  if [[ "$rc" == "$expected_rc" ]] && grep -Fq "$pattern" <<<"$out"; then
    printf 'PASS [%02d] %s (rc=%s: %s)\n' "$case_no" "$label" "$rc" "$(grep -F "$pattern" <<<"$out" | head -1)"
    pass=$((pass + 1))
  else
    printf 'FAIL [%02d] %s (rc=%s, expected %s)\n%s\n' "$case_no" "$label" "$rc" "$expected_rc" "$out"
    fail=$((fail + 1))
  fi
}

# Required P0.1 negative categories.
check missing-key 1 'BACKUP_ENCRYPTION_KEY_FILE is not set' \
  run_clean -u BACKUP_ENCRYPTION_KEY_FILE PREFLIGHT_SKIP_ASSETS=0 CI_LOG=0 bash "$RUN" preflight
check missing-backup 1 'no *.dump.enc backup found' \
  run_clean PREFLIGHT_SKIP_ASSETS=0 CI_LOG=0 BACKUP_ENCRYPTION_KEY_FILE="$KEY" BACKUP_DIR="$EMPTY" bash "$RUN" preflight
: >"$EMPTY/empty.dump.enc"
check empty-backup-file 1 'backup is empty' \
  run_clean PREFLIGHT_SKIP_ASSETS=0 CI_LOG=0 BACKUP_ENCRYPTION_KEY_FILE="$KEY" BACKUP_DIR="$EMPTY" bash "$RUN" preflight
rm -f "$EMPTY/empty.dump.enc"
check invalid-backup-dir 1 'BACKUP_DIR is not a directory' \
  run_clean PREFLIGHT_SKIP_ASSETS=0 CI_LOG=0 BACKUP_ENCRYPTION_KEY_FILE="$KEY" BACKUP_DIR="$EMPTY/missing" bash "$RUN" preflight
: >"$TMP/not-a-dir"
check backup-dir-is-file 1 'BACKUP_DIR is not a directory' \
  run_clean PREFLIGHT_SKIP_ASSETS=0 CI_LOG=0 BACKUP_ENCRYPTION_KEY_FILE="$KEY" BACKUP_DIR="$TMP/not-a-dir" bash "$RUN" preflight
check low-disk 1 'only ' \
  run_clean PREFLIGHT_SKIP_ASSETS=0 CI_LOG=0 BACKUP_ENCRYPTION_KEY_FILE="$KEY" PREFLIGHT_MIN_FREE_MB=999999999 bash "$RUN" preflight

# Read the same port sources as run.sh: .env.ci for the four Compose ports,
# MIGRATION_GATE_PORT from the shell or the migration script's default.
[[ -f "$ENV_FILE" ]] || { printf 'FAIL missing %s\n' "$ENV_FILE"; exit 1; }
env_value() {
  grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '[:space:]'
}
MIGRATION_DEFAULT="$(grep -E '^PORT=.*MIGRATION_GATE_PORT' "$MIGRATION_SCRIPT" 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"
MIGRATION_PORT="${MIGRATION_GATE_PORT:-$MIGRATION_DEFAULT}"
NAMES=(POSTGRES_PORT REDIS_PORT BACKEND_PORT WEB_PORT MIGRATION_GATE_PORT)
PORTS=()
for name in "${NAMES[@]}"; do
  if [[ "$name" == "MIGRATION_GATE_PORT" ]]; then
    value="$MIGRATION_PORT"
  else
    value="$(env_value "$name")"
  fi
  if [[ ! "$value" =~ ^[0-9]+$ ]] || (( value < 1 || value > 65535 )); then
    printf 'FAIL invalid or missing %s=%s\n' "$name" "$value"
    exit 1
  fi
  PORTS+=("$value")
done

# Each Compose/migration-gate port occupied by a foreign IPv4 listener.
for i in "${!PORTS[@]}"; do
  port="${PORTS[$i]}"
  name="${NAMES[$i]}"
  if ! start_listener 127.0.0.1 "$port"; then
    printf 'FAIL listener did not start for %s=%s\n' "$name" "$port"
    fail=$((fail + 1))
    stop_listener
    continue
  fi
  check "port-$name" 1 "$name=$port is already in use" \
    run_clean PREFLIGHT_SKIP_ASSETS=0 CI_LOG=0 BACKUP_ENCRYPTION_KEY_FILE="$KEY" bash "$RUN" preflight
  stop_listener
done

# IPv6-only listener: the probe must not report the port free.
if ! start_listener ::1 "$MIGRATION_PORT"; then
  printf 'FAIL IPv6 listener did not start on %s\n' "$MIGRATION_PORT"
  fail=$((fail + 1))
else
  check ipv6-only-migration-port 1 "MIGRATION_GATE_PORT=$MIGRATION_PORT is already in use" \
    run_clean PREFLIGHT_SKIP_ASSETS=0 CI_LOG=0 BACKUP_ENCRYPTION_KEY_FILE="$KEY" bash "$RUN" preflight
  stop_listener
fi

# Missing-key guards for every operation that must not start work.
check missing-key-down 1 'BACKUP_ENCRYPTION_KEY_FILE is not set' \
  run_clean -u BACKUP_ENCRYPTION_KEY_FILE PREFLIGHT_SKIP_ASSETS=0 CI_LOG=0 bash "$RUN" down
check missing-key-build 1 'BACKUP_ENCRYPTION_KEY_FILE is not set' \
  run_clean -u BACKUP_ENCRYPTION_KEY_FILE PREFLIGHT_SKIP_ASSETS=0 CI_LOG=0 bash "$RUN" build
check missing-key-full-all-skip 1 'BACKUP_ENCRYPTION_KEY_FILE is not set' \
  run_clean -u BACKUP_ENCRYPTION_KEY_FILE CI_FULL=1 PREFLIGHT_SKIP_ASSETS=1 CI_LOG=0 bash "$RUN" all

# Clean positive: absolute BACKUP_DIR and all five ports must be printed.
out="$(run_clean PREFLIGHT_SKIP_ASSETS=0 BACKUP_DIR="$BACKEND_DIR/backups" BACKUP_FILE= CI_LOG=0 BACKUP_ENCRYPTION_KEY_FILE="$KEY" bash "$RUN" preflight 2>&1)"
rc=$?
case_no=$((case_no + 1))
ok=0
if [[ "$rc" == "0" ]] && grep -Fq "BACKUP_DIR=$BACKEND_DIR/backups" <<<"$out" \
  && grep -Fq 'preflight: readable key; backup' <<<"$out"; then
  ok=1
  for i in "${!PORTS[@]}"; do
    grep -Fq "${NAMES[$i]}=${PORTS[$i]} is free" <<<"$out" || ok=0
  done
fi
if [[ "$ok" == "1" ]]; then
  printf 'PASS [%02d] positive (rc=0: absolute BACKUP_DIR + five free ports)\n' "$case_no"
  pass=$((pass + 1))
else
  printf 'FAIL [%02d] positive (rc=%s)\n%s\n' "$case_no" "$rc" "$out"
  fail=$((fail + 1))
fi

printf 'SUMMARY cases=%d pass=%d fail=%d\n' "$case_no" "$pass" "$fail"
[[ "$fail" == "0" ]]
