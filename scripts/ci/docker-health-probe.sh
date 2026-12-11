#!/usr/bin/env bash
# Bounded Docker health probe for the P0.4 final gate.
# Waits at most 180 seconds (90 samples x 2s) for `docker info` to succeed.
set -euo pipefail

ATTEMPTS="${DOCKER_HEALTH_ATTEMPTS:-90}"
SLEEP_SECONDS="${DOCKER_HEALTH_SLEEP_SECONDS:-2}"
stamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }

trap 'printf "[docker-health] interrupted at %s\n" "$(stamp)" >&2; exit 130' INT TERM

for attempt in $(seq 1 "$ATTEMPTS"); do
  if docker info >/dev/null 2>&1; then
    printf '[docker-health] PASS attempt=%s at=%s\n' "$attempt" "$(stamp)"
    exit 0
  fi
  printf '[docker-health] waiting attempt=%s at=%s\n' "$attempt" "$(stamp)"
  sleep "$SLEEP_SECONDS"
done

printf '[docker-health] FAIL daemon unavailable after %s attempts at=%s\n' "$ATTEMPTS" "$(stamp)" >&2
exit 1
