import { ALERT_COOLDOWN_MS } from './httpAlertPolicy';

/**
 * Member-auth counters for the scrape endpoint and the in-process monitor.
 *
 * They contain no user id, session id, token or origin: only a fixed outcome
 * label. A scrape can therefore show a refresh storm without storing a
 * credential, and a counter reset on restart is handled with `rate()`.
 */
export type RefreshOutcome = 'rotated' | 'replayed' | 'rejected' | 'reuse';

const refresh: Record<RefreshOutcome, number> = {
  rotated: 0,
  replayed: 0,
  rejected: 0,
  reuse: 0,
};

let unauthorized = 0;
let csrfRejected = 0;
let tokenMismatch = 0;
let reuseDetected = 0;

export function recordRefreshOutcome(outcome: RefreshOutcome): void {
  refresh[outcome] += 1;
}

/** Every member 401: middleware, login failure or a rejected refresh. */
export function recordAuthUnauthorized(): void {
  unauthorized += 1;
}

export function recordAuthCsrfRejected(): void {
  csrfRejected += 1;
}

export function recordAuthTokenMismatch(): void {
  tokenMismatch += 1;
}

/** Counted once, only by the request that actually revoked the family. */
export function recordAuthReuseDetected(): void {
  reuseDetected += 1;
}

export function authCounters() {
  return {
    refreshRotated: refresh.rotated,
    refreshReplayed: refresh.replayed,
    refreshRejected: refresh.rejected,
    refreshReuse: refresh.reuse,
    unauthorized,
    csrfRejected,
    tokenMismatch,
    reuseDetected,
  };
}

/** A refresh outage is many failures, not one expired session. */
export const AUTH_REFRESH_MIN_ATTEMPTS = 20;
export const AUTH_REFRESH_FAILURE_RATE = 0.5;

export function shouldAlertAuthRefreshFailure(input: {
  succeeded: number;
  rejected: number;
  lastAlertAt: number;
  now?: number;
  cooldownMs?: number;
}): boolean {
  if (input.rejected <= 0) return false;
  const attempts = input.succeeded + input.rejected;
  if (attempts < AUTH_REFRESH_MIN_ATTEMPTS) return false;
  if (input.rejected / attempts < AUTH_REFRESH_FAILURE_RATE) return false;
  const now = input.now ?? Date.now();
  const cooldown = input.cooldownMs ?? ALERT_COOLDOWN_MS;
  return input.lastAlertAt === 0 || now - input.lastAlertAt >= cooldown;
}

/**
 * Prometheus lines. Zero-valued outcomes are rendered so a dashboard does not
 * lose a series until its first event.
 */
export function renderAuthMetricLines(): string[] {
  const refreshName = 'tillsamanas_auth_refresh_total';
  const lines = [
    `# HELP ${refreshName} Refresh attempts by outcome on this replica (labels: outcome).`,
    `# TYPE ${refreshName} counter`,
  ];
  for (const outcome of ['rotated', 'replayed', 'rejected', 'reuse'] as const) {
    lines.push(`${refreshName}{outcome="${outcome}"} ${refresh[outcome]}`);
  }
  lines.push(
    '# HELP tillsamanas_auth_401_total Member authentication responses answered with 401.',
    '# TYPE tillsamanas_auth_401_total counter',
    `tillsamanas_auth_401_total ${unauthorized}`,
    '# HELP tillsamanas_auth_csrf_rejected_total Cookie-auth requests rejected by the Origin/fetch check.',
    '# TYPE tillsamanas_auth_csrf_rejected_total counter',
    `tillsamanas_auth_csrf_rejected_total ${csrfRejected}`,
    '# HELP tillsamanas_auth_token_mismatch_total Cookie/body refresh credentials that did not match.',
    '# TYPE tillsamanas_auth_token_mismatch_total counter',
    `tillsamanas_auth_token_mismatch_total ${tokenMismatch}`,
    '# HELP tillsamanas_auth_reuse_detected_total Retired refresh tokens that revoked a session family.',
    '# TYPE tillsamanas_auth_reuse_detected_total counter',
    `tillsamanas_auth_reuse_detected_total ${reuseDetected}`
  );
  return lines;
}
