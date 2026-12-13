import dotenv from 'dotenv';
import os from 'node:os';
import path from 'node:path';
import { authDeploymentProblems, canonicalOrigin } from '../services/authDeployment';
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
// Keep the operator's exact values so the boot guard and release gate make the
// same decision on the same bytes. A trailing slash is rejected in cookie mode
// by the shared guard instead of being normalized into a false pass.
const publicWebUrl = process.env.PUBLIC_WEB_URL || 'http://localhost:3344';
const publicApiUrl = process.env.PUBLIC_API_URL || 'http://localhost:4000/api/v1';
const reportEmail = process.env.REPORT_NOTIFICATION_EMAIL?.trim() || '';
const emailWorker = (process.env.EMAIL_WORKER || 'on').toLowerCase() !== 'off';
const mailWebhookSecret = process.env.MAIL_WEBHOOK_SECRET?.trim() || '';
// The destination for the daily delivery canary. Production requires it; the
// empty development value disables the canary instead of silently mailing a
// real person or inventing an address.
const mailCanaryTo = process.env.MAIL_CANARY_TO?.trim() || '';
const mailCanaryMaxAgeHours = Number(process.env.MAIL_CANARY_MAX_AGE_HOURS || '26');
// Explicit opt-out for a deliberate worker-off drill. Without it, production
// refuses to disable the outbox while a canary inbox is configured.
const mailCanaryDisabled = (process.env.MAIL_CANARY_DISABLED || '0').toLowerCase() === '1';
const moderatorJwtSecret =
  process.env.MODERATOR_JWT_SECRET?.trim() ||
  (isProduction ? '' : 'dev-only-moderator-secret-never-use-in-production');
const moderatorMfaKey =
  process.env.MODERATOR_MFA_KEY?.trim() ||
  (isProduction ? '' : 'dev-only-moderator-mfa-key-never-use-in-production');
// Member factors get their own key when configured, so rotating one principal's
// key does not invalidate the other's enrollments. The moderator key is the
// documented fallback: production already refuses to boot without it.
const memberMfaKey = process.env.MEMBER_MFA_KEY?.trim() || moderatorMfaKey;
// WebAuthn binds a credential to one relying-party id and origin. Both default
// to the public website so a local or single-domain deployment needs no new
// variables; a split web/API deployment sets them explicitly.
const publicWebOrigin = (() => {
  try {
    return new URL(publicWebUrl).origin;
  } catch {
    return 'http://localhost:3344';
  }
})();
const webauthnRpId = process.env.WEBAUTHN_RP_ID?.trim() || new URL(publicWebOrigin).hostname;
const webauthnOrigin = process.env.WEBAUTHN_ORIGIN?.trim() || publicWebOrigin;
const webauthnRpName = process.env.WEBAUTHN_RP_NAME?.trim() || 'Tillsamanas';
const moderationIpAllowlist = (process.env.MODERATION_IP_ALLOWLIST || '')
  .split(',')
  .map((ip) => ip.trim())
  .filter(Boolean);
