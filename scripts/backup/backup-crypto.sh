#!/usr/bin/env bash
# Shared crypto helpers for backup artifacts.
#
# Sourced by backup-db.sh, restore-drill.sh, restore-artifact.sh (the DR
# rehearsal container), migrate-from-snapshot.sh and their tests so the signing
# recipe cannot drift between the real backup path and its restores.

# Convert a Prisma DATABASE_URL into a libpq-safe URL without dropping TLS.
#
# Prisma-only parameters such as `schema` and `connection_limit` are rejected
# by psql/pg_dump, but stripping the whole query also dropped `sslmode=require`
# and silently downgraded a managed database to a plaintext connection. Keep
# every parameter libpq understands, including TLS settings.
database_url_for_pg() {
  local url="${1:-}" base query param kept="" old_ifs
  [[ -n "$url" ]] || return 1
  base="${url%%\?*}"
  case "$url" in
    *\?*) query="${url#*\?}" ;;
    *) printf '%s\n' "$url"; return 0 ;;
  esac
  old_ifs="$IFS"
  IFS='&'
  for param in $query; do
    [[ -n "$param" ]] || continue
    case "${param%%=*}" in
      schema | connection_limit | pool_timeout | pgbouncer | statement_cache_size | socket_timeout | sslaccept | sslidentity) continue ;;
    esac
    kept="${kept:+$kept&}$param"
  done
  IFS="$old_ifs"
  if [[ -n "$kept" ]]; then
    printf '%s?%s\n' "$base" "$kept"
  else
    printf '%s\n' "$base"
  fi
}

