import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const outbox = vi.hoisted(() => ({
  alertOps: vi.fn(),
  enqueueEmail: vi.fn(),
}));

vi.mock('../../src/services/emailOutbox', () => ({
  alertOps: outbox.alertOps,
  enqueueEmail: outbox.enqueueEmail,
}));

import { config } from '../../src/config';
import {
  CANARY_CHECK_INTERVAL_MS,
  CANARY_PENDING_MAX_MS,
  CANARY_REALERT_MS,
  canaryAlertText,
  canaryDayKey,
  canaryDedupeKey,
  canaryEnabled,
  canaryHealth,
  canaryTemplate,
  ensureDailyCanary,
  maybeAlertCanary,
  shouldAlertEmailCanary,
  startEmailCanary,
} from '../../src/services/emailCanary';

const originalWorker = config.emailWorker;
const originalMail = { ...config.mail };

beforeEach(() => {
  config.emailWorker = true;
  config.mail.canaryTo = 'canary@example.test';
  config.mail.canaryDisabled = false;
  config.mail.canaryMaxAgeHours = 24;
});

afterEach(() => {
  config.emailWorker = originalWorker;
  Object.assign(config.mail, originalMail);
  vi.useRealTimers();
});

describe('canary policy', () => {
  it('runs only when the worker, destination and drill switch all allow it', () => {
    expect(canaryEnabled()).toBe(true);
    config.emailWorker = false;
    expect(canaryEnabled()).toBe(false);
    config.emailWorker = true;
    config.mail.canaryTo = '';
    expect(canaryEnabled()).toBe(false);
    config.mail.canaryTo = 'canary@example.test';
    config.mail.canaryDisabled = true;
    expect(canaryEnabled()).toBe(false);
  });

  it('derives the UTC day key, dedupe key and body', () => {
    const now = new Date('2026-12-06T23:59:00Z');
    expect(canaryDayKey(now)).toBe('2026-12-06');
    expect(canaryDedupeKey(now)).toBe('email-canary:2026-12-06');
    expect(canaryTemplate(now)).toEqual({
      subject: 'Tillsamanas email canary',
      text:
        'Canary generated at 2026-12-06T23:59:00.000Z.\n\n' +
        'This is an automated deliverability check. No action is required.',
    });
  });

  it('reports disabled, failed and missing states', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    expect(
      canaryHealth({ configured: false, latestStatus: 'FAILED', now })
    ).toEqual({ reason: 'disabled', healthy: true, ageSeconds: null });
    expect(
      canaryHealth({ configured: true, latestStatus: 'FAILED', now })
    ).toEqual({ reason: 'failed', healthy: false, ageSeconds: null });
    expect(canaryHealth({ configured: true, now })).toEqual({
      reason: 'missing',
      healthy: false,
      ageSeconds: null,
    });
  });

  it('treats a fresh queued canary as pending, not missing', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    expect(
      canaryHealth({
        configured: true,
        latestStatus: 'PENDING',
        latestAt: new Date(now - 60_000),
        pendingMaxMs: CANARY_PENDING_MAX_MS,
        now,
      })
    ).toEqual({ reason: 'pending', healthy: true, ageSeconds: null });
    expect(
      canaryHealth({
        configured: true,
        latestStatus: 'SENDING',
        latestAt: new Date(now - CANARY_PENDING_MAX_MS - 1),
        now,
      })
    ).toEqual({ reason: 'missing', healthy: false, ageSeconds: null });
  });

  it('distinguishes a queued canary with an old accepted send', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const fresh = new Date(now - 60_000);
    const old = new Date(now - 25 * 60 * 60 * 1000);
    expect(
      canaryHealth({
        configured: true,
        latestStatus: 'PENDING',
        latestAt: fresh,
        latestSentAt: fresh,
        maxAgeHours: 24,
        now,
      }).reason
    ).toBe('pending');
    expect(
      canaryHealth({
        configured: true,
        latestStatus: 'PENDING',
        latestAt: new Date(now - CANARY_PENDING_MAX_MS - 1),
        latestSentAt: fresh,
        maxAgeHours: 24,
        now,
      }).reason
    ).toBe('stuck');
    expect(
      canaryHealth({
        configured: true,
        latestStatus: 'PENDING',
        latestAt: fresh,
        latestSentAt: old,
        maxAgeHours: 24,
        now,
      }).reason
    ).toBe('stale');
  });

  it('accepts a recent send and rejects a stale one', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    expect(
      canaryHealth({
        configured: true,
        latestStatus: 'SENT',
        latestSentAt: new Date(now - 60_000),
        now,
      })
    ).toEqual({ reason: 'healthy', healthy: true, ageSeconds: 60 });
    expect(
      canaryHealth({
        configured: true,
        latestStatus: 'SENT',
        latestSentAt: new Date(now - 25 * 60 * 60 * 1000),
        now,
      }).reason
    ).toBe('stale');
    expect(
      canaryHealth({
        configured: true,
        latestStatus: 'SENT',
        latestSentAt: new Date(now + 5_000),
        now,
      }).ageSeconds
    ).toBe(0);
  });

  it('uses the current clock and treats a queued row with no timestamp as missing', () => {
    expect(
      canaryHealth({ configured: true, latestStatus: 'SENDING' })
    ).toEqual({ reason: 'missing', healthy: false, ageSeconds: null });
  });

  it('uses the current clock for the re-alert cooldown', () => {
    expect(
      shouldAlertEmailCanary({
        reason: 'failed',
        lastReason: 'failed',
        lastAlertAt: Date.now() - CANARY_REALERT_MS + 60_000,
      })
    ).toBe(false);
    expect(
      shouldAlertEmailCanary({
        reason: 'failed',
        lastReason: 'failed',
        lastAlertAt: Date.now() - CANARY_REALERT_MS - 60_000,
      })
    ).toBe(true);
  });

  it('edge-triggers alerts and re-alerts only after the cooldown', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    for (const reason of ['healthy', 'disabled', 'pending'] as const) {
      expect(
        shouldAlertEmailCanary({ reason, lastReason: 'failed', lastAlertAt: 1, now })
      ).toBe(false);
    }
    expect(
      shouldAlertEmailCanary({ reason: 'failed', lastReason: 'healthy', lastAlertAt: 0, now })
    ).toBe(true);
    expect(
      shouldAlertEmailCanary({ reason: 'missing', lastReason: 'failed', lastAlertAt: now, now })
    ).toBe(true);
    expect(
      shouldAlertEmailCanary({
        reason: 'failed',
        lastReason: 'failed',
        lastAlertAt: now - CANARY_REALERT_MS + 1,
        now,
      })
    ).toBe(false);
    expect(
      shouldAlertEmailCanary({
        reason: 'failed',
        lastReason: 'failed',
        lastAlertAt: now - CANARY_REALERT_MS,
        now,
      })
    ).toBe(true);
  });

  it('formats the alert with and without history', () => {
    const text = canaryAlertText({
      reason: 'failed',
      latestStatus: 'FAILED',
      latestSentAt: new Date('2026-12-01T00:00:00Z'),
      ageSeconds: 42,
    });
    expect(text).toContain('Canary state: failed');
    expect(text).toContain('Latest outbox status: FAILED');
    expect(text).toContain('Latest accepted canary: 2026-12-01T00:00:00.000Z');
    expect(text).toContain('Age: 42s');
    expect(text).toContain('Threshold: 24h');

    expect(
      canaryAlertText({
        reason: 'missing',
        latestStatus: null,
        latestSentAt: null,
        ageSeconds: null,
      })
    ).toContain('Latest outbox status: none\nLatest accepted canary: never\nAge: n/a');
  });

  it('does not alert for a disabled or healthy canary', async () => {
    config.mail.canaryDisabled = true;
    await expect(
      maybeAlertCanary({ lastReason: 'failed', lastAlertAt: 0 })
    ).resolves.toEqual({ reason: 'disabled', alerted: false, lastAlertAt: 0 });

    config.mail.canaryDisabled = false;
    await expect(
      maybeAlertCanary({
        latestStatus: 'SENT',
        latestSentAt: new Date(),
        lastReason: 'failed',
        lastAlertAt: 5,
      })
    ).resolves.toMatchObject({ reason: 'healthy', alerted: false, lastAlertAt: 5 });
    expect(outbox.alertOps).not.toHaveBeenCalled();
  });

  it('alerts on a failure edge, with optional instance context', async () => {
    outbox.alertOps.mockResolvedValue(undefined);
    const now = Date.parse('2026-12-06T12:00:00Z');

    await expect(
      maybeAlertCanary({
        latestStatus: 'FAILED',
        lastReason: 'healthy',
        lastAlertAt: 0,
        now,
        instanceId: 'api-1',
      })
    ).resolves.toEqual({ reason: 'failed', alerted: true, lastAlertAt: now });
    const [subject, text] = outbox.alertOps.mock.calls[0];
    expect(subject).toBe('Email canary needs attention');
    expect(text).toContain('Instance: api-1');

    await expect(
      maybeAlertCanary({
        latestStatus: 'FAILED',
        lastReason: 'failed',
        lastAlertAt: now,
        now,
      })
    ).resolves.toMatchObject({ alerted: false });
  });

  it('alerts immediately when the failure reason changes', async () => {
    outbox.alertOps.mockResolvedValue(undefined);
    await expect(
      maybeAlertCanary({
        latestStatus: null,
        lastReason: 'failed',
        lastAlertAt: Date.now(),
      })
    ).resolves.toMatchObject({ reason: 'missing', alerted: true });
    expect(outbox.alertOps).toHaveBeenCalledTimes(1);
  });

  it('queues one canary for the day, respecting the destination setting', async () => {
    config.mail.canaryTo = '';
    await expect(ensureDailyCanary()).resolves.toBe(false);
    expect(outbox.enqueueEmail).not.toHaveBeenCalled();

    config.mail.canaryTo = 'canary@example.test';
    outbox.enqueueEmail.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const now = new Date('2026-12-06T08:00:00Z');
    await expect(ensureDailyCanary(now)).resolves.toBe(false);
    await expect(ensureDailyCanary(now)).resolves.toBe(true);
    expect(outbox.enqueueEmail).toHaveBeenLastCalledWith({
      to: 'canary@example.test',
      subject: 'Tillsamanas email canary',
      text: expect.stringContaining('2026-12-06T08:00:00.000Z'),
      kind: 'canary',
      dedupeKey: 'email-canary:2026-12-06',
    });
  });
});

