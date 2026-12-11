#!/usr/bin/env bash
# Creates a project-local PostgreSQL cluster for development and starts it.
#
# Why: `docker compose up -d postgres` is the documented path, but contributors
# without a running Docker daemon still need a real PostgreSQL (the API has no
# SQLite fallback). This cluster lives in backend/.pgdata, listens on
# 127.0.0.1 only, and never touches an existing system instance.
#
# Usage:
#   bash scripts/dev-db-init.sh          # create if missing, then start
#   bash scripts/dev-db-init.sh stop     # stop the cluster
#
# Idempotent: re-running keeps the data directory and just (re)starts it.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${PGDATA_DIR:-$ROOT_DIR/.pgdata}"
PORT="${PGPORT:-55432}"
DB_USER="${PGUSER:-tillsamanas_admin}"
DB_NAME="${PGDATABASE:-tillsamanas_db}"
ENV_FILE="$ROOT_DIR/.env"

find_pg_bin() {
  if [[ -n "${PGBIN:-}" ]]; then echo "$PGBIN"; return; fi
  for candidate in \
    "/c/Program Files/PostgreSQL/18/bin" \
    "/c/Program Files/PostgreSQL/17/bin" \
    "/c/Program Files/PostgreSQL/16/bin" \
    "/usr/lib/postgresql/18/bin" \
    "/usr/lib/postgresql/17/bin" \
    "/usr/lib/postgresql/16/bin" \
    /usr/local/pgsql/bin; do
    if [[ -x "$candidate/initdb" || -x "$candidate/initdb.exe" ]]; then
      echo "$candidate"
      return
    fi
  done
  command -v initdb >/dev/null 2>&1 || {
    echo "PostgreSQL binaries not found. Set PGBIN to the directory containing initdb." >&2
    exit 1
  }
  dirname "$(command -v initdb)"
}

PGBIN_DIR="$(find_pg_bin)"

# Git Bash puts MSYS2 libraries (ucrt64/bin) on PATH; PostgreSQL's server
# binaries then load the wrong libintl/libssl DLLs and every child crashes with
# 0xC0000142. Give the database tools a minimal, Windows-only PATH.
clean_path() {
  PATH="$PGBIN_DIR:/c/Windows/system32:/c/Windows:/c/Windows/System32/Wbem:/usr/bin:/bin:/c/Program Files/nodejs"
  export PATH
  unset UCRT64_ROOT MSYSTEM 2>/dev/null || true
}

if [[ "${1:-start}" == "stop" ]]; then
  "$PGBIN_DIR/pg_ctl" -D "$DATA_DIR" -m fast stop || true
  exit 0
fi

clean_path

if [[ ! -f "$DATA_DIR/PG_VERSION" ]]; then
  echo "Creating cluster in $DATA_DIR (port $PORT)"
  mkdir -p "$DATA_DIR"
  password="$(openssl rand -hex 18)"
  password_file="$(mktemp)"
  printf '%s\n' "$password" > "$password_file"
  "$PGBIN_DIR/initdb" \
    -D "$DATA_DIR" \
    -U "$DB_USER" \
    --pwfile="$password_file" \
    -A scram-sha-256 \
    -E UTF8 \
    --no-locale >/dev/null
  rm -f "$password_file"
  echo "DATABASE_URL=\"postgresql://$DB_USER:$password@127.0.0.1:$PORT/$DB_NAME?schema=public\"" > "$ENV_FILE.database-url"
  echo "Wrote $ENV_FILE.database-url"
fi

# Keep the cluster loopback-only: it is a development database. Windows
# PostgreSQL talks TCP, so no unix socket directory is configured.
"$PGBIN_DIR/pg_ctl" -D "$DATA_DIR" -l "$DATA_DIR/server.log" \
  -o "-p $PORT -c listen_addresses=127.0.0.1" \
  -w start

DB_URL="$(grep -h '^DATABASE_URL=' "$ENV_FILE.database-url" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"' || true)"
if [[ -z "$DB_URL" ]]; then
  echo "No $ENV_FILE.database-url found; cannot create the database." >&2
  exit 1
fi

# `createdb` uses PG* variables; parse the URL we generated ourselves.
conn="${DB_URL#postgresql://}"
creds="${conn%%@*}"
hostpart="${conn#*@}"
user="${creds%%:*}"
pass="${creds#*:}"
hostanddb="${hostpart%%\?*}"
hostport="${hostanddb%%/*}"
PGPASSWORD="$pass" "$PGBIN_DIR/createdb" \
  -h "${hostport%%:*}" -p "${hostport##*:}" -U "$user" "$DB_NAME" 2>/dev/null \
  || echo "Database $DB_NAME already exists"

echo "PostgreSQL ready on 127.0.0.1:$PORT ($DB_NAME as $DB_USER)"
echo "Merge $ENV_FILE.database-url into $ENV_FILE, then run: npm run db:deploy && npm run db:seed"