# Decode %XX escapes in a URL component.
url_decode() {
  local input="${1:-}" out="" char hex i
  for ((i = 0; i < ${#input}; i++)); do
    char="${input:i:1}"
    if [[ "$char" == "%" && "${input:i+1:1}" != "" ]]; then
      hex="${input:i+1:2}"
      if [[ "$hex" =~ ^[0-9A-Fa-f]{2}$ ]]; then
        printf -v char '%b' "\\x$hex"
        out+="$char"
        i=$((i + 2))
        continue
      fi
    fi
    out+="$char"
  done
  printf '%s' "$out"
}

# Extract the password from a PostgreSQL URL (percent-decoded). Prints nothing
# when the URL has no password.
database_url_password() {
  local url="${1:-}" authority userinfo
  [[ -n "$url" && "$url" == *"://"* ]] || return 0
  authority="${url#*://}"
  authority="${authority%%[/?#]*}"
  [[ "$authority" == *@* ]] || return 0
  userinfo="${authority%@*}"
  [[ "$userinfo" == *:* ]] || return 0
  url_decode "${userinfo#*:}"
}

# Remove the password from the userinfo section so a URL can be passed to
# psql, pg_dump and pg_restore without exposing it in process arguments. The
# password itself is supplied through the PGPASSWORD environment variable by
# `pg_run_with_password` below.
database_url_without_password() {
  local url="${1:-}" scheme rest authority hostpart userinfo tail
  [[ -n "$url" ]] || return 1
  if [[ "$url" != *"://"* ]]; then
    printf '%s\n' "$url"
    return 0
  fi
  scheme="${url%%://*}://"
  rest="${url#*://}"
  authority="${rest%%[/?#]*}"
  tail="${rest:${#authority}}"
  if [[ "$authority" == *@* ]]; then
    userinfo="${authority%@*}"
    hostpart="${authority##*@}"
    if [[ "$userinfo" == *:* ]]; then
      printf '%s%s@%s%s\n' "$scheme" "${userinfo%%:*}" "$hostpart" "$tail"
      return 0
    fi
  fi
  printf '%s\n' "$url"
}

# Run a libpq command with PG_PASSWORD (when set) supplied through the child
# environment instead of command-line arguments.
pg_run_with_password() {
  if [[ -n "${PG_PASSWORD:-}" ]]; then
    PGPASSWORD="$PG_PASSWORD" "$@"
  else
    "$@"
  fi
}

# Pure bash/openssl HMAC-SHA256 used where Node is unavailable (the Debian
# postgres restore image). The key stays in private files and pipes, never in
# openssl's argv.
backup_hmac_file_openssl() {
  local file="${1:?backup_hmac_file_openssl needs a file}"
  local key_file="${2:?backup_hmac_file_openssl needs a key file}"
  local workdir key_bytes key_hex i byte oct ipad_esc opad_esc ok=0
  workdir="$(mktemp -d "${TMPDIR:-/tmp}/tillsamanas-hmac.XXXXXX")" || return 1
  chmod 700 "$workdir" || {
    rm -rf "$workdir"
    return 1
  }
  # Strip CR/LF explicitly. A key file written on Windows ends in CRLF; Git
  # Bash's command substitution drops the CR while Linux bash keeps it, which
  # made the same archive verify on one host and fail on the other.
  if ! tr -d '\r\n' < "$key_file" > "$workdir/key"; then
    rm -rf "$workdir"
    return 1
  fi
  if [[ ! -s "$workdir/key" ]]; then
    printf 'backup key file is empty: %s\n' "$key_file" >&2
    rm -rf "$workdir"
    return 1
  fi
  key_bytes="$(wc -c < "$workdir/key" | tr -d ' ')"
  if ((key_bytes > 64)); then
    if ! openssl dgst -sha256 -binary < "$workdir/key" > "$workdir/key.hashed"; then
      rm -rf "$workdir"
      return 1
    fi
    key_hex="$(od -An -v -tx1 < "$workdir/key.hashed" | tr -d ' \n')"
  else
    key_hex="$(od -An -v -tx1 < "$workdir/key" | tr -d ' \n')"
  fi
  while [[ "${#key_hex}" -lt 128 ]]; do
    key_hex+="00"
  done
  ipad_esc=""
  opad_esc=""
  for ((i = 0; i < 128; i += 2)); do
    byte=$((16#${key_hex:i:2}))
    printf -v oct '%03o' "$((byte ^ 0x36))"
    ipad_esc+="\\$oct"
    printf -v oct '%03o' "$((byte ^ 0x5c))"
    opad_esc+="\\$oct"
  done
  if ! printf '%b' "$ipad_esc" > "$workdir/ipad" || ! printf '%b' "$opad_esc" > "$workdir/opad"; then
    rm -rf "$workdir"
    return 1
  fi
  { cat "$workdir/ipad" && cat "$file"; } \
    | openssl dgst -sha256 -binary > "$workdir/inner" || ok=1
  if ((ok == 0)); then
    { cat "$workdir/opad" && cat "$workdir/inner"; } \
      | openssl dgst -sha256 -binary | od -An -v -tx1 | tr -d ' \n' || ok=1
  fi
  rm -rf "$workdir"
  return "$ok"
}

# HMAC-SHA256 of a file with an explicit key file. Kept separate from
# `backup_hmac_file` so the rotation resolver can try more than one key. The
# key is read from the key file by Node (or the pure bash fallback above) so
# it never appears in a process argument list.
backup_hmac_file_with_key() {
  local file="${1:?backup_hmac_file_with_key needs a file}"
  local key_file="${2:?backup_hmac_file_with_key needs a key file}"
  if [[ ! -r "$file" ]]; then
    printf 'backup file is not readable: %s\n' "$file" >&2
    return 1
  fi
  if [[ ! -r "$key_file" ]]; then
    printf 'backup key file is not readable: %s\n' "$key_file" >&2
    return 1
  fi
  if command -v node >/dev/null 2>&1; then
    node -e '
      const { createHmac } = require("node:crypto");
      const { createReadStream, readFileSync } = require("node:fs");
      const key = readFileSync(process.argv[1], "utf8").replace(/[\r\n]/g, "");
      if (!key) {
        console.error("backup key file is empty: " + process.argv[1]);
        process.exit(1);
      }
      const hmac = createHmac("sha256", key);
      createReadStream(process.argv[2])
        .on("error", (error) => { console.error(error.message); process.exit(1); })
        .on("data", (chunk) => hmac.update(chunk))
        .on("end", () => process.stdout.write(hmac.digest("hex")));
    ' "$key_file" "$file"
    return $?
  fi
  backup_hmac_file_openssl "$file" "$key_file"
}

backup_hmac_file() {
  local key_file="${BACKUP_ENCRYPTION_KEY_FILE:?BACKUP_ENCRYPTION_KEY_FILE is required}"
  backup_hmac_file_with_key "${1:?backup_hmac_file needs a file}" "$key_file"
}

# Print the key file that verifies an artifact's HMAC sidecar.
#
# The current key is tried first; the previous key is only a decrypt fallback
# kept during a rotation window. An artifact that matches neither is rejected,
# so a rotation can never silently disable authentication. Returns 1 when
# neither key verifies (or the sidecar is missing/empty).
backup_resolve_key() {
  local file="${1:?backup_resolve_key needs a file}"
  local sidecar="${2:?backup_resolve_key needs an HMAC sidecar}"
  local expected candidate actual
  [[ -f "$sidecar" ]] || return 1
  expected="$(tr -d '\r\n' < "$sidecar")"
  [[ -n "$expected" ]] || return 1
  for candidate in \
    "${BACKUP_ENCRYPTION_KEY_FILE:-}" \
    "${BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS:-}"; do
    [[ -n "$candidate" && -r "$candidate" ]] || continue
    actual="$(backup_hmac_file_with_key "$file" "$candidate")" || return 1
    if [[ "$actual" == "$expected" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}
