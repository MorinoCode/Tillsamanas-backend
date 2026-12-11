import { config } from '../config';
import { alertOps, enqueueEmail } from './emailOutbox';

/**
 * A daily canary is the only signal that proves the configured provider still
 * accepts mail from this deployment. It deliberately uses the ordinary outbox:
 * provider failures, retries and FAILED alerts therefore follow the same path
 * as member mail instead of a second, weaker delivery mechanism.
 */
export const EMAIL_CANARY_KIND = 'canary';
export const CANARY_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Re-alert at most every six hours while the canary is still broken. */
export const CANARY_REALERT_MS = 6 * 60 * 60 * 1000;
/** A queued canary is quiet only for this long; then it is missing/stale. */
export const CANARY_PENDING_MAX_MS = 30 * 60 * 1000;

export type CanaryReason =
  | 'disabled'
  | 'healthy'
  | 'pending'
  | 'stuck'
  | 'missing'
  | 'failed'
  | 'stale';

export interface CanaryHealth {
  /** A deliberate worker-off drill or a dev/test process. */
  reason: CanaryReason;
  healthy: boolean;
  ageSeconds: number | null;
}

/** One owner for "is the canary supposed to run at all?" in this process. */
export function canaryEnabled(): boolean {
  return Boolean(config.emailWorker && config.mail.canaryTo && !config.mail.canaryDisabled);
}

/** UTC date, not a rolling 24h, so one canary is due per calendar day. */
export function canaryDayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function canaryDedupeKey(now = new Date()): string {
  return `email-canary:${canaryDayKey(now)}`;
}

export function canaryTemplate(now = new Date()): { subject: string; text: string } {
  return {
    subject: 'Tillsamanas email canary',
    text: [
      `Canary generated at ${now.toISOString()}.`,
      '',
      'This is an automated deliverability check. No action is required.',
    ].join('\n'),
  };
}

/**
 * Pure health policy. The newest canary row matters: a FAILED row is an active
 * delivery failure even if an older SENT row is still inside the age window.
 * An absent SENT row means the deployment has never proved delivery.
 */
export function canaryHealth(input: {
  configured: boolean;
  latestStatus?: string | null;
  latestAt?: Date | null;
  latestSentAt?: Date | null;
  maxAgeHours?: number;
  pendingMaxMs?: number;
  now?: number;
}): CanaryHealth {
  const now = input.now ?? Date.now();
  const maxAgeHours = input.maxAgeHours ?? config.mail.canaryMaxAgeHours;
  const sentAt = input.latestSentAt ?? null;
  const ageSeconds = sentAt
    ? Math.max(0, Math.floor((now - sentAt.getTime()) / 1000))
    : null;

  if (!input.configured) {
    return { reason: 'disabled', healthy: true, ageSeconds };
  }
  if (input.latestStatus === 'FAILED') {
    return { reason: 'failed', healthy: false, ageSeconds };
  }
  const sentIsStale = ageSeconds !== null && ageSeconds > maxAgeHours * 60 * 60;
  // A queued canary is not missing. On a fresh deploy the first row is
  // PENDING for the few seconds between enqueue and provider acceptance; the
  // monitor must not page before that normal first send has a chance to land.
  // That grace never masks an already-stale accepted canary, and a row that
  // stays queued beyond the bound becomes missing or stuck instead of hiding.
  if (input.latestStatus === 'PENDING' || input.latestStatus === 'SENDING') {
    if (sentIsStale) {
      return { reason: 'stale', healthy: false, ageSeconds };
    }
    const pendingSince = input.latestAt?.getTime() ?? null;
    const pendingMaxMs = input.pendingMaxMs ?? CANARY_PENDING_MAX_MS;
    const fresh = pendingSince !== null && now - pendingSince <= pendingMaxMs;
    if (!sentAt) {
      return fresh
        ? { reason: 'pending', healthy: true, ageSeconds: null }
        : { reason: 'missing', healthy: false, ageSeconds: null };
    }
    if (fresh) {
      return { reason: 'pending', healthy: true, ageSeconds };
    }
    return { reason: 'stuck', healthy: false, ageSeconds };
  }
  if (!sentAt) {
    return { reason: 'missing', healthy: false, ageSeconds: null };
  }
  if (sentIsStale) {
    return { reason: 'stale', healthy: false, ageSeconds };
  }
  return { reason: 'healthy', healthy: true, ageSeconds };
}

/**
 * Edge-triggered so a broken canary does not page every five-minute tick, but
 * a change of failure reason (missing -> failed, for example) pages at once.
 */
