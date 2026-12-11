import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '../db/prisma';
import { config } from '../config';
import { enqueueEmail } from './emailOutbox';
import { emailChangeConfirmEmail, emailChangedEmail } from './emailTemplates';
import { isLanguage, webPath, type Language } from './lang';
import { recordSecurityEvent } from './securityAudit';
import { revokedSessionData } from './sessions';

/**
 * Two-sided email change.
 *
 * A request never changes the account by itself. The old address must prove it
 * still controls the account and the new address must prove it can receive
 * mail; only then is the unique User.email swapped and every session revoked.
 * Both tokens are stored as SHA-256 hashes and are single-use.
 */
export const EMAIL_CHANGE_TTL_MS = 60 * 60 * 1000;
const EMAIL_CHANGE_GRACE_MS = 24 * 60 * 60 * 1000;

function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function changeLink(lang: Language, token: string): string {
  return `${config.publicWebUrl}${webPath(lang, '/auth/email-change')}?token=${encodeURIComponent(token)}`;
}

export type EmailChangeRequestOutcome = 'created' | 'ignored';
export type EmailChangeConfirmOutcome =
  | 'pending'
  | 'changed'
  | 'invalid'
  | 'conflict';

export async function requestEmailChange(input: {
  userId: string;
  oldEmail: string | null;
  newEmail: string;
  lang: Language;
  locale?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  sessionId?: string | null;
}): Promise<{ outcome: EmailChangeRequestOutcome }> {
  const newEmail = input.newEmail.trim().toLowerCase();
  // Keep the stored address exactly as it is. Legacy rows can contain uppercase
  // characters; the final conditional swap compares against that exact value,
  // so normalizing it here would make a valid request finish as `conflict`.
  const oldEmail = input.oldEmail?.trim() || '';
  const oldEmailKey = oldEmail.toLowerCase();
  const audit = (outcome: EmailChangeRequestOutcome, reason?: string) =>
    recordSecurityEvent({
      userId: input.userId,
      event: 'EMAIL_CHANGE_REQUESTED',
      sessionId: input.sessionId,
      ip: input.ip,
      userAgent: input.userAgent,
      metadata: { outcome, ...(reason ? { reason } : {}) },
    });

  if (!oldEmail || !newEmail || newEmail === oldEmailKey) {
    await audit('ignored', 'same_address');
    return { outcome: 'ignored' };
  }

  // Never reveal whether another account owns the address: the caller gets the
  // same generic response and no mail is sent to either side.
  const owner = await prisma.user.findFirst({
    where: {
      id: { not: input.userId },
      email: { equals: newEmail, mode: 'insensitive' },
    },
    select: { id: true },
  });
  if (owner) {
    await audit('ignored', 'owned');
    return { outcome: 'ignored' };
  }

  const now = new Date();
  const oldToken = randomBytes(32).toString('hex');
  const newToken = randomBytes(32).toString('hex');
  const expiresAt = new Date(now.getTime() + EMAIL_CHANGE_TTL_MS);

  let request;
  try {
    // One pending request per member. The advisory lock serializes concurrent
    // starts for the same user; rotating (delete + insert) stays one atomic
    // transaction even without a database unique constraint on userId.
    request = await prisma.$transaction(async (tx) => {
      // pg_advisory_xact_lock returns void; cast it so Prisma's raw-query
      // deserializer has a scalar column instead of an unsupported void.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${input.userId}))::text`;
      await tx.emailChangeRequest.deleteMany({
        where: {
          OR: [{ userId: input.userId }, { expiresAt: { lt: new Date(now.getTime() - EMAIL_CHANGE_GRACE_MS) } }],
        },
      });
      return tx.emailChangeRequest.create({
        data: {
          userId: input.userId,
          oldEmail,
          newEmail,
          oldTokenHash: hashToken(oldToken),
          newTokenHash: hashToken(newToken),
          expiresAt,
        },
      });
    });
  } catch (err: any) {
    // A concurrent request for the same new address (or another pending row)
    // is indistinguishable from success to the caller.
    if (err?.code === 'P2002') {
      await audit('ignored', 'race');
      return { outcome: 'ignored' };
    }
    throw err;
  }

  const oldTemplate = emailChangeConfirmEmail(input.lang, 'old', changeLink(input.lang, oldToken));
  const newTemplate = emailChangeConfirmEmail(input.lang, 'new', changeLink(input.lang, newToken));
  const locale = input.locale || input.lang;
  try {
    await enqueueEmail({
      to: oldEmail,
      subject: oldTemplate.subject,
      text: oldTemplate.text,
      kind: 'security_email_change_old',
      userId: input.userId,
      locale,
      dedupeKey: `email-change-old:${request.id}`,
    });
    await enqueueEmail({
      to: newEmail,
      subject: newTemplate.subject,
      text: newTemplate.text,
      kind: 'security_email_change_new',
      userId: input.userId,
      locale,
      dedupeKey: `email-change-new:${request.id}`,
    });
  } catch (err) {
    // The request row is the durable state. The generic response is unchanged;
    // the member can request again, which rotates both tokens.
    console.error('[security] email-change confirmation could not be queued:', (err as Error).message);
  }

  await audit('created');
  return { outcome: 'created' };
}