// X-Forwarded-For is only trusted when the socket belongs to one of these
// proxies. A direct request can spoof the header, but it cannot spoof the
// source address of the TCP socket.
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
// Operational data is pruned on fixed windows; safety evidence and suppression
// state are deliberately NOT configurable here (see docs/DATA_RETENTION.md).
// A typo in one of these values must fail boot, not silently keep data forever.
function retentionDays(name: string, fallback: number): number {
  const raw = process.env[name]?.trim() ?? '';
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
const retentionSessionDays = retentionDays('RETENTION_SESSION_DAYS', 30);
const retentionAuthTokenDays = retentionDays('RETENTION_AUTH_TOKEN_DAYS', 7);
const retentionReadNotificationDays = retentionDays('RETENTION_READ_NOTIFICATION_DAYS', 90);
const retentionUnreadNotificationDays = retentionDays('RETENTION_UNREAD_NOTIFICATION_DAYS', 365);
const retentionSentEmailDays = retentionDays('RETENTION_SENT_EMAIL_DAYS', 90);
const retentionFailedEmailDays = retentionDays('RETENTION_FAILED_EMAIL_DAYS', 180);
if (retentionUnreadNotificationDays < retentionReadNotificationDays) {
  throw new Error(
    'RETENTION_UNREAD_NOTIFICATION_DAYS cannot be shorter than RETENTION_READ_NOTIFICATION_DAYS: unread notices must not be pruned before read ones.'
  );
}
// Reversible cookie-refresh migration. Off by default: the body-token flow
// remains the contract for native clients until they migrate.
const authRefreshCookie = ['1', 'true', 'yes', 'on'].includes(
  (process.env.AUTH_REFRESH_COOKIE || '').trim().toLowerCase()
);
// Short rotation grace for concurrent browser tabs. Inside the window a
// request that presents the immediately previous token receives the token the
// winning rotation issued, so both tabs keep the same valid cookie. Applies
// only to cookie-authenticated rotations. 0 is the incident rollback switch:
// strict single-use with a quiet 401 (no revocation, no alert).
const refreshRotationGraceSeconds = Number(
  process.env.REFRESH_ROTATION_GRACE_SECONDS?.trim() || '30'
);
// Member session caps. The idle window moves on activity; the absolute window
// never moves, so a stolen refresh token cannot stay alive forever.
const sessionIdleDays = parseInt(process.env.SESSION_IDLE_DAYS || '7', 10);
const sessionAbsoluteDays = parseInt(process.env.SESSION_ABSOLUTE_DAYS || '30', 10);
const retentionDryRunRaw = (process.env.RETENTION_DRY_RUN || '').trim().toLowerCase();
// A destructive daily job must be enabled explicitly. Unset means dry-run, so
// a new deployment cannot delete rows before an operator reviews the counts.
const retentionDryRun = retentionDryRunRaw === '' || ['1', 'true', 'yes', 'on'].includes(retentionDryRunRaw);
if (
  retentionDryRunRaw !== '' &&
  !retentionDryRun &&
  !['0', 'false', 'no', 'off'].includes(retentionDryRunRaw)
) {
  throw new Error('RETENTION_DRY_RUN must be one of: 1/0, true/false, yes/no, on/off.');
}
const moderatorJwtExpiresIn = process.env.MODERATOR_JWT_EXPIRES_IN || '30m';
const emailPreferencesSecret =
  process.env.EMAIL_PREFERENCES_SECRET?.trim() || jwtSecret;
// Spam-complaint rate at which the ops monitor alerts. 0.001 = 0.1%, the
// level mailbox providers treat as harmful for a sending domain.
const emailComplaintRateAlert = Number(process.env.EMAIL_COMPLAINT_RATE_ALERT || '0.001');
// Bounce rate at which the ops monitor alerts. 0.02 = 2%, a common hard-bounce
// threshold; transient soft bounces still need volume before they page.
const emailBounceRateAlert = Number(process.env.EMAIL_BOUNCE_RATE_ALERT || '0.02');
const opsAlertWebhookUrl = process.env.OPS_ALERT_WEBHOOK_URL?.trim() || '';
const reportSlaHours = parseInt(process.env.REPORT_SLA_HOURS || '24', 10);
const metricsToken = process.env.METRICS_TOKEN?.trim() || '';
// Error tracking is operational telemetry, not product analytics. The DSN is
// optional for local development and required in production.
const sentryDsn = process.env.SENTRY_DSN?.trim() || '';
const sentryEnvironment = process.env.SENTRY_ENVIRONMENT?.trim() || nodeEnv;
const sentryRelease = process.env.SENTRY_RELEASE?.trim() || '';
// The console is served by this API on the same origin, so the browser calls
// the API directly. A web-server proxy would make every request arrive from
// the Next.js IP and defeat MODERATION_IP_ALLOWLIST.
const moderationConsoleUrl = (
  process.env.MODERATION_CONSOLE_URL?.trim() || `${publicApiUrl}/moderation/console`
).replace(/\/$/, '');
// Appeal links are signed separately from member sessions so a suspended user
// (whose sessions are revoked) can still contest the decision.
const appealSecret = process.env.APPEAL_SECRET?.trim() || jwtSecret;
// A real first-response promise needs a named owner, a backup and an escalation
// address, not only a number in metrics.
const safetySlaOwner = process.env.SAFETY_SLA_OWNER?.trim() || '';
const safetySlaBackup = process.env.SAFETY_SLA_BACKUP?.trim() || '';
const safetyEscalationEmail =
  process.env.SAFETY_ESCALATION_EMAIL?.trim() || reportEmail;
const safetyFirstResponseHours = parseInt(
  process.env.SAFETY_FIRST_RESPONSE_HOURS || String(reportSlaHours),
  10
);
const safetyUrgentResponseHours = parseInt(
  process.env.SAFETY_URGENT_RESPONSE_HOURS || '4',
  10
);

if (!['log', 'file', 'http'].includes(mailTransport)) {
  throw new Error('MAIL_TRANSPORT must be one of: log, file, http');
}

if (!['generic', 'resend', 'postmark'].includes(mailProvider)) {
  throw new Error('MAIL_PROVIDER must be one of: generic, resend, postmark');
}

if (
  !Number.isFinite(emailComplaintRateAlert) ||
  emailComplaintRateAlert <= 0 ||
  emailComplaintRateAlert > 1
) {
  throw new Error('EMAIL_COMPLAINT_RATE_ALERT must be a ratio greater than 0 and at most 1');
}
if (
  !Number.isFinite(emailBounceRateAlert) ||
  emailBounceRateAlert <= 0 ||
  emailBounceRateAlert > 1
) {
  throw new Error('EMAIL_BOUNCE_RATE_ALERT must be a ratio greater than 0 and at most 1');
}
if (
  !Number.isFinite(mailCanaryMaxAgeHours) ||
  mailCanaryMaxAgeHours < 24 ||
  mailCanaryMaxAgeHours > 168
) {
  throw new Error('MAIL_CANARY_MAX_AGE_HOURS must be between 24 and 168 hours');
}
if (mailCanaryTo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mailCanaryTo)) {
  throw new Error('MAIL_CANARY_TO must be a valid email address');
}

