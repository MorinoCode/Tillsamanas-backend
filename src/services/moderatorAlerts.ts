import { alertOps, enqueueEmail } from './emailOutbox';
import { moderatorSecurityEmail } from './emailTemplates';

const lastOpsAlert = new Map<string, number>();
const OPS_ALERT_COOLDOWN_MS = 10 * 60 * 1000;

export type ModeratorAlertKind =
  | 'failed_login'
  | 'mfa_failed'
  | 'new_ip'
  | 'recovery_code_used'
  | 'session_drift';

/**
 * Security alerts contain facts for the moderator/operator, never a password,
 * TOTP secret, recovery code or session bearer token.
 */
export async function alertModeratorSecurity(input: {
  kind: ModeratorAlertKind;
  moderatorId: string;
  email: string;
  ip: string | null;
  userAgent: string | null;
  /** Keeps IP and device drift alerts distinct despite the throttle bucket. */
  dedupeVariant?: string;
}): Promise<void> {
  const template = moderatorSecurityEmail({
    kind: input.kind,
    email: input.email,
    ip: input.ip,
    userAgent: input.userAgent,
    at: new Date(),
  });

  try {
    await enqueueEmail({
      to: input.email,
      subject: template.subject,
      text: template.text,
      kind: 'moderator_security',
      // Throttle the human-facing alert independently of the audit row: a
      // password spray must not turn into a mail bomb. Every attempt is still
      // recorded in ModeratorAuthEvent as its own row.
      dedupeKey: `moderator-security:${input.kind}:${input.moderatorId}:${
        input.dedupeVariant || 'default'
      }:${Math.floor(Date.now() / OPS_ALERT_COOLDOWN_MS)}`,
    });
  } catch (error) {
    console.error('[moderation] security alert email failed:', (error as Error).message);
  }

  // The webhook is an operator signal; throttle it in-process so a password
  // spray cannot turn the alert channel into a denial-of-service target.
  const key = `${input.kind}:${input.moderatorId}`;
  const now = Date.now();
  if (now - (lastOpsAlert.get(key) || 0) < OPS_ALERT_COOLDOWN_MS) return;
  lastOpsAlert.set(key, now);
  try {
    await alertOps(template.subject, template.text);
  } catch (error) {
    console.error('[moderation] security alert webhook failed:', (error as Error).message);
  }
}