export function shouldAlertEmailCanary(input: {
  reason: CanaryReason;
  lastReason: CanaryReason;
  lastAlertAt: number;
  now?: number;
}): boolean {
  if (input.reason === 'healthy' || input.reason === 'disabled' || input.reason === 'pending') {
    return false;
  }
  if (input.lastAlertAt === 0) return true;
  if (input.reason !== input.lastReason) return true;
  const now = input.now ?? Date.now();
  return now - input.lastAlertAt >= CANARY_REALERT_MS;
}

export function canaryAlertText(input: {
  reason: CanaryReason;
  latestStatus?: string | null;
  latestSentAt?: Date | null;
  ageSeconds?: number | null;
}): string {
  const lines = [
    `Canary state: ${input.reason}`,
    `Latest outbox status: ${input.latestStatus ?? 'none'}`,
    `Latest accepted canary: ${
      input.latestSentAt ? input.latestSentAt.toISOString() : 'never'
    }`,
    input.ageSeconds == null ? 'Age: n/a' : `Age: ${input.ageSeconds}s`,
    `Threshold: ${config.mail.canaryMaxAgeHours}h`,
  ];
  return lines.join('\n');
}

/**
 * Queues one canary for the UTC day. The unique dedupeKey makes this safe on
 * every replica and on every scheduler retry; a duplicate is a no-op.
 */
export interface CanaryAlertResult {
  reason: CanaryReason;
  alerted: boolean;
  lastAlertAt: number;
}

/**
 * Evaluates and, when the edge/cooldown policy allows, delivers the canary
 * alert. The monitor owns the state (`lastReason`/`lastAlertAt`) and persists
 * the returned values, while the test suite can exercise the real alert path
 * without waiting for a five-minute scheduler tick.
 */
export async function maybeAlertCanary(input: {
  latestStatus?: string | null;
  latestAt?: Date | null;
  latestSentAt?: Date | null;
  lastReason: CanaryReason;
  lastAlertAt: number;
  now?: number;
  instanceId?: string;
}): Promise<CanaryAlertResult> {
  if (!canaryEnabled()) {
    return { reason: 'disabled', alerted: false, lastAlertAt: input.lastAlertAt };
  }
  const now = input.now ?? Date.now();
  const health = canaryHealth({
    configured: true,
    latestStatus: input.latestStatus,
    latestAt: input.latestAt,
    latestSentAt: input.latestSentAt,
    now,
  });
  if (
    health.reason === 'healthy' ||
    health.reason === 'disabled' ||
    health.reason === 'pending'
  ) {
    return { reason: health.reason, alerted: false, lastAlertAt: input.lastAlertAt };
  }
  if (
    !shouldAlertEmailCanary({
      reason: health.reason,
      lastReason: input.lastReason,
      lastAlertAt: input.lastAlertAt,
      now,
    })
  ) {
    return { reason: health.reason, alerted: false, lastAlertAt: input.lastAlertAt };
  }

  await alertOps(
    'Email canary needs attention',
    `${canaryAlertText({
      reason: health.reason,
      latestStatus: input.latestStatus,
      latestSentAt: input.latestSentAt,
      ageSeconds: health.ageSeconds,
    })}${input.instanceId ? `\nInstance: ${input.instanceId}` : ''}`
  );
  return { reason: health.reason, alerted: true, lastAlertAt: now };
}

export async function ensureDailyCanary(now = new Date()): Promise<boolean> {
  if (!config.mail.canaryTo) return false;
  const template = canaryTemplate(now);
  // enqueueEmail returns false for the unique dedupeKey, so a second check on
  // the same UTC day is a no-op rather than a duplicate send.
  return enqueueEmail({
    to: config.mail.canaryTo,
    subject: template.subject,
    text: template.text,
    kind: EMAIL_CANARY_KIND,
    dedupeKey: canaryDedupeKey(now),
  });
}

/**
 * Starts the daily enqueue loop. It runs on the same process as the email
 * worker, but not from inside it: the canary imports enqueueEmail, while the
 * worker must not import the canary. The six-hour check catches a process that
 * was down at midnight; the UTC dedupe key still permits only one row per day.
 */
export async function startEmailCanary(): Promise<() => void> {
  if (!canaryEnabled()) {
    console.info('[mail] canary disabled (EMAIL_WORKER=off, MAIL_CANARY_TO empty, or MAIL_CANARY_DISABLED=1)');
    return () => {};
  }

  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      await ensureDailyCanary();
    } catch (err) {
      // The outbox worker and ops monitor are separate safety nets; a canary
      // enqueue failure must not take the API down.
      console.error('[mail] canary enqueue failed:', (err as Error).message);
    }
  };

  // Await the first enqueue so a monitor started right after this returns sees
  // the queued row (pending), not a false "missing canary" during startup.
  await tick();
  const timer = setInterval(tick, CANARY_CHECK_INTERVAL_MS);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
