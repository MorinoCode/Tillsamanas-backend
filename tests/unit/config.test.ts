import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({ parsed: {} }) } }));

const MANAGED = [
  'NODE_ENV',
  'PORT',
  'DATABASE_URL',
  'POSTGRES_PASSWORD',
  'JWT_SECRET',
  'JWT_ACCESS_EXPIRES_IN',
  'REFRESH_TOKEN_TTL_DAYS',
  'REFRESH_ROTATION_GRACE_SECONDS',
  'SESSION_IDLE_DAYS',
  'SESSION_ABSOLUTE_DAYS',
  'AUTH_REFRESH_COOKIE',
  'PUBLIC_WEB_URL',
  'PUBLIC_API_URL',
  'INDEXNOW_KEY',
  'REPORT_NOTIFICATION_EMAIL',
  'REPORT_SLA_HOURS',
  'EMAIL_WORKER',
  'MAIL_TRANSPORT',
  'MAIL_PROVIDER',
  'MAIL_API_URL',
  'MAIL_API_KEY',
  'MAIL_FROM',
  'MAIL_DIR',
  'MAIL_WEBHOOK_SECRET',
  'MAIL_CANARY_TO',
  'MAIL_CANARY_MAX_AGE_HOURS',
  'MAIL_CANARY_DISABLED',
  'MODERATOR_JWT_SECRET',
  'WEBAUTHN_RP_ID',
  'WEBAUTHN_ORIGIN',
  'WEBAUTHN_RP_NAME',
  'ANDROID_CERT_SHA256',
  'MODERATOR_JWT_EXPIRES_IN',
  'MODERATION_IP_ALLOWLIST',
  'MODERATION_TRUSTED_PROXY_IPS',
  'MODERATION_CONSOLE_URL',
  'MODERATOR_SESSION_IDLE_MINUTES',
  'MODERATOR_SESSION_ABSOLUTE_HOURS',
  'MODERATOR_REAUTH_MINUTES',
  'MODERATOR_AUTH_EVENT_RETENTION_DAYS',
  'RETENTION_SESSION_DAYS',
  'RETENTION_AUTH_TOKEN_DAYS',
  'RETENTION_READ_NOTIFICATION_DAYS',
  'RETENTION_UNREAD_NOTIFICATION_DAYS',
  'RETENTION_SENT_EMAIL_DAYS',
  'RETENTION_FAILED_EMAIL_DAYS',
  'RETENTION_DRY_RUN',
  'EMAIL_PREFERENCES_SECRET',
  'EMAIL_COMPLAINT_RATE_ALERT',
  'EMAIL_BOUNCE_RATE_ALERT',
  'OPS_ALERT_WEBHOOK_URL',
  'METRICS_TOKEN',
  'SENTRY_DSN',
  'SENTRY_ENVIRONMENT',
  'SENTRY_RELEASE',
  'APPEAL_SECRET',
  'SAFETY_SLA_OWNER',
  'SAFETY_SLA_BACKUP',
  'SAFETY_ESCALATION_EMAIL',
  'SAFETY_FIRST_RESPONSE_HOURS',
  'SAFETY_URGENT_RESPONSE_HOURS',
  'CORS_ORIGIN',
] as const;

const PRODUCTION = {
  NODE_ENV: 'production',
  JWT_SECRET: 'x'.repeat(40),
  MODERATOR_JWT_SECRET: 'm'.repeat(40),
  APPEAL_SECRET: 'a'.repeat(40),
  MAIL_TRANSPORT: 'http',
  MAIL_PROVIDER: 'resend',
  MAIL_API_URL: 'https://mail.example.test/send',
  MAIL_API_KEY: 'mail-key',
  MAIL_WEBHOOK_SECRET: 'webhook-secret',
  MAIL_CANARY_TO: 'canary@example.test',
  PUBLIC_WEB_URL: 'https://web.example.test',
  PUBLIC_API_URL: 'https://api.example.test/api/v1',
  REPORT_NOTIFICATION_EMAIL: 'safety@example.test',
  MODERATION_IP_ALLOWLIST: '10.0.0.1',
  MODERATION_TRUSTED_PROXY_IPS: '10.0.0.2',
  SENTRY_DSN: 'https://key@sentry.example.test/1',
  OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.test/ops',
  SAFETY_SLA_OWNER: 'Owner',
  SAFETY_SLA_BACKUP: 'Backup',
  SAFETY_ESCALATION_EMAIL: 'escalate@example.test',
  CORS_ORIGIN: 'https://web.example.test',
} as const;

