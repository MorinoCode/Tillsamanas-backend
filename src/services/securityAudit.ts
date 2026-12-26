import { prisma } from '../db/prisma';
import { captureBackgroundError } from './errorTracking';
import type { Prisma } from '@prisma/client';

export type SecurityEventName =
  | 'PASSWORD_CHANGED'
  | 'SESSION_REVOKED'
  | 'SESSIONS_REVOKED'
  | 'NEW_DEVICE'
  | 'EMAIL_CHANGE_REQUESTED'
  | 'EMAIL_CHANGE_CONFIRMED'
  | 'EMAIL_CHANGED'
  | 'EMAIL_CHANGE_CONFLICT'
  | 'REFRESH_REUSE_DETECTED'
  | 'MFA_ENABLED'
  | 'MFA_DISABLED'
  | 'MFA_LOGIN_SUCCEEDED'
  | 'MFA_FAILED'
  | 'RECOVERY_CODE_USED'
  | 'PASSKEY_ADDED';

export const SECURITY_EVENT_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Account-security audit is append-only and deliberately best-effort: losing
 * one audit row must not turn a password change or a session revocation into a
 * failed request. The error still reaches the background-error path.
 */
export async function recordSecurityEvent(
  input: {
    userId: string;
    event: SecurityEventName;
    sessionId?: string | null;
    ip?: string | null;
    userAgent?: string | null;
    metadata?: Prisma.InputJsonValue;
  },
  client: Pick<typeof prisma, 'securityEvent'> = prisma
): Promise<void> {
  try {
    await client.securityEvent.create({
      data: {
        userId: input.userId,
        event: input.event,
        sessionId: input.sessionId?.slice(0, 64) || null,
        ip: input.ip?.slice(0, 64) || null,
        userAgent: input.userAgent?.slice(0, 200) || null,
        metadata: input.metadata,
      },
    });
  } catch (err) {
    captureBackgroundError(err, 'security-audit');
    console.error('[security] audit event could not be stored:', (err as Error).message);
  }
}

/** Security audit keeps one year; a hard retention bound avoids an unbounded table. */
export async function pruneSecurityEvents(now = Date.now()): Promise<number> {
  const result = await prisma.securityEvent.deleteMany({
    where: { createdAt: { lt: new Date(now - SECURITY_EVENT_RETENTION_MS) } },
  });
  return result.count;
}