/**
 * Consumes one side of a pending request. The caller cannot choose a side: the
 * token hash determines it. A side can be confirmed once; when both are
 * confirmed the email swap and the session revoke happen in one transaction.
 */
export async function confirmEmailChange(input: {
  token: string;
  ip?: string | null;
  userAgent?: string | null;
}): Promise<{ outcome: EmailChangeConfirmOutcome; revoked?: number }> {
  const tokenHash = hashToken(input.token);
  const now = new Date();
  const request = await prisma.emailChangeRequest.findFirst({
    where: {
      OR: [{ oldTokenHash: tokenHash }, { newTokenHash: tokenHash }],
      expiresAt: { gt: now },
    },
    include: { user: { select: { id: true, locale: true } } },
  });
  if (!request) return { outcome: 'invalid' };

  const side: 'old' | 'new' = request.oldTokenHash === tokenHash ? 'old' : 'new';
  const claimed = await prisma.emailChangeRequest.updateMany({
    where: {
      id: request.id,
      expiresAt: { gt: now },
      ...(side === 'old'
        ? { oldTokenHash: tokenHash, oldConfirmedAt: null }
        : { newTokenHash: tokenHash, newConfirmedAt: null }),
    },
    data: side === 'old' ? { oldConfirmedAt: now } : { newConfirmedAt: now },
  });
  if (claimed.count === 0) return { outcome: 'invalid' };

  await recordSecurityEvent({
    userId: request.userId,
    event: 'EMAIL_CHANGE_CONFIRMED',
    ip: input.ip,
    userAgent: input.userAgent,
    metadata: { side },
  });

  const current = await prisma.emailChangeRequest.findUnique({ where: { id: request.id } });
  if (!current) return { outcome: 'invalid' };
  if (!current.oldConfirmedAt || !current.newConfirmedAt) {
    return { outcome: 'pending' };
  }

  let result: { outcome: 'changed' | 'conflict'; revoked: number };
  try {
    result = await prisma.$transaction(async (tx) => {
      // Claim the row with a conditional delete before swapping the account.
      // A concurrent confirmation or password reset may have removed it after
      // the read above; deleteMany makes that race a clean 400 instead of an
      // uncaught P2025. Only the transaction that deletes the row may act.
      const claimed = await tx.emailChangeRequest.deleteMany({ where: { id: request.id } });
      if (claimed.count === 0) return { outcome: 'conflict', revoked: 0 };

      // The address must still be the one the request started from. Without
      // this condition a stale request could overwrite a newer email change.
      const updated = await tx.user.updateMany({
        where: { id: request.userId, email: current.oldEmail },
        data: { email: current.newEmail, isVerified: true },
      });
      if (updated.count === 0) return { outcome: 'conflict', revoked: 0 };
      // The confirmation link is usually opened without an access token, so
      // every session is revoked; the member signs in again with the new
      // address. This is stronger than keeping a possibly stolen session alive.
      const revoked = await tx.session.updateMany({
        where: { userId: request.userId, revokedAt: null },
        data: revokedSessionData(),
      });
      return { outcome: 'changed', revoked: revoked.count };
    });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      await prisma.emailChangeRequest.deleteMany({ where: { id: request.id } });
      await recordSecurityEvent({
        userId: request.userId,
        event: 'EMAIL_CHANGE_CONFLICT',
        ip: input.ip,
        userAgent: input.userAgent,
        metadata: { reason: 'address_taken' },
      });
      return { outcome: 'conflict' };
    }
    throw err;
  }

  if (result.outcome !== 'changed') {
    await prisma.emailChangeRequest.deleteMany({ where: { id: request.id } });
    await recordSecurityEvent({
      userId: request.userId,
      event: 'EMAIL_CHANGE_CONFLICT',
      ip: input.ip,
      userAgent: input.userAgent,
      metadata: { reason: 'stale_request' },
    });
    return { outcome: 'conflict' };
  }

  const lang: Language = isLanguage(request.user.locale) ? request.user.locale : 'en';
  const notice = emailChangedEmail(lang, current.newEmail);
  try {
    await enqueueEmail({
      to: current.oldEmail,
      subject: notice.subject,
      text: notice.text,
      kind: 'security_email_changed',
      userId: request.userId,
      locale: lang,
      dedupeKey: `email-changed:${request.id}`,
    });
  } catch (err) {
    console.error('[security] email-change notice could not be queued:', (err as Error).message);
  }

  await recordSecurityEvent({
    userId: request.userId,
    event: 'EMAIL_CHANGED',
    ip: input.ip,
    userAgent: input.userAgent,
    metadata: { sessionsRevoked: result.revoked },
  });
  return { outcome: 'changed', revoked: result.revoked };
}

/** Expired requests are useless and only hold the unique newEmail slot. */
export async function pruneEmailChangeRequests(now = Date.now()): Promise<number> {
  const result = await prisma.emailChangeRequest.deleteMany({
    where: { expiresAt: { lt: new Date(now - EMAIL_CHANGE_GRACE_MS) } },
  });
  return result.count;
}