async function load(
  overrides: Record<string, string | undefined> = {},
  nodeEnv: string | null = 'test'
): Promise<typeof import('../../src/config')> {
  vi.resetModules();
  for (const key of MANAGED) delete process.env[key];
  // `null` leaves NODE_ENV deleted so the config's own development fallback runs.
  if (nodeEnv !== null) process.env.NODE_ENV = nodeEnv;
  Object.assign(process.env, overrides);
  return import('../../src/config');
}

async function production(
  overrides: Record<string, string | undefined> = {}
): Promise<typeof import('../../src/config')> {
  return load({ ...PRODUCTION, ...overrides }, 'production');
}

async function errorOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the config to throw');
}

afterEach(() => {
  vi.resetModules();
});

describe('development defaults', () => {
  it('boots with safe local defaults and no production secrets', async () => {
    const { config } = await load();
    expect(config.port).toBe(4000);
    expect(config.isProduction).toBe(false);
    expect(config.jwtSecret).toBe('dev-only-tillsamanas-insecure-secret');
    expect(config.mail.transport).toBe('log');
    expect(config.mail.provider).toBe('generic');
    expect(config.mail.canaryTo).toBe('');
    expect(config.corsOrigin).toEqual([
      'http://localhost:3344',
      'http://127.0.0.1:3344',
      'http://localhost:3000',
      'http://127.0.0.1:3000',
    ]);
    expect(config.refreshRotationGraceSeconds).toBe(30);
    expect(config.sessionIdleDays).toBe(7);
    expect(config.sessionAbsoluteDays).toBe(30);
    expect(config.retention.dryRun).toBe(true);
    expect(config.retention.windows).toEqual({
      sessionDays: 30,
      authTokenDays: 7,
      readNotificationDays: 90,
      unreadNotificationDays: 365,
      sentEmailDays: 90,
      failedEmailDays: 180,
    });
    expect(config.safetyFirstResponseHours).toBe(24);
    expect(config.safetyUrgentResponseHours).toBe(4);
    expect(config.safetyEscalationEmail).toBe('');
    expect(config.appealSecret).toBe(config.jwtSecret);
    expect(config.emailPreferencesSecret).toBe(config.jwtSecret);
    expect(config.moderationConsoleUrl).toBe(
      'http://localhost:4000/api/v1/moderation/console'
    );
    expect(config.indexNowKey).toBe('');
  });

  it('reads an optional IndexNow key and rejects a malformed one', async () => {
    const { config } = await load({ INDEXNOW_KEY: 'abc12345-key' });
    expect(config.indexNowKey).toBe('abc12345-key');

    await expect(load({ INDEXNOW_KEY: 'short' })).rejects.toThrow(/INDEXNOW_KEY/);
    await expect(load({ INDEXNOW_KEY: 'has space' })).rejects.toThrow(/INDEXNOW_KEY/);
  });

  it('falls back to development when NODE_ENV is unset', async () => {
    const { config } = await load({}, null);
    expect(config.nodeEnv).toBe('development');
    expect(config.isProduction).toBe(false);
  });

  it('derives provider endpoints, trims moderation console slashes and preserves public URLs', async () => {
    const resend = await load({
      MAIL_PROVIDER: 'resend',
      PUBLIC_WEB_URL: 'https://web.example.test/',
      MODERATION_CONSOLE_URL: 'https://ops.example.test/console/',
    });
    expect(resend.config.mail.apiUrl).toBe('https://api.resend.com/emails');
    // The deployment guard needs the raw value to reject an inexact origin.
    expect(resend.config.publicWebUrl).toBe('https://web.example.test/');
    expect(resend.config.moderationConsoleUrl).toBe('https://ops.example.test/console');

    const postmark = await load({ MAIL_PROVIDER: 'postmark' });
    expect(postmark.config.mail.apiUrl).toBe('https://api.postmarkapp.com/email');
  });

  it('reads custom retention windows and an explicit live run', async () => {
    const { config } = await load({
      RETENTION_SESSION_DAYS: '7',
      RETENTION_AUTH_TOKEN_DAYS: '2',
      RETENTION_READ_NOTIFICATION_DAYS: '10',
      RETENTION_UNREAD_NOTIFICATION_DAYS: '20',
      RETENTION_SENT_EMAIL_DAYS: '30',
      RETENTION_FAILED_EMAIL_DAYS: '40',
      RETENTION_DRY_RUN: '0',
    });
    expect(config.retention.dryRun).toBe(false);
    expect(config.retention.windows).toEqual({
      sessionDays: 7,
      authTokenDays: 2,
      readNotificationDays: 10,
      unreadNotificationDays: 20,
      sentEmailDays: 30,
      failedEmailDays: 40,
    });
  });
});

