import { describe, expect, it } from 'vitest';
import {
  AUTH_REFRESH_FAILURE_RATE,
  AUTH_REFRESH_MIN_ATTEMPTS,
  authCounters,
  recordAuthCsrfRejected,
  recordAuthReuseDetected,
  recordAuthTokenMismatch,
  recordAuthUnauthorized,
  recordRefreshOutcome,
  renderAuthMetricLines,
  shouldAlertAuthRefreshFailure,
} from '../../src/services/authMetrics';

describe('auth metrics', () => {
  it('counts every auth outcome without labels that identify a person', () => {
    const before = authCounters();
    recordRefreshOutcome('rotated');
    recordRefreshOutcome('replayed');
    recordRefreshOutcome('rejected');
    recordRefreshOutcome('reuse');
    recordAuthUnauthorized();
    recordAuthCsrfRejected();
    recordAuthTokenMismatch();
    recordAuthReuseDetected();

    expect(authCounters()).toEqual({
      refreshRotated: before.refreshRotated + 1,
      refreshReplayed: before.refreshReplayed + 1,
      refreshRejected: before.refreshRejected + 1,
      refreshReuse: before.refreshReuse + 1,
      unauthorized: before.unauthorized + 1,
      csrfRejected: before.csrfRejected + 1,
      tokenMismatch: before.tokenMismatch + 1,
      reuseDetected: before.reuseDetected + 1,
    });
  });

  it('renders stable Prometheus lines, including zero outcomes', () => {
    const lines = renderAuthMetricLines().join('\n');
    expect(lines).toContain('# TYPE tillsamanas_auth_refresh_total counter');
    for (const outcome of ['rotated', 'replayed', 'rejected', 'reuse']) {
      expect(lines).toContain(`tillsamanas_auth_refresh_total{outcome="${outcome}"}`);
    }
    expect(lines).toContain('tillsamanas_auth_401_total ');
    expect(lines).toContain('tillsamanas_auth_csrf_rejected_total ');
    expect(lines).toContain('tillsamanas_auth_token_mismatch_total ');
    expect(lines).toContain('tillsamanas_auth_reuse_detected_total ');
  });

  it('pages only on volume, a 50% failure rate and after the cooldown', () => {
    const now = 1_000_000;
    const base = { succeeded: 0, rejected: 0, lastAlertAt: 0, now };
    expect(shouldAlertAuthRefreshFailure(base)).toBe(false);
    expect(
      shouldAlertAuthRefreshFailure({ ...base, succeeded: 15, rejected: 4 })
    ).toBe(false);
    expect(
      shouldAlertAuthRefreshFailure({
        ...base,
        succeeded: 15,
        rejected: 5,
      })
    ).toBe(false);
    expect(
      shouldAlertAuthRefreshFailure({
        ...base,
        succeeded: 10,
        rejected: 10,
      })
    ).toBe(true);
    expect(
      shouldAlertAuthRefreshFailure({
        ...base,
        succeeded: 10,
        rejected: 10,
        lastAlertAt: now - 30_000,
        cooldownMs: 60_000,
      })
    ).toBe(false);
    expect(
      shouldAlertAuthRefreshFailure({ succeeded: 10, rejected: 10, lastAlertAt: 0 })
    ).toBe(true);
    expect(AUTH_REFRESH_MIN_ATTEMPTS).toBe(20);
    expect(AUTH_REFRESH_FAILURE_RATE).toBe(0.5);
  });
});
