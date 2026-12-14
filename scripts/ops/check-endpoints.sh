#!/usr/bin/env bash
# Uptime and TLS-certificate gate for the public origins.
#
# A load balancer healthcheck only proves a process answered inside the network.
# This gate asks the public URLs a member uses, and reads the certificate the
# browser will see, so an expired certificate or a broken public route pages a
# human instead of waiting for a report.
#
# Usage:
#   bash scripts/ops/check-endpoints.sh
#
# Environment:
#   ENDPOINT_URLS        space-separated URLs to check. Default: PUBLIC_WEB_URL
#                        and PUBLIC_API_URL with `/api/v1` replaced by
#                        `/api/ready`. On the host, set this (or PUBLIC_*) in
#                        /etc/tillsamanas/endpoint.env; without it the timer
#                        would fail by misconfiguration, not by outage.
#   CERT_MIN_DAYS        minimum days before expiry (default 21).
#   ENDPOINT_CHECK_TLS   1 (default) reads the certificate for https URLs.
#   ENDPOINT_TLS_VERIFY  1 (default) verifies the certificate chain in curl.
#                        0 is for a local self-signed test server only.
#   ENDPOINT_TIMEOUT_SECONDS   per-request limit (default 10).
#   OPS_ALERT_WEBHOOK_URL, OPS_ALERT_REQUIRED   see scripts/backup/alert-webhook.sh
#
# Exit 0 = every URL answered 2xx and every certificate was valid for at least
# CERT_MIN_DAYS. Any failure sends one alert and exits 1.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=../backup/alert-webhook.sh
source "$ROOT/scripts/backup/alert-webhook.sh"

CERT_MIN_DAYS="${CERT_MIN_DAYS:-21}"
TLS_CHECK="${ENDPOINT_CHECK_TLS:-1}"
VERIFY_TLS="${ENDPOINT_TLS_VERIFY:-1}"
HTTP_TIMEOUT="${ENDPOINT_TIMEOUT_SECONDS:-10}"

misconfigured() {
  # A silent exit 2 from a five-minute timer is invisible; alert as well, even
  # when the webhook itself is what is missing.
  send_ops_alert "Endpoint check misconfigured" "$1" || true
  echo "[endpoints] ERROR: $1" >&2
  exit 2
}

if [[ ! "$CERT_MIN_DAYS" =~ ^[0-9]+$ ]]; then
  misconfigured "CERT_MIN_DAYS must be a non-negative integer, got '$CERT_MIN_DAYS'"
fi

# Days until the leaf certificate of host:port expires. Prints nothing and
# returns 1 when the handshake or the date parse fails, so the caller can tell
# "no certificate" apart from "certificate expires soon".
cert_days_left() {
  local host="$1" port="$2" end epoch now
  end="$(openssl s_client -connect "$host:$port" -servername "$host" </dev/null 2>/dev/null \
    | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)"
  [[ -n "$end" ]] || return 1
  epoch="$(date -u -d "$end" +%s 2>/dev/null)" || return 1
  now="$(date -u +%s)"
  echo $(((epoch - now) / 86400))
}

default_urls() {
  if [[ -n "${PUBLIC_WEB_URL:-}" ]]; then printf '%s\n' "${PUBLIC_WEB_URL%/}"; fi
  local api="${PUBLIC_API_URL:-}"
  if [[ "$api" == */api/v1 ]]; then printf '%s\n' "${api%/api/v1}/api/ready"; fi
  return 0
}

URLS="${ENDPOINT_URLS:-}"
if [[ -z "${URLS//[[:space:]]/}" ]]; then
  URLS="$(default_urls)"
fi
if [[ -z "${URLS//[[:space:]]/}" ]]; then
  misconfigured "set ENDPOINT_URLS (space separated) or PUBLIC_WEB_URL/PUBLIC_API_URL in /etc/tillsamanas/endpoint.env"
fi

CURL_OPTS=(-sS --location --max-time "$HTTP_TIMEOUT" -o /dev/null -w '%{http_code}')
if [[ "$VERIFY_TLS" != "1" ]]; then CURL_OPTS+=(-k); fi

ISSUES=()
OK_LINES=()
SEEN_CERTS=" "
URL_COUNT=0

for url in $URLS; do
  URL_COUNT=$((URL_COUNT + 1))
  status="$(curl "${CURL_OPTS[@]}" "$url" 2>/dev/null || true)"
  if [[ ! "$status" =~ ^2[0-9][0-9]$ ]]; then
    ISSUES+=("$url returned HTTP ${status:-no response}")
    continue
  fi
  OK_LINES+=("$url HTTP $status")

  [[ "$url" == https://* ]] || continue
  [[ "$TLS_CHECK" == "1" ]] || continue

  host_port="${url#https://}"
  host_port="${host_port%%/*}"
  host="${host_port%%:*}"
  if [[ "$host_port" == *:* ]]; then port="${host_port##*:}"; else port=443; fi
  key="$host:$port"
  [[ "$SEEN_CERTS" == *" $key "* ]] && continue
  SEEN_CERTS+="$key "

  if ! days="$(cert_days_left "$host" "$port")"; then
    ISSUES+=("$key: could not read the TLS certificate")
  elif ((days < CERT_MIN_DAYS)); then
    ISSUES+=("$key: certificate expires in ${days} day(s) (limit ${CERT_MIN_DAYS})")
  else
    OK_LINES+=("$key certificate expires in ${days} day(s)")
  fi
done

for line in "${OK_LINES[@]+"${OK_LINES[@]}"}"; do
  printf '[endpoints] OK %s\n' "$line"
done

if ((${#ISSUES[@]} > 0)); then
  if ! send_ops_alert "Endpoint or certificate check FAILED" "$(printf '%s\n' "${ISSUES[@]}")"; then
    ISSUES+=("alert delivery failed")
  fi
  for issue in "${ISSUES[@]}"; do
    printf '[endpoints] FAIL %s\n' "$issue" >&2
  done
  exit 1
fi

echo "[endpoints] $URL_COUNT URL(s) healthy; certificates valid for at least ${CERT_MIN_DAYS} day(s)"
# Ping only after every URL and certificate passed: a dead-man's switch that a
# failed check also pings would report an outage as healthy.
bash "$ROOT/scripts/backup/heartbeat.sh"