describe('retention validation', () => {
  it('rejects a non-numeric, zero or out-of-range window', async () => {
    await expect(errorOf(load({ RETENTION_SESSION_DAYS: 'soon' }))).resolves.toMatch(
      /RETENTION_SESSION_DAYS must be a whole number/
    );
    await expect(errorOf(load({ RETENTION_AUTH_TOKEN_DAYS: '0' }))).resolves.toMatch(
      /between 1 and 3650/
    );
    await expect(errorOf(load({ RETENTION_SENT_EMAIL_DAYS: '3651' }))).resolves.toMatch(
      /between 1 and 3650/
    );
  });

  it('never prunes unread notices before read ones', async () => {
    await expect(
      errorOf(
        load({
          RETENTION_READ_NOTIFICATION_DAYS: '100',
          RETENTION_UNREAD_NOTIFICATION_DAYS: '99',
        })
      )
    ).resolves.toMatch(/cannot be shorter/);
  });

  it('rejects an unknown dry-run flag', async () => {
    await expect(errorOf(load({ RETENTION_DRY_RUN: 'maybe' }))).resolves.toMatch(
      /RETENTION_DRY_RUN must be one of/
    );
    const { config } = await load({ RETENTION_DRY_RUN: 'off' });
    expect(config.retention.dryRun).toBe(false);
  });
});

describe('refresh rotation grace validation', () => {
  it('accepts 0 (disabled) and the maximum, and rejects everything else', async () => {
    const disabled = await load({ REFRESH_ROTATION_GRACE_SECONDS: '0' });
    expect(disabled.config.refreshRotationGraceSeconds).toBe(0);
    const maximum = await load({ REFRESH_ROTATION_GRACE_SECONDS: '300' });
    expect(maximum.config.refreshRotationGraceSeconds).toBe(300);

    for (const value of ['-1', '301', '1.5', 'soon']) {
      await expect(
        errorOf(load({ REFRESH_ROTATION_GRACE_SECONDS: value }))
      ).resolves.toMatch(/REFRESH_ROTATION_GRACE_SECONDS/);
    }
  });
});

describe('member session cap validation', () => {
  it('accepts a bounded idle and absolute window', async () => {
    const { config } = await load({ SESSION_IDLE_DAYS: '2', SESSION_ABSOLUTE_DAYS: '14' });
    expect(config.sessionIdleDays).toBe(2);
    expect(config.sessionAbsoluteDays).toBe(14);
  });

  it('rejects an invalid idle or absolute cap', async () => {
    for (const overrides of [
      { SESSION_IDLE_DAYS: '0' },
      { SESSION_IDLE_DAYS: '366' },
      { SESSION_IDLE_DAYS: 'soon' },
      { SESSION_ABSOLUTE_DAYS: '2' },
      { SESSION_ABSOLUTE_DAYS: '366' },
      { SESSION_ABSOLUTE_DAYS: 'soon' },
    ]) {
      await expect(errorOf(load(overrides))).resolves.toMatch(/Session caps are invalid/);
    }
  });
});

