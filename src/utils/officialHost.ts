import { config } from '../config';

/**
 * True when the email belongs to a domain the platform trusts for its own
 * events (OFFICIAL_HOST_DOMAINS, default tillsamanas.se). The comparison uses
 * the exact domain after the last @, so a lookalike domain never matches.
 */
export function isOfficialHostEmail(email: string | null | undefined): boolean {
  const normalized = (email ?? '').trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at <= 0 || at === normalized.length - 1) return false;
  return config.officialHostDomains.includes(normalized.slice(at + 1));
}