describe('canary scheduler', () => {
  it('returns a no-op when the canary is disabled', async () => {
    config.mail.canaryDisabled = true;
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const stop = await startEmailCanary();
    stop();
    expect(info).toHaveBeenCalledWith(
      '[mail] canary disabled (EMAIL_WORKER=off, MAIL_CANARY_TO empty, or MAIL_CANARY_DISABLED=1)'
    );
    expect(outbox.enqueueEmail).not.toHaveBeenCalled();
  });

  it('enqueues immediately, retries on the interval, and stops cleanly', async () => {
    vi.useFakeTimers();
    outbox.enqueueEmail.mockResolvedValue(true);
    const stop = await startEmailCanary();
    expect(outbox.enqueueEmail).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(CANARY_CHECK_INTERVAL_MS);
    expect(outbox.enqueueEmail).toHaveBeenCalledTimes(2);

    stop();
    await vi.advanceTimersByTimeAsync(CANARY_CHECK_INTERVAL_MS);
    expect(outbox.enqueueEmail).toHaveBeenCalledTimes(2);
  });

  it('ignores a tick that was already queued when the scheduler stopped', async () => {
    outbox.enqueueEmail.mockResolvedValue(true);
    const callbacks: Array<() => Promise<void>> = [];
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(((callback: () => Promise<void>) => {
        callbacks.push(callback);
        return { unref: vi.fn() };
      }) as any);
    const clearIntervalSpy = vi
      .spyOn(globalThis, 'clearInterval')
      .mockImplementation(() => {});
    try {
      const stop = await startEmailCanary();
      expect(outbox.enqueueEmail).toHaveBeenCalledTimes(1);
      stop();
      expect(callbacks).toHaveLength(1);
      await callbacks[0]();
      expect(outbox.enqueueEmail).toHaveBeenCalledTimes(1);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });

  it('logs a failed enqueue instead of taking the process down', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    outbox.enqueueEmail
      .mockRejectedValueOnce(new Error('outbox down'))
      .mockResolvedValueOnce(true);
    const stop = await startEmailCanary();

    expect(error).toHaveBeenCalledWith(
      '[mail] canary enqueue failed:',
      'outbox down'
    );
    await vi.advanceTimersByTimeAsync(CANARY_CHECK_INTERVAL_MS);
    expect(outbox.enqueueEmail).toHaveBeenCalledTimes(2);
    stop();
  });
});