describe('mail and rate validation', () => {
  it('rejects unsupported transports and providers', async () => {
    await expect(errorOf(load({ MAIL_TRANSPORT: 'carrier-pigeon' }))).resolves.toMatch(
      /MAIL_TRANSPORT must be one of/
    );
    await expect(errorOf(load({ MAIL_PROVIDER: 'mailgun' }))).resolves.toMatch(
      /MAIL_PROVIDER must be one of/
    );
  });

  it('bounds the complaint and bounce alert ratios', async () => {
    for (const value of ['0', '-0.1', '1.1', 'nope']) {
      await expect(
        errorOf(load({ EMAIL_COMPLAINT_RATE_ALERT: value }))
      ).resolves.toMatch(/EMAIL_COMPLAINT_RATE_ALERT/);
      await expect(errorOf(load({ EMAIL_BOUNCE_RATE_ALERT: value }))).resolves.toMatch(
        /EMAIL_BOUNCE_RATE_ALERT/
      );
    }
  });

  it('bounds the canary age and validates its address', async () => {
    await expect(errorOf(load({ MAIL_CANARY_MAX_AGE_HOURS: '23' }))).resolves.toMatch(
      /between 24 and 168/
    );
    await expect(errorOf(load({ MAIL_CANARY_MAX_AGE_HOURS: '169' }))).resolves.toMatch(
      /between 24 and 168/
    );
    await expect(errorOf(load({ MAIL_CANARY_TO: 'not-an-email' }))).resolves.toMatch(
      /valid email address/
    );
  });
});

