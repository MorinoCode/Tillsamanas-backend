#!/usr/bin/env bash
# External dead-man's-switch ping for the backup and restore jobs.
#
# Call this only after the job has actually succeeded: the remote service
# alerts when a scheduled ping goes missing, so a ping from a failed run would
# turn an outage into silence that looks healthy.
#
# OPS_HEARTBEAT_URL is optional. Without it the ping is a no-op, unless
# OPS_HEARTBEAT_REQUIRED=1, which makes an unconfigured switch a failure. The
# URL itself is the credential (healthchecks-style endpoints embed a token), so
# it is never printed.
set -euo pipefail

URL="${OPS_HEARTBEAT_URL:-}"
REQUIRED="${OPS_HEARTBEAT_REQUIRED:-0}"

case "$REQUIRED" in
  0 | 1) ;;
  *)
    echo "[heartbeat] OPS_HEARTBEAT_REQUIRED must be 0 or 1, got '$REQUIRED'" >&2
    exit 2
    ;;
esac

if [[ -z "$URL" ]]; then
  if [[ "$REQUIRED" == "1" ]]; then
    echo "[heartbeat] OPS_HEARTBEAT_URL is required (OPS_HEARTBEAT_REQUIRED=1) but not configured" >&2
    exit 1
  fi
  echo "[heartbeat] skipped: OPS_HEARTBEAT_URL is not set"
  exit 0
fi

# -f treats every non-2xx as failure, -m bounds an endpoint that hangs, and the
# single retry covers one transient DNS/connection error without delaying a
# scheduled job noticeably. The URL is a credential, so it goes to curl through
# --config on stdin instead of the process argument list.
ESCAPED_URL="$(printf '%s' "$URL" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
if ! printf 'url = "%s"\n' "$ESCAPED_URL" \
  | curl -fsS --max-time 10 --retry 1 --retry-delay 1 --config - >/dev/null; then
  echo "[heartbeat] ping failed; the dead-man's switch will report this job as missing" >&2
  exit 1
fi
echo "[heartbeat] ping sent"
