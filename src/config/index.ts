import dotenv from 'dotenv';
import os from 'node:os';
import path from 'node:path';
import {
  parseCorsOrigins,
  retentionDays,
  validateRuntimeConfig,
} from './validation';

dotenv.config();

const nodeEnv = (process.env.NODE_ENV || 'development').trim();
const isProduction = nodeEnv === 'production';

const DEV_JWT_FALLBACK = 'dev-only-tillsamanas-insecure-secret';
const jwtSecret = process.env.JWT_SECRET?.trim() || (isProduction ? '' : DEV_JWT_FALLBACK);

const mailTransport = (process.env.MAIL_TRANSPORT || (isProduction ? 'http' : 'log')).toLowerCase();
const mailProvider = (process.env.MAIL_PROVIDER || 'generic').toLowerCase();
const mailApiUrl =
  process.env.MAIL_API_URL?.trim() ||
  (mailProvider === 'resend'
    ? 'https://api.resend.com/emails'
    : mailProvider === 'postmark'
      ? 'https://api.postmarkapp.com/email'
      : '');
const mailApiKey = process.env.MAIL_API_KEY?.trim() || '';
const mailFrom = process.env.MAIL_FROM?.trim() || 'Tillsamanas <noreply@tillsamanas.se>';
const publicWebUrl = process.env.PUBLIC_WEB_URL || 'http://localhost:3344';
const publicApiUrl = process.env.PUBLIC_API_URL || 'http://localhost:4000/api/v1';

const reportEmail = process.env.REPORT_NOTIFICATION_EMAIL?.trim() || '';
const emailWorker = (process.env.EMAIL_WORKER || 'on').toLowerCase() !== 'off';
const mailWebhookSecret = process.env.MAIL_WEBHOOK_SECRET?.trim() || '';
const mailCanaryTo = process.env.MAIL_CANARY_TO?.trim() || '';
const mailCanaryMaxAgeHours = Number(process.env.MAIL_CANARY_MAX_AGE_HOURS || '26');
const mailCanaryDisabled = (process.env.MAIL_CANARY_DISABLED || '0').toLowerCase() === '1';
const moderatorJwtSecret =
  process.env.MODERATOR_JWT_SECRET?.trim() ||
  (isProduction ? '' : 'dev-only-moderator-secret-never-use-in-production');

const indexNowKey = process.env.INDEXNOW_KEY?.trim() || '';
if (indexNowKey && !/^[A-Za-z0-9-]{8,128}$/.test(indexNowKey)) {
  throw new Error('INDEXNOW_KEY must be 8-128 characters using only a-z, A-Z, 0-9 and -.');
}

const moderationIpAllowlist = (process.env.MODERATION_IP_ALLOWLIST || '')
  .split(',')
  .map((ip) => ip.trim())
  .filter(Boolean);
const moderationTrustedProxyIps = (process.env.MODERATION_TRUSTED_PROXY_IPS || '')
  .split(',')
  .map((ip) => ip.trim())
  .filter(Boolean);
const moderatorSessionIdleMinutes = parseInt(
  process.env.MODERATOR_SESSION_IDLE_MINUTES || '30',
  10
);
const moderatorSessionAbsoluteHours = parseInt(
  process.env.MODERATOR_SESSION_ABSOLUTE_HOURS || '8',
  10
);
const moderatorReauthMinutes = parseInt(process.env.MODERATOR_REAUTH_MINUTES || '5', 10);
const moderatorAuthEventRetentionDays = parseInt(
  process.env.MODERATOR_AUTH_EVENT_RETENTION_DAYS || '180',
  10
);