if (isProduction) {
  if (mailTransport !== 'http' || !mailApiKey || (mailProvider === 'generic' && !mailApiUrl)) {
    throw new Error(
      'Production requires MAIL_TRANSPORT=http plus MAIL_API_URL and MAIL_API_KEY: password reset and email verification must be deliverable.'
    );
  }
  if (!publicWebUrl.startsWith('https://')) {
    throw new Error('PUBLIC_WEB_URL must be the public https origin in production (email links point at it).');
  }
  if (!publicApiUrl.startsWith('https://')) {
    throw new Error('PUBLIC_API_URL must be the public https API origin in production (calendar links point at it).');
  }
  if (!mailWebhookSecret) {
    throw new Error('MAIL_WEBHOOK_SECRET is required in production so bounces and complaints are received and alerted.');
  }
  if (!mailCanaryTo) {
    throw new Error('MAIL_CANARY_TO is required in production so a broken provider is detected before members notice.');
  }
  if (!emailWorker && !mailCanaryDisabled) {
    throw new Error(
      'EMAIL_WORKER=off disables the daily canary; set MAIL_CANARY_DISABLED=1 only for a deliberate drill.'
    );
  }
  if (!reportEmail) {
    throw new Error('REPORT_NOTIFICATION_EMAIL is required in production so new safety reports alert an operator.');
  }
}

if (isProduction && jwtSecret.length < 32) {
  throw new Error(
    'JWT_SECRET must be set to a random string of at least 32 characters in production'
  );
}

if (isProduction && moderatorJwtSecret.length < 32) {
  throw new Error(
    'MODERATOR_JWT_SECRET must be set to a random string of at least 32 characters in production.'
  );
}
if (isProduction && moderatorMfaKey.length < 32) {
  throw new Error(
    'MODERATOR_MFA_KEY (at least 32 characters) is required in production to encrypt TOTP secrets at rest.'
  );
}
if (isProduction && memberMfaKey.length < 32) {
  throw new Error(
    'MEMBER_MFA_KEY (at least 32 characters) is required in production to encrypt member TOTP secrets at rest.'
  );
}
if (
  isProduction &&
  moderationIpAllowlist.length > 0 &&
  moderationTrustedProxyIps.length === 0
) {
  throw new Error(
    'MODERATION_TRUSTED_PROXY_IPS must identify the reverse proxy in production; otherwise X-Forwarded-For cannot be trusted and moderation access fails closed.'
  );
}
if (
  !Number.isInteger(refreshRotationGraceSeconds) ||
  refreshRotationGraceSeconds < 0 ||
  refreshRotationGraceSeconds > 300
) {
  throw new Error(
    'REFRESH_ROTATION_GRACE_SECONDS must be a whole number between 0 and 300.'
  );
}
if (
  !Number.isInteger(sessionIdleDays) ||
  sessionIdleDays < 1 ||
  sessionIdleDays > 365 ||
  !Number.isInteger(sessionAbsoluteDays) ||
  sessionAbsoluteDays < sessionIdleDays ||
  sessionAbsoluteDays > 365
) {
  throw new Error(
    'Session caps are invalid: SESSION_IDLE_DAYS must be 1-365 and SESSION_ABSOLUTE_DAYS must be between SESSION_IDLE_DAYS and 365.'
  );
}
if (
  !Number.isFinite(moderatorSessionIdleMinutes) ||
  moderatorSessionIdleMinutes < 1 ||
  moderatorSessionIdleMinutes > 1440 ||
  !Number.isFinite(moderatorSessionAbsoluteHours) ||
  moderatorSessionAbsoluteHours < 1 ||
  moderatorSessionAbsoluteHours > 168 ||
  moderatorSessionAbsoluteHours * 60 < moderatorSessionIdleMinutes
) {
  throw new Error(
    'Moderator session TTLs are invalid: idle must be 1-1440 minutes, absolute 1-168 hours, and absolute cannot be shorter than idle.'
  );
}
if (
  !Number.isFinite(moderatorReauthMinutes) ||
  moderatorReauthMinutes < 1 ||
  moderatorReauthMinutes > 60
) {
  throw new Error('MODERATOR_REAUTH_MINUTES must be between 1 and 60.');
}
if (
  !Number.isFinite(moderatorAuthEventRetentionDays) ||
  moderatorAuthEventRetentionDays < 30 ||
  moderatorAuthEventRetentionDays > 3650
) {
  throw new Error('MODERATOR_AUTH_EVENT_RETENTION_DAYS must be between 30 and 3650.');
}

