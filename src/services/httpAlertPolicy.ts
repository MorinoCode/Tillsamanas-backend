/**
 * API-health alert policy for `opsMonitor`. Pure functions and exported
 * thresholds only: no database, no metrics state, no alert transport.
 */

/** At most one operational page per issue class in this window. */
export const ALERT_COOLDOWN_MS = 15 * 60 * 1000;

/** A rate below this volume is noise: one 500 in five requests is not 20%. */
export const SERVER_ERROR_MIN_REQUESTS = 50;
/** 5xx share of an interval at which the pager should wake up. */
export const SERVER_ERROR_RATE = 0.05;
/** A burst is a fault even before the minimum volume is reached. */
export const SERVER_ERROR_BURST = 10;
/** p95 budget for API traffic; the Prometheus histogram uses the same shape. */
export const LATENCY_ALERT_SECONDS = 2;
export const LATENCY_MIN_REQUESTS = 50;

function cooldownElapsed(
  lastAlertAt: number,
  now: number,
  cooldownMs = ALERT_COOLDOWN_MS
): boolean {
  return lastAlertAt === 0 || now - lastAlertAt >= cooldownMs;
}

/**
 * 5xx alert policy: a sustained rate over a minimum volume, or an absolute
 * burst, then the cooldown. Exported pure so the thresholds and cooldown can
 * be tested without waiting 15 minutes or breaking a database.
 */
export function shouldAlertServerErrorRate(input: {
  requests: number;
  errors: number;
  lastAlertAt: number;
  now?: number;
  cooldownMs?: number;
}): boolean {
  if (input.errors <= 0) return false;
  const rate = input.requests > 0 ? input.errors / input.requests : 1;
  const rateBreached =
    input.requests >= SERVER_ERROR_MIN_REQUESTS && rate >= SERVER_ERROR_RATE;
  const burst = input.errors >= SERVER_ERROR_BURST;
  if (!rateBreached && !burst) return false;
  const now = input.now ?? Date.now();
  return cooldownElapsed(input.lastAlertAt, now, input.cooldownMs);
}

/** p95 alert policy: enough observations to be meaningful, then the budget. */
export function shouldAlertLatency(input: {
  requests: number;
  p95Seconds: number | null;
  lastAlertAt: number;
  now?: number;
  cooldownMs?: number;
}): boolean {
  if (input.requests < LATENCY_MIN_REQUESTS) return false;
  if (input.p95Seconds === null || input.p95Seconds < LATENCY_ALERT_SECONDS) return false;
  const now = input.now ?? Date.now();
  return cooldownElapsed(input.lastAlertAt, now, input.cooldownMs);
}

/**
 * Category gate for the two independent pages. Pure so a future edit that wires
 * the safety branch to the API cooldown fails a test instead of silently
 * suppressing an urgent report after a 5xx page.
 */
export type AlertPlan = { api: boolean; safety: boolean };

export function planAlerts(input: {
  apiIssues: number;
  safetyIssues: number;
  lastApiAlertAt: number;
  lastSafetyAlertAt: number;
  now?: number;
  cooldownMs?: number;
}): AlertPlan {
  const now = input.now ?? Date.now();
  return {
    api:
      input.apiIssues > 0 &&
      cooldownElapsed(input.lastApiAlertAt, now, input.cooldownMs),
    safety:
      input.safetyIssues > 0 &&
      cooldownElapsed(input.lastSafetyAlertAt, now, input.cooldownMs)
  };
}
