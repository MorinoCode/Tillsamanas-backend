#!/usr/bin/env bash
# One command for a disposable, same-origin staging stack:
#
#   bash backend/scripts/staging/run.sh
#
# It reuses the existing CI lifecycle (build, Postgres/Redis, migrate, seed,
# two backend replicas, web, nginx, smoke, teardown) but adds the staging
# overlay. The web is served by nginx on the same origin as the API.
#
# Optional:
#   KEEP_STACK=1            leave the stack and volumes up for inspection
#   CI_BUILD_NO_CACHE=1     rebuild all images without Docker cache
#   HEALTH_WAIT_SECONDS=N   replica readiness timeout
#   bash ... run.sh down    remove the staging project and its volumes
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
ROOT_DIR="$(cd "$BACKEND_DIR/.." && pwd)"
CI_DIR="$ROOT_DIR/.ci"
ENV_FILE="$CI_DIR/staging.env"
STAGING_ORIGIN="${STAGING_ORIGIN:-http://127.0.0.1:4100}"

mkdir -p "$CI_DIR"
# The staging network cannot reuse the developer stack's 172.30.0.0/24.
# Start from the committed fake fixture, then change only the isolated network
# and same-origin values. The generated file stays under ignored .ci/.
sed \
  -e 's|^MODERATION_TRUSTED_PROXY_IPS=.*|MODERATION_TRUSTED_PROXY_IPS=172.31.0.10/32|' \
  -e 's|^MODERATION_IP_ALLOWLIST=.*|MODERATION_IP_ALLOWLIST=127.0.0.1/32,::1/128,172.31.0.0/24|' \
  -e "s|^WEB_SITE_URL=.*|WEB_SITE_URL=$STAGING_ORIGIN|" \
  -e "s|^WEB_API_URL=.*|WEB_API_URL=$STAGING_ORIGIN/api/v1|" \
  -e "s|^WEB_API_ORIGIN=.*|WEB_API_ORIGIN=$STAGING_ORIGIN|" \
  -e 's|^WEB_ALLOW_LOCALHOST=.*|WEB_ALLOW_LOCALHOST=1|' \
  "$BACKEND_DIR/.env.ci" > "$ENV_FILE"

# The CI teardown guard only accepts projects that start with tillsamanas-ci.
export COMPOSE_PROJECT="${COMPOSE_PROJECT:-tillsamanas-ci-staging}"
export COMPOSE_FILES="docker-compose.yml docker-compose.staging.yml"
export NGINX_CONF="$BACKEND_DIR/nginx.staging.conf"
export ENV_FILE CI_ENV_FILE="$ENV_FILE"
export PREFLIGHT_SKIP_ASSETS=1
export CI_FULL=0
export WEB_ALLOW_LOCALHOST=1
export SMOKE_WEB_SAME_ORIGIN=1
export SMOKE_REQUIRE_TWO_REPLICAS=1
export SMOKE_ASSERT_HEALTH=1

exec bash "$BACKEND_DIR/scripts/ci/run.sh" "${1:-all}"
