import { describe, expect, it } from 'vitest';
import {
  ALERT_COOLDOWN_MS,
  LATENCY_ALERT_SECONDS,
  LATENCY_MIN_REQUESTS,
  SERVER_ERROR_BURST,
  SERVER_ERROR_MIN_REQUESTS,
  SERVER_ERROR_RATE,
  planAlerts,
  shouldAlertLatency,
  shouldAlertServerErrorRate,
} from '../../src/services/httpAlertPolicy';

describe('server-error alert policy', () => {
  const now = 1_000_000;

  it('ignores an interval with no errors', () => {
    expect(
      shouldAlertServerErrorRate({ requests: 10_000, errors: 0, lastAlertAt: 0, now })
    ).toBe(false);
  });

  it('requires the minimum volume for a rate breach', () => {
    expect(
      shouldAlertServerErrorRate({
        requests: SERVER_ERROR_MIN_REQUESTS - 1,
        errors: SERVER_ERROR_BURST - 1,
        lastAlertAt: 0,
        now,
      })
    ).toBe(false);
    expect(
      shouldAlertServerErrorRate({
        requests: SERVER_ERROR_MIN_REQUESTS,
        errors: Math.ceil(SERVER_ERROR_MIN_REQUESTS * SERVER_ERROR_RATE),
        lastAlertAt: 0,
        now,
      })
    ).toBe(true);
  });

  it('pages on a burst even below the volume floor', () => {
    expect(
      shouldAlertServerErrorRate({
        requests: 1,
        errors: SERVER_ERROR_BURST - 1,
        lastAlertAt: 0,
        now,
      })
    ).toBe(false);
    expect(
      shouldAlertServerErrorRate({
        requests: 1,
        errors: SERVER_ERROR_BURST,
        lastAlertAt: 0,
        now,
      })
    ).toBe(true);
  });

  it('treats an empty interval with errors as a total failure', () => {
    expect(
      shouldAlertServerErrorRate({
        requests: 0,
        errors: 1,
        lastAlertAt: 0,
        now,
      })
    ).toBe(false);
    expect(
      shouldAlertServerErrorRate({
        requests: 0,
        errors: SERVER_ERROR_BURST,
        lastAlertAt: 0,
        now,
      })
    ).toBe(true);
  });

  it('honours the cooldown, including a custom one', () => {
    expect(
      shouldAlertServerErrorRate({
        requests: 100,
        errors: 20,
        lastAlertAt: now - ALERT_COOLDOWN_MS + 1,
        now,
      })
    ).toBe(false);
    expect(
      shouldAlertServerErrorRate({
        requests: 100,
        errors: 20,
        lastAlertAt: now - ALERT_COOLDOWN_MS,
        now,
      })
    ).toBe(true);
    expect(
      shouldAlertServerErrorRate({
        requests: 100,
        errors: 20,
        lastAlertAt: now - 1_000,
        now,
        cooldownMs: 500,
      })
    ).toBe(true);
  });
});

describe('latency alert policy', () => {
  const now = 1_000_000;

  it('needs enough requests and a real p95', () => {
    expect(
      shouldAlertLatency({
        requests: LATENCY_MIN_REQUESTS - 1,
        p95Seconds: 10,
        lastAlertAt: 0,
        now,
      })
    ).toBe(false);
    expect(
      shouldAlertLatency({
        requests: LATENCY_MIN_REQUESTS,
        p95Seconds: null,
        lastAlertAt: 0,
        now,
      })
    ).toBe(false);
    expect(
      shouldAlertLatency({
        requests: LATENCY_MIN_REQUESTS,
        p95Seconds: LATENCY_ALERT_SECONDS - 0.001,
        lastAlertAt: 0,
        now,
      })
    ).toBe(false);
    expect(
      shouldAlertLatency({
        requests: LATENCY_MIN_REQUESTS,
        p95Seconds: LATENCY_ALERT_SECONDS,
        lastAlertAt: 0,
        now,
      })
    ).toBe(true);
  });

  it('honours the cooldown and custom window', () => {
    expect(
      shouldAlertLatency({
        requests: 100,
        p95Seconds: 3,
        lastAlertAt: now - ALERT_COOLDOWN_MS + 1,
        now,
      })
    ).toBe(false);
    expect(
      shouldAlertLatency({
        requests: 100,
        p95Seconds: 3,
        lastAlertAt: now - 2_000,
        now,
        cooldownMs: 1_000,
      })
    ).toBe(true);
  });
});

describe('default clock', () => {
  it('uses the wall clock when no instant is supplied', () => {
    expect(
      shouldAlertServerErrorRate({ requests: 100, errors: 20, lastAlertAt: 0 })
    ).toBe(true);
    expect(
      shouldAlertServerErrorRate({ requests: 100, errors: 20, lastAlertAt: Date.now() })
    ).toBe(false);
  });

  it('applies the latency budget against the wall clock', () => {
    expect(
      shouldAlertLatency({ requests: LATENCY_MIN_REQUESTS, p95Seconds: 3, lastAlertAt: 0 })
    ).toBe(true);
    expect(
      shouldAlertLatency({
        requests: LATENCY_MIN_REQUESTS,
        p95Seconds: 3,
        lastAlertAt: Date.now(),
      })
    ).toBe(false);
  });

  it('applies both cooldowns against the wall clock in the plan', () => {
    expect(
      planAlerts({
        apiIssues: 1,
        safetyIssues: 1,
        lastApiAlertAt: 0,
        lastSafetyAlertAt: 0,
      })
    ).toEqual({ api: true, safety: true });
    expect(
      planAlerts({
        apiIssues: 1,
        safetyIssues: 1,
        lastApiAlertAt: Date.now(),
        lastSafetyAlertAt: Date.now(),
      })
    ).toEqual({ api: false, safety: false });
  });
});

describe('alert plan', () => {
  const now = 1_000_000;

  it('keeps API and safety pages independent', () => {
    expect(
      planAlerts({
        apiIssues: 1,
        safetyIssues: 0,
        lastApiAlertAt: 0,
        lastSafetyAlertAt: now,
        now,
      })
    ).toEqual({ api: true, safety: false });
    expect(
      planAlerts({
        apiIssues: 0,
        safetyIssues: 1,
        lastApiAlertAt: now,
        lastSafetyAlertAt: 0,
        now,
      })
    ).toEqual({ api: false, safety: true });
    expect(
      planAlerts({
        apiIssues: 0,
        safetyIssues: 0,
        lastApiAlertAt: 0,
        lastSafetyAlertAt: 0,
        now,
      })
    ).toEqual({ api: false, safety: false });
  });

  it('suppresses both classes during their cooldowns', () => {
    expect(
      planAlerts({
        apiIssues: 2,
        safetyIssues: 3,
        lastApiAlertAt: now - ALERT_COOLDOWN_MS + 1,
        lastSafetyAlertAt: now - ALERT_COOLDOWN_MS + 1,
        now,
      })
    ).toEqual({ api: false, safety: false });
    expect(
      planAlerts({
        apiIssues: 2,
        safetyIssues: 3,
        lastApiAlertAt: now - 500,
        lastSafetyAlertAt: now - 500,
        now,
        cooldownMs: 100,
      })
    ).toEqual({ api: true, safety: true });
  });
});