// Moderation is an internal capability. In production it is reachable only
// from an explicitly configured operator network, never from the public web.
if (isProduction && moderationIpAllowlist.length === 0) {
  throw new Error(
    'MODERATION_IP_ALLOWLIST must list the operator IPs/CIDRs in production.'
  );
}

if (
  !Number.isFinite(safetyFirstResponseHours) ||
  safetyFirstResponseHours < 1 ||
  safetyFirstResponseHours > 168
) {
  throw new Error('SAFETY_FIRST_RESPONSE_HOURS must be between 1 and 168 hours.');
}
if (
  !Number.isFinite(safetyUrgentResponseHours) ||
  safetyUrgentResponseHours < 1 ||
  safetyUrgentResponseHours > 168
) {
  throw new Error('SAFETY_URGENT_RESPONSE_HOURS must be between 1 and 168 hours.');
}
if (safetyUrgentResponseHours > safetyFirstResponseHours) {
  throw new Error('SAFETY_URGENT_RESPONSE_HOURS cannot exceed SAFETY_FIRST_RESPONSE_HOURS.');
}
if (isProduction && !sentryDsn) {
  throw new Error(
    'SENTRY_DSN is required in production: error tracking must not be silently disabled.'
  );
}
if (isProduction && !opsAlertWebhookUrl) {
  throw new Error(
    'OPS_ALERT_WEBHOOK_URL is required in production: operational alerts must not be silently dropped.'
  );
}
if (isProduction && (!safetySlaOwner || !safetySlaBackup || !safetyEscalationEmail)) {
  throw new Error(
    'SAFETY_SLA_OWNER, SAFETY_SLA_BACKUP and SAFETY_ESCALATION_EMAIL are required in production: an SLA needs a named owner, a named backup and an escalation address.'
  );
}
if (
  isProduction &&
  (!process.env.APPEAL_SECRET || process.env.APPEAL_SECRET.trim().length < 32)
) {
  throw new Error(
    'APPEAL_SECRET (at least 32 characters) is required in production: signed appeal links must not reuse the member JWT secret.'
  );
}

const defaultDevOrigins = [
  'http://localhost:3344',
  'http://127.0.0.1:3344',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];

const configuredOrigins = (process.env.CORS_ORIGIN || '')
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

const effectiveOrigins = configuredOrigins.length > 0 ? configuredOrigins : defaultDevOrigins;

// SameSite=Strict cannot cross a site boundary. Refuse to boot a production
// API when the public web/API origins or the CORS list would silently break
// the browser client. Cookie mode additionally requires same-site origins and
// the hardened cookie policy. Development stays permissive so localhost ports
// (which are same-site) keep working.
if (isProduction) {
  const problems = authDeploymentProblems({
    cookieMode: authRefreshCookie,
    production: true,
    webOrigin: publicWebUrl,
    apiOrigin: publicApiUrl,
    corsOrigins: effectiveOrigins,
    corsExplicit: configuredOrigins.length > 0,
  });
  if (problems.length > 0) {
    throw new Error(`AUTH_DEPLOYMENT_REFUSED: ${problems.join(' ')}`);
  }
}

export const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  nodeEnv,
  isProduction,
  jwtSecret,
  // Short-lived access tokens; the refresh session is what actually lasts.
  jwtExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '15m',
  refreshTokenTtlDays: parseInt(process.env.REFRESH_TOKEN_TTL_DAYS || '30', 10),
  authRefreshCookie,
  refreshRotationGraceSeconds,
  sessionIdleDays,
  sessionAbsoluteDays,
  publicWebUrl,
  publicApiUrl,
  reportEmail,
  reportSlaHours,
  moderationConsoleUrl,
  appealSecret,
  safetySlaOwner,
  safetySlaBackup,
  safetyEscalationEmail,
  safetyFirstResponseHours,
  safetyUrgentResponseHours,
  emailWorker,
  moderatorJwtSecret,
  moderatorMfaKey,
  memberMfaKey,
  webauthn: {
    rpId: webauthnRpId,
    origin: webauthnOrigin,
    rpName: webauthnRpName,
  },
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
    release: sentryRelease || undefined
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
    canaryDisabled: mailCanaryDisabled
  },
  corsOrigin: effectiveOrigins,
};