const retentionSessionDays = retentionDays('RETENTION_SESSION_DAYS', 30, process.env);
const retentionAuthTokenDays = retentionDays('RETENTION_AUTH_TOKEN_DAYS', 7, process.env);
const retentionReadNotificationDays = retentionDays(
  'RETENTION_READ_NOTIFICATION_DAYS',
  90,
  process.env
);
const retentionUnreadNotificationDays = retentionDays(
  'RETENTION_UNREAD_NOTIFICATION_DAYS',
  365,
  process.env
);
const retentionSentEmailDays = retentionDays('RETENTION_SENT_EMAIL_DAYS', 90, process.env);
const retentionFailedEmailDays = retentionDays('RETENTION_FAILED_EMAIL_DAYS', 180, process.env);
if (retentionUnreadNotificationDays < retentionReadNotificationDays) {
  throw new Error(
    'RETENTION_UNREAD_NOTIFICATION_DAYS cannot be shorter than RETENTION_READ_NOTIFICATION_DAYS: unread notices must not be pruned before read ones.'
  );
}

const authRefreshCookie = ['1', 'true', 'yes', 'on'].includes(
  (process.env.AUTH_REFRESH_COOKIE || '').trim().toLowerCase()
);
const refreshRotationGraceSeconds = Number(
  process.env.REFRESH_ROTATION_GRACE_SECONDS?.trim() || '30'
);
const sessionIdleDays = parseInt(process.env.SESSION_IDLE_DAYS || '7', 10);
const sessionAbsoluteDays = parseInt(process.env.SESSION_ABSOLUTE_DAYS || '30', 10);

const retentionDryRunRaw = (process.env.RETENTION_DRY_RUN || '').trim().toLowerCase();
const retentionDryRun =
  retentionDryRunRaw === '' || ['1', 'true', 'yes', 'on'].includes(retentionDryRunRaw);
if (
  retentionDryRunRaw !== '' &&
  !retentionDryRun &&
  !['0', 'false', 'no', 'off'].includes(retentionDryRunRaw)
) {
  throw new Error('RETENTION_DRY_RUN must be one of: 1/0, true/false, yes/no, on/off.');
}

const moderatorJwtExpiresIn = process.env.MODERATOR_JWT_EXPIRES_IN || '30m';
const emailPreferencesSecret = process.env.EMAIL_PREFERENCES_SECRET?.trim() || jwtSecret;
const emailComplaintRateAlert = Number(process.env.EMAIL_COMPLAINT_RATE_ALERT || '0.001');
const emailBounceRateAlert = Number(process.env.EMAIL_BOUNCE_RATE_ALERT || '0.02');
const opsAlertWebhookUrl = process.env.OPS_ALERT_WEBHOOK_URL?.trim() || '';
const reportSlaHours = parseInt(process.env.REPORT_SLA_HOURS || '24', 10);
const metricsToken = process.env.METRICS_TOKEN?.trim() || '';
const sentryDsn = process.env.SENTRY_DSN?.trim() || '';
const sentryEnvironment = process.env.SENTRY_ENVIRONMENT?.trim() || nodeEnv;
const sentryRelease = process.env.SENTRY_RELEASE?.trim() || '';
const moderationConsoleUrl = (
  process.env.MODERATION_CONSOLE_URL?.trim() || `${publicApiUrl}/moderation/console`
).replace(/\/$/, '');
const appealSecretEnv = process.env.APPEAL_SECRET?.trim() || '';
const appealSecret = appealSecretEnv || jwtSecret;
const safetySlaOwner = process.env.SAFETY_SLA_OWNER?.trim() || '';
const safetySlaBackup = process.env.SAFETY_SLA_BACKUP?.trim() || '';
const safetyEscalationEmail = process.env.SAFETY_ESCALATION_EMAIL?.trim() || reportEmail;
const safetyFirstResponseHours = parseInt(
  process.env.SAFETY_FIRST_RESPONSE_HOURS || String(reportSlaHours),
  10
);
const safetyUrgentResponseHours = parseInt(process.env.SAFETY_URGENT_RESPONSE_HOURS || '4', 10);
const officialHostDomains = (process.env.OFFICIAL_HOST_DOMAINS || 'tillsamanas.se')
  .split(',')
  .map((domain) => domain.trim().toLowerCase().replace(/^@/, ''))
  .filter(Boolean);

