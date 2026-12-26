#!/usr/bin/env bash
# Shared operational alert helper. The webhook is optional: without it the
# alert remains visible on stderr and the caller's exit status still fails.
# Never pass secrets, connection strings, or message/evidence text here.

json_escape() {
  awk 'BEGIN { first = 1 } {
    gsub(/\\/, "\\\\");
    gsub(/"/, "\\\"");
    if (!first) printf "\\n";
    printf "%s", $0;
    first = 0;
  }'
}

send_ops_alert() {
  local subject="$1"
  local text="$2"
  printf '[ops][ALERT] %s\n%s\n' "$subject" "$text" >&2

  if [[ -z "${OPS_ALERT_WEBHOOK_URL:-}" ]]; then
    if [[ "${OPS_ALERT_REQUIRED:-0}" == "1" ]]; then
      printf '[ops][ALERT] OPS_ALERT_WEBHOOK_URL is required but not configured\n' >&2
      return 1
    fi
    return 0
  fi

  local escaped_subject escaped_text escaped_url
  escaped_subject="$(printf '%s' "$subject" | json_escape)"
  escaped_text="$(printf '%s' "$text" | json_escape)"
  # The webhook URL is a credential, so pass it through --config on stdin
  # instead of the process argument list.
  escaped_url="$(printf '%s' "$OPS_ALERT_WEBHOOK_URL" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  printf 'url = "%s"\n' "$escaped_url" | curl -fsS --max-time 10 \
    -H 'content-type: application/json' \
    --data "{\"subject\":\"$escaped_subject\",\"text\":\"$escaped_text\"}" \
    --config - >/dev/null || {
      printf '[ops][ALERT] webhook delivery failed\n' >&2
      return 1
    }
}