describe('production refuses unsafe configuration', () => {
  it('refuses cookie mode on a cross-site production pair', async () => {
    await expect(
      errorOf(
        production({
          AUTH_REFRESH_COOKIE: '1',
          PUBLIC_WEB_URL: 'https://www.tillsamanas.se',
          PUBLIC_API_URL: 'https://api.example.test/api/v1',
          CORS_ORIGIN: 'https://www.tillsamanas.se',
        })
      )
    ).resolves.toMatch(/AUTH_DEPLOYMENT_REFUSED:.*cross-site/s);
  });

  it('refuses cookie mode when credentialed CORS omits the web origin', async () => {
    await expect(
      errorOf(
        production({
          AUTH_REFRESH_COOKIE: '1',
          CORS_ORIGIN: 'https://admin.example.test',
        })
      )
    ).resolves.toMatch(/CORS_ORIGIN must include the web origin/);
  });

  it('boots a same-site production cookie deployment', async () => {
    const { config } = await production({ AUTH_REFRESH_COOKIE: '1' });
    expect(config.authRefreshCookie).toBe(true);
  });

  it('accepts a complete production environment', async () => {
    const { config } = await production();
    expect(config.isProduction).toBe(true);
    expect(config.mail.transport).toBe('http');
    expect(config.mail.apiUrl).toBe('https://mail.example.test/send');
    expect(config.moderationIpAllowlist).toEqual(['10.0.0.1']);
    expect(config.moderationTrustedProxyIps).toEqual(['10.0.0.2']);
  });

  it('defaults the production mail transport to http', async () => {
    const { config } = await production({ MAIL_TRANSPORT: '' });
    expect(config.mail.transport).toBe('http');
  });

  it('requires a deliverable mail transport, key and endpoint', async () => {
    await expect(errorOf(production({ MAIL_TRANSPORT: 'log' }))).resolves.toMatch(
      /Production requires MAIL_TRANSPORT=http/
    );
    await expect(errorOf(production({ MAIL_API_KEY: '' }))).resolves.toMatch(
      /Production requires MAIL_TRANSPORT=http/
    );
    await expect(
      errorOf(production({ MAIL_PROVIDER: 'generic', MAIL_API_URL: '' }))
    ).resolves.toMatch(/Production requires MAIL_TRANSPORT=http/);
  });

  it('requires public https origins', async () => {
    await expect(errorOf(production({ PUBLIC_WEB_URL: 'http://web.example.test' }))).resolves.toMatch(
      /PUBLIC_WEB_URL must be the public https origin/
    );
    await expect(
      errorOf(production({ PUBLIC_API_URL: 'http://api.example.test/api/v1' }))
    ).resolves.toMatch(/PUBLIC_API_URL must be the public https API origin/);
  });

  it('requires the bounce webhook and a canary inbox', async () => {
    await expect(errorOf(production({ MAIL_WEBHOOK_SECRET: '' }))).resolves.toMatch(
      /MAIL_WEBHOOK_SECRET is required/
    );
    await expect(errorOf(production({ MAIL_CANARY_TO: '' }))).resolves.toMatch(
      /MAIL_CANARY_TO is required/
    );
  });

  it('does not let the outbox be disabled without a deliberate canary opt-out', async () => {
    await expect(errorOf(production({ EMAIL_WORKER: 'off' }))).resolves.toMatch(
      /EMAIL_WORKER=off disables the daily canary/
    );
    const { config } = await production({
      EMAIL_WORKER: 'off',
      MAIL_CANARY_DISABLED: '1',
    });
    expect(config.emailWorker).toBe(false);
    expect(config.mail.canaryDisabled).toBe(true);
  });

  it('requires the safety alert inbox', async () => {
    await expect(errorOf(production({ REPORT_NOTIFICATION_EMAIL: '' }))).resolves.toMatch(
      /REPORT_NOTIFICATION_EMAIL is required/
    );
  });

  it('requires long independent secrets', async () => {
    await expect(errorOf(production({ JWT_SECRET: 'short' }))).resolves.toMatch(
      /JWT_SECRET must be set to a random string/
    );
    await expect(errorOf(production({ MODERATOR_JWT_SECRET: 'short' }))).resolves.toMatch(
      /MODERATOR_JWT_SECRET/
    );
    await expect(errorOf(production({ APPEAL_SECRET: 'short' }))).resolves.toMatch(
      /APPEAL_SECRET/
    );
  });

  it('rejects documented placeholder secrets in production', async () => {
    const placeholder = 'replace-with-a-long-random-string';
    await expect(errorOf(production({ JWT_SECRET: placeholder }))).resolves.toMatch(
      /JWT_SECRET must be set to a random string/
    );
    await expect(
      errorOf(production({ JWT_SECRET: 'dev-only-tillsamanas-insecure-secret' }))
    ).resolves.toMatch(/JWT_SECRET must be set to a random string/);
    await expect(
      errorOf(production({ JWT_SECRET: 'not-a-placeholder-but-change-me-inside-long' }))
    ).resolves.toMatch(/JWT_SECRET must be set to a random string/);
    await expect(errorOf(production({ MODERATOR_JWT_SECRET: placeholder }))).resolves.toMatch(
      /MODERATOR_JWT_SECRET/
    );
    await expect(errorOf(production({ APPEAL_SECRET: placeholder }))).resolves.toMatch(
      /APPEAL_SECRET/
    );
    await expect(errorOf(production({ EMAIL_PREFERENCES_SECRET: placeholder }))).resolves.toMatch(
      /EMAIL_PREFERENCES_SECRET/
    );
    await expect(errorOf(production({ METRICS_TOKEN: placeholder }))).resolves.toMatch(
      /METRICS_TOKEN/
    );
    // Real random values still boot with metrics and a separate email key.
    await expect(
      production({
        EMAIL_PREFERENCES_SECRET: 'p'.repeat(40),
        METRICS_TOKEN: 't'.repeat(40),
      })
    ).resolves.toBeDefined();
  });

  it('rejects documented database placeholder passwords in production', async () => {
    await expect(
      errorOf(
        production({
          DATABASE_URL: 'postgresql://u:change-me@db.example.test:5432/app?schema=public',
        })
      )
    ).resolves.toMatch(/DATABASE_URL must not use a documented placeholder/);
    await expect(errorOf(production({ POSTGRES_PASSWORD: 'change-me' }))).resolves.toMatch(
      /POSTGRES_PASSWORD must not use a documented placeholder/
    );
    await expect(
      production({
        DATABASE_URL: 'postgresql://u:random-pass@db.example.test:5432/app?schema=public',
        POSTGRES_PASSWORD: 'random-pass',
      })
    ).resolves.toBeDefined();
  });

  it('treats an empty production secret as missing', async () => {
    await expect(errorOf(production({ JWT_SECRET: '' }))).resolves.toMatch(
      /JWT_SECRET must be set to a random string/
    );
    await expect(errorOf(production({ MODERATOR_JWT_SECRET: '' }))).resolves.toMatch(
      /MODERATOR_JWT_SECRET/
    );
  });

  it('requires an operator allowlist behind a trusted proxy', async () => {
    await expect(errorOf(production({ MODERATION_IP_ALLOWLIST: '' }))).resolves.toMatch(
      /MODERATION_IP_ALLOWLIST must list the operator IPs/
    );
    await expect(
      errorOf(production({ MODERATION_TRUSTED_PROXY_IPS: '' }))
    ).resolves.toMatch(/MODERATION_TRUSTED_PROXY_IPS/);
  });

  it('bounds moderator session, re-auth and audit windows', async () => {
    const invalid = [
      { MODERATOR_SESSION_IDLE_MINUTES: '0' },
      { MODERATOR_SESSION_ABSOLUTE_HOURS: '0' },
      { MODERATOR_SESSION_IDLE_MINUTES: '600', MODERATOR_SESSION_ABSOLUTE_HOURS: '1' },
      { MODERATOR_REAUTH_MINUTES: '61' },
      { MODERATOR_AUTH_EVENT_RETENTION_DAYS: '29' },
      { MODERATOR_AUTH_EVENT_RETENTION_DAYS: '3651' },
    ];
    for (const overrides of invalid) {
      await expect(errorOf(production(overrides))).resolves.toMatch(
        /Moderator session TTLs are invalid|MODERATOR_REAUTH_MINUTES|MODERATOR_AUTH_EVENT_RETENTION_DAYS/
      );
    }
  });

  it('bounds the safety windows and their order', async () => {
    await expect(errorOf(production({ SAFETY_FIRST_RESPONSE_HOURS: '0' }))).resolves.toMatch(
      /SAFETY_FIRST_RESPONSE_HOURS/
    );
    await expect(errorOf(production({ SAFETY_URGENT_RESPONSE_HOURS: '0' }))).resolves.toMatch(
      /SAFETY_URGENT_RESPONSE_HOURS/
    );
    await expect(
      errorOf(
        production({
          SAFETY_FIRST_RESPONSE_HOURS: '4',
          SAFETY_URGENT_RESPONSE_HOURS: '5',
        })
      )
    ).resolves.toMatch(/cannot exceed/);
  });

  it('requires error tracking and ops alerts', async () => {
    await expect(errorOf(production({ SENTRY_DSN: '' }))).resolves.toMatch(
      /SENTRY_DSN is required/
    );
    await expect(errorOf(production({ OPS_ALERT_WEBHOOK_URL: '' }))).resolves.toMatch(
      /OPS_ALERT_WEBHOOK_URL is required/
    );
  });

  it('requires a named safety owner and backup', async () => {
    for (const key of ['SAFETY_SLA_OWNER', 'SAFETY_SLA_BACKUP']) {
      await expect(errorOf(production({ [key]: '' }))).resolves.toMatch(
        /SAFETY_SLA_OWNER, SAFETY_SLA_BACKUP and SAFETY_ESCALATION_EMAIL/
      );
    }
  });

  it('falls back to the safety inbox when no escalation address is set', async () => {
    const { config } = await production({ SAFETY_ESCALATION_EMAIL: '' });
    expect(config.safetyEscalationEmail).toBe('safety@example.test');
  });

  it('requires explicit CORS origins and rejects a wildcard', async () => {
    await expect(errorOf(production({ CORS_ORIGIN: '' }))).resolves.toMatch(
      /CORS_ORIGIN must list the allowed web origin/
    );
    await expect(errorOf(production({ CORS_ORIGIN: 'https://web.example.test,*' }))).resolves.toMatch(
      /"\*" is not allowed/
    );
    await expect(errorOf(load({ CORS_ORIGIN: '*' }))).resolves.toMatch(/not allowed/);
    await expect(
      errorOf(load({ CORS_ORIGIN: 'https://web.example.test/' }))
    ).resolves.toMatch(/exact http\(s\) origins/);
  });
});