const { configuredOrigins, effectiveOrigins } = parseCorsOrigins(
  process.env.CORS_ORIGIN,
  isProduction
);

validateRuntimeConfig({
  isProduction,
  jwtSecret,
  moderatorJwtSecret,
  mailTransport,
  mailProvider,
  mailApiUrl,
  mailApiKey,
  mailWebhookSecret,
  mailCanaryTo,
  mailCanaryMaxAgeHours,
  mailCanaryDisabled,
  emailWorker,
  publicWebUrl,
  publicApiUrl,
  reportEmail,
  emailComplaintRateAlert,
  emailBounceRateAlert,
  moderationIpAllowlist,
  moderationTrustedProxyIps,
  refreshRotationGraceSeconds,
  sessionIdleDays,
  sessionAbsoluteDays,
  moderatorSessionIdleMinutes,
  moderatorSessionAbsoluteHours,
  moderatorReauthMinutes,
  moderatorAuthEventRetentionDays,
  safetyFirstResponseHours,
  safetyUrgentResponseHours,
  sentryDsn,
  opsAlertWebhookUrl,
  safetySlaOwner,
  safetySlaBackup,
  safetyEscalationEmail,
  appealSecretEnv,
  emailPreferencesSecret,
  metricsToken,
  databaseUrl: process.env.DATABASE_URL?.trim() || '',
  postgresPassword: process.env.POSTGRES_PASSWORD?.trim() || '',
  authRefreshCookie,
  configuredOrigins,
  effectiveOrigins,
});

export const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  nodeEnv,
  isProduction,
  jwtSecret,
  jwtExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '15m',
  refreshTokenTtlDays: parseInt(process.env.REFRESH_TOKEN_TTL_DAYS || '30', 10),
  authRefreshCookie,
  refreshRotationGraceSeconds,
  sessionIdleDays,
  sessionAbsoluteDays,
  publicWebUrl,
  publicApiUrl,
  indexNowKey,
  reportEmail,
  reportSlaHours,
  moderationConsoleUrl,
  appealSecret,
  officialHostDomains,
  safetySlaOwner,
  safetySlaBackup,
  safetyEscalationEmail,
  safetyFirstResponseHours,
  safetyUrgentResponseHours,
  emailWorker,
  moderatorJwtSecret,
  moderationIpAllowlist,
  moderationTrustedProxyIps,
  moderatorSessionIdleMinutes,
  moderatorSessionAbsoluteHours,
  moderatorReauthMinutes,
  moderatorAuthEventRetentionDays,
  retention: {
    dryRun: retentionDryRun,
    windows: {
      sessionDays: retentionSessionDays,
      authTokenDays: retentionAuthTokenDays,
      readNotificationDays: retentionReadNotificationDays,
      unreadNotificationDays: retentionUnreadNotificationDays,
      sentEmailDays: retentionSentEmailDays,
      failedEmailDays: retentionFailedEmailDays,
    },
  },
  moderatorJwtExpiresIn,
  emailPreferencesSecret,
  emailComplaintRateAlert,
  emailBounceRateAlert,
  opsAlertWebhookUrl,
  metricsToken,
  sentry: {
    dsn: sentryDsn,
    environment: sentryEnvironment,
    release: sentryRelease || undefined,
  },
  mail: {
    transport: mailTransport as 'log' | 'file' | 'http',
    provider: mailProvider as 'generic' | 'resend' | 'postmark',
    dir: process.env.MAIL_DIR || path.join(os.tmpdir(), 'tillsamanas-mail'),
    apiUrl: mailApiUrl,
    apiKey: mailApiKey,
    from: mailFrom,
    webhookSecret: mailWebhookSecret,
    canaryTo: mailCanaryTo,
    canaryMaxAgeHours: mailCanaryMaxAgeHours,
    canaryDisabled: mailCanaryDisabled,
  },
  corsOrigin: effectiveOrigins,
};
