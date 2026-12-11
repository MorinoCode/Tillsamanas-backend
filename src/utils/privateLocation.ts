/**
 * Public event copy must never contain an exact meeting point. New copy is
 * rejected before it is stored, but old rows can predate that validation, and a
 * private venue can be changed without rewriting every public field. Serializers
 * therefore redact:
 *   1. every recorded private venue (current + history), and
 *   2. address-like strings when the event has any private venue at all.
 *
 * The second rule is deliberately conservative. It catches a pre-fix row whose
 * old address was never recorded in history, without pretending that an
 * exhaustive address parser exists.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Swedish street suffixes are the product's primary market; English suffixes
// are included for events written in English. At least one digit is required so
// a public area such as "Södermalm" is left alone.
const ADDRESS_LIKE =
  /\b[\p{L}][\p{L}\s.'-]{0,40}?(?:gatan|vägen|väg|torget|gränd|stigen|backen|platsen|street|road|avenue)\s+(?:[\p{L}\d-]{1,20}\s+)?\d{1,6}[A-Za-z]?\b/giu;

function normalizeVenues(venues: Array<string | null | undefined>): string[] {
  return Array.from(
    new Set(
      venues
        .map((venue) => venue?.trim())
        .filter((venue): venue is string => Boolean(venue))
    )
  );
}

export function redactPrivateVenues<T extends string | null | undefined>(
  value: T,
  venues: Array<string | null | undefined>
): T {
  if (!value) return value;
  const secrets = normalizeVenues(venues);
  if (secrets.length === 0) return value;

  let redacted: string = value;
  for (const secret of secrets) {
    redacted = redacted.replace(new RegExp(escapeRegExp(secret), 'gi'), '[private]');
  }
  // A previous venue that was never persisted in history can still survive in
  // an old description. No exact value is available, so remove the visible
  // address shape rather than serving it anonymously.
  return redacted.replace(ADDRESS_LIKE, '[private]') as T;
}

export function redactPrivateVenue<T extends string | null | undefined>(
  value: T,
  privateVenue: string | null | undefined
): T {
  return redactPrivateVenues(value, [privateVenue]);
}

/** Validation and serialization share one exact-match policy. */
export function containsPrivateVenue(
  value: string | null | undefined,
  privateVenue: string | null | undefined
): boolean {
  const secret = privateVenue?.trim();
  if (!value || !secret) return false;
  return value.toLocaleLowerCase('sv').includes(secret.toLocaleLowerCase('sv'));
}
