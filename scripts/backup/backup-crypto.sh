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

# HMAC-SHA256 of a file with an explicit key file. Kept separate from
# `backup_hmac_file` so the rotation resolver can try more than one key.
backup_hmac_file_with_key() {
  local file="${1:?backup_hmac_file_with_key needs a file}"
  local key_file="${2:?backup_hmac_file_with_key needs a key file}"
  local key
  # Strip CR/LF explicitly. A key file written on Windows ends in CRLF; Git
  # Bash's command substitution drops the CR while Linux bash keeps it, which
  # made the same archive verify on one host and fail on the other.
  key="$(tr -d '\r\n' < "$key_file")"
  if [[ -z "$key" ]]; then
    printf 'backup key file is empty: %s\n' "$key_file" >&2
    return 1
  fi
  openssl dgst -sha256 -hmac "$key" -binary "$file" \
    | od -An -tx1 | tr -d ' \n'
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
