import { authDeploymentProblems, canonicalOrigin } from '../services/authDeployment';

// .env.example values are public. Reject them in production even when long
// enough to pass the length checks, so copying the example cannot boot with
// known signing, encryption or metrics secrets.
export function isPlaceholderSecret(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized.startsWith('dev-only-') ||
    normalized.includes('change-me') ||
    normalized.includes('replace-with')
  );
}

// Operational data is pruned on fixed windows; safety evidence and suppression
// state are deliberately NOT configurable here (see docs/DATA_RETENTION.md).
// A typo in one of these values must fail boot, not silently keep data forever.
export function retentionDays(name: string, fallback: number, env: NodeJS.ProcessEnv): number {
  const raw = env[name]?.trim() ?? '';
  if (raw === '') return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a whole number of days between 1 and 3650.`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 3650) {
    throw new Error(`${name} must be a whole number of days between 1 and 3650.`);
  }
  return value;
}

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:3344',
  'http://127.0.0.1:3344',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

export function parseCorsOrigins(raw: string | undefined, isProduction: boolean): {
  configuredOrigins: string[];
  effectiveOrigins: string[];
} {
  const configuredOrigins = (raw || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (isProduction && configuredOrigins.length === 0) {
    throw new Error('CORS_ORIGIN must list the allowed web origin(s) in production');
  }
  if (configuredOrigins.includes('*')) {
    throw new Error('CORS_ORIGIN must list explicit origins; "*" is not allowed');
  }
  for (const origin of configuredOrigins) {
    if (!canonicalOrigin(origin)) {
      throw new Error(
        `CORS_ORIGIN entries must be exact http(s) origins without a path, query or trailing slash: ${JSON.stringify(origin)}`
      );
    }
  }
  return {
    configuredOrigins,
    effectiveOrigins: configuredOrigins.length > 0 ? configuredOrigins : DEFAULT_DEV_ORIGINS,
  };
}

export interface ValidatableConfig {
  isProduction: boolean;
  jwtSecret: string;
  moderatorJwtSecret: string;
  mailTransport: string;
  mailProvider: string;
  mailApiUrl: string;
  mailApiKey: string;
  mailWebhookSecret: string;
  mailCanaryTo: string;
  mailCanaryMaxAgeHours: number;
  mailCanaryDisabled: boolean;
  emailWorker: boolean;
  publicWebUrl: string;
  publicApiUrl: string;
  reportEmail: string;
  emailComplaintRateAlert: number;
  emailBounceRateAlert: number;
  moderationIpAllowlist: string[];
  moderationTrustedProxyIps: string[];
  refreshRotationGraceSeconds: number;
  sessionIdleDays: number;
  sessionAbsoluteDays: number;
  moderatorSessionIdleMinutes: number;
  moderatorSessionAbsoluteHours: number;
  moderatorReauthMinutes: number;
  moderatorAuthEventRetentionDays: number;
  safetyFirstResponseHours: number;
  safetyUrgentResponseHours: number;
  sentryDsn: string;
  opsAlertWebhookUrl: string;
  safetySlaOwner: string;
  safetySlaBackup: string;
  safetyEscalationEmail: string;
  appealSecretEnv: string;
  emailPreferencesSecret: string;
  metricsToken: string;
  databaseUrl: string;
  postgresPassword: string;
  authRefreshCookie: boolean;
  configuredOrigins: string[];
  effectiveOrigins: string[];
}

export function validateRuntimeConfig(c: ValidatableConfig): void {
  if (!['log', 'file', 'http'].includes(c.mailTransport)) {
    throw new Error('MAIL_TRANSPORT must be one of: log, file, http');
  }
  if (!['generic', 'resend', 'postmark'].includes(c.mailProvider)) {
    throw new Error('MAIL_PROVIDER must be one of: generic, resend, postmark');
  }
  if (
    !Number.isFinite(c.emailComplaintRateAlert) ||
    c.emailComplaintRateAlert <= 0 ||
    c.emailComplaintRateAlert > 1
  ) {
    throw new Error('EMAIL_COMPLAINT_RATE_ALERT must be a ratio greater than 0 and at most 1');
  }
  if (
    !Number.isFinite(c.emailBounceRateAlert) ||
    c.emailBounceRateAlert <= 0 ||
    c.emailBounceRateAlert > 1
  ) {
    throw new Error('EMAIL_BOUNCE_RATE_ALERT must be a ratio greater than 0 and at most 1');
  }
  if (
    !Number.isFinite(c.mailCanaryMaxAgeHours) ||
    c.mailCanaryMaxAgeHours < 24 ||
    c.mailCanaryMaxAgeHours > 168
  ) {
    throw new Error('MAIL_CANARY_MAX_AGE_HOURS must be between 24 and 168 hours');
  }
  if (c.mailCanaryTo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.mailCanaryTo)) {
    throw new Error('MAIL_CANARY_TO must be a valid email address');
  }

  if (c.isProduction) {
    if (
      c.mailTransport !== 'http' ||
      !c.mailApiKey ||
      (c.mailProvider === 'generic' && !c.mailApiUrl)
    ) {
      throw new Error(
        'Production requires MAIL_TRANSPORT=http plus MAIL_API_URL and MAIL_API_KEY: password reset and email verification must be deliverable.'
      );
    }
    if (!c.publicWebUrl.startsWith('https://')) {
      throw new Error(
        'PUBLIC_WEB_URL must be the public https origin in production (email links point at it).'
      );
    }
    if (!c.publicApiUrl.startsWith('https://')) {
      throw new Error(
        'PUBLIC_API_URL must be the public https API origin in production (calendar links point at it).'
      );
    }
    if (!c.mailWebhookSecret) {
      throw new Error(
        'MAIL_WEBHOOK_SECRET is required in production so bounces and complaints are received and alerted.'
      );
    }
    if (!c.mailCanaryTo) {
      throw new Error(
        'MAIL_CANARY_TO is required in production so a broken provider is detected before members notice.'
      );
    }
    if (!c.emailWorker && !c.mailCanaryDisabled) {
      throw new Error(
        'EMAIL_WORKER=off disables the daily canary; set MAIL_CANARY_DISABLED=1 only for a deliberate drill.'
      );
    }
    if (!c.reportEmail) {
      throw new Error(
        'REPORT_NOTIFICATION_EMAIL is required in production so new safety reports alert an operator.'
      );
    }
  }

  if (c.isProduction && (c.jwtSecret.length < 32 || isPlaceholderSecret(c.jwtSecret))) {
    throw new Error(
      'JWT_SECRET must be set to a random string of at least 32 characters in production'
    );
  }
  if (
    c.isProduction &&
    (c.moderatorJwtSecret.length < 32 || isPlaceholderSecret(c.moderatorJwtSecret))
  ) {
    throw new Error(
      'MODERATOR_JWT_SECRET must be set to a random string of at least 32 characters in production.'
    );
  }
  if (
    c.isProduction &&
    c.moderationIpAllowlist.length > 0 &&
    c.moderationTrustedProxyIps.length === 0
  ) {
    throw new Error(
      'MODERATION_TRUSTED_PROXY_IPS must identify the reverse proxy in production; otherwise X-Forwarded-For cannot be trusted and moderation access fails closed.'
    );
  }
  if (
    !Number.isInteger(c.refreshRotationGraceSeconds) ||
    c.refreshRotationGraceSeconds < 0 ||
    c.refreshRotationGraceSeconds > 300
  ) {
    throw new Error('REFRESH_ROTATION_GRACE_SECONDS must be a whole number between 0 and 300.');
  }
  if (
    !Number.isInteger(c.sessionIdleDays) ||
    c.sessionIdleDays < 1 ||
    c.sessionIdleDays > 365 ||
    !Number.isInteger(c.sessionAbsoluteDays) ||
    c.sessionAbsoluteDays < c.sessionIdleDays ||
    c.sessionAbsoluteDays > 365
  ) {
    throw new Error(
      'Session caps are invalid: SESSION_IDLE_DAYS must be 1-365 and SESSION_ABSOLUTE_DAYS must be between SESSION_IDLE_DAYS and 365.'
    );
  }
  if (
    !Number.isFinite(c.moderatorSessionIdleMinutes) ||
    c.moderatorSessionIdleMinutes < 1 ||
    c.moderatorSessionIdleMinutes > 1440 ||
    !Number.isFinite(c.moderatorSessionAbsoluteHours) ||
    c.moderatorSessionAbsoluteHours < 1 ||
    c.moderatorSessionAbsoluteHours > 168 ||
    c.moderatorSessionAbsoluteHours * 60 < c.moderatorSessionIdleMinutes
  ) {
    throw new Error(
      'Moderator session TTLs are invalid: idle must be 1-1440 minutes, absolute 1-168 hours, and absolute cannot be shorter than idle.'
    );
  }
  if (
    !Number.isFinite(c.moderatorReauthMinutes) ||
    c.moderatorReauthMinutes < 1 ||
    c.moderatorReauthMinutes > 60
  ) {
    throw new Error('MODERATOR_REAUTH_MINUTES must be between 1 and 60.');
  }
  if (
    !Number.isFinite(c.moderatorAuthEventRetentionDays) ||
    c.moderatorAuthEventRetentionDays < 30 ||
    c.moderatorAuthEventRetentionDays > 3650
  ) {
    throw new Error('MODERATOR_AUTH_EVENT_RETENTION_DAYS must be between 30 and 3650.');
  }
  if (c.isProduction && c.moderationIpAllowlist.length === 0) {
    throw new Error('MODERATION_IP_ALLOWLIST must list the operator IPs/CIDRs in production.');
  }
  if (
    !Number.isFinite(c.safetyFirstResponseHours) ||
    c.safetyFirstResponseHours < 1 ||
    c.safetyFirstResponseHours > 168
  ) {
    throw new Error('SAFETY_FIRST_RESPONSE_HOURS must be between 1 and 168 hours.');
  }
  if (
    !Number.isFinite(c.safetyUrgentResponseHours) ||
    c.safetyUrgentResponseHours < 1 ||
    c.safetyUrgentResponseHours > 168
  ) {
    throw new Error('SAFETY_URGENT_RESPONSE_HOURS must be between 1 and 168 hours.');
  }
  if (c.safetyUrgentResponseHours > c.safetyFirstResponseHours) {
    throw new Error('SAFETY_URGENT_RESPONSE_HOURS cannot exceed SAFETY_FIRST_RESPONSE_HOURS.');
  }
  if (c.isProduction && !c.sentryDsn) {
    throw new Error(
      'SENTRY_DSN is required in production: error tracking must not be silently disabled.'
    );
  }
  if (c.isProduction && !c.opsAlertWebhookUrl) {
    throw new Error(
      'OPS_ALERT_WEBHOOK_URL is required in production: operational alerts must not be silently dropped.'
    );
  }
  if (c.isProduction && (!c.safetySlaOwner || !c.safetySlaBackup || !c.safetyEscalationEmail)) {
    throw new Error(
      'SAFETY_SLA_OWNER, SAFETY_SLA_BACKUP and SAFETY_ESCALATION_EMAIL are required in production: an SLA needs a named owner, a named backup and an escalation address.'
    );
  }
  if (
    c.isProduction &&
    (c.appealSecretEnv.length < 32 || isPlaceholderSecret(c.appealSecretEnv))
  ) {
    throw new Error(
      'APPEAL_SECRET (at least 32 characters) is required in production: signed appeal links must not reuse the member JWT secret.'
    );
  }
  if (c.isProduction && isPlaceholderSecret(c.emailPreferencesSecret)) {
    throw new Error(
      'EMAIL_PREFERENCES_SECRET must be a random string in production, not a documented placeholder.'
    );
  }
  if (c.isProduction && c.metricsToken && isPlaceholderSecret(c.metricsToken)) {
    throw new Error(
      'METRICS_TOKEN must be a random string in production when set, not a documented placeholder.'
    );
  }
  if (c.isProduction && c.databaseUrl && isPlaceholderSecret(c.databaseUrl)) {
    throw new Error('DATABASE_URL must not use a documented placeholder password in production.');
  }
  if (c.isProduction && c.postgresPassword && isPlaceholderSecret(c.postgresPassword)) {
    throw new Error(
      'POSTGRES_PASSWORD must not use a documented placeholder password in production.'
    );
  }
  if (c.isProduction) {
    const problems = authDeploymentProblems({
      cookieMode: c.authRefreshCookie,
      production: true,
      webOrigin: c.publicWebUrl,
      apiOrigin: c.publicApiUrl,
      corsOrigins: c.effectiveOrigins,
      corsExplicit: c.configuredOrigins.length > 0,
    });
    if (problems.length > 0) {
      throw new Error(`AUTH_DEPLOYMENT_REFUSED: ${problems.join(' ')}`);
    }
  }
}
