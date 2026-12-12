import { Response } from 'express';
import { z } from 'zod';
import { ReportStatus } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { decryptTotpSecret, matchesRecoveryCode, verifyTotp } from '../../services/moderatorMfa';

export const loginSchema = z.object({
  email: z.string().trim().email().transform((value) => value.toLowerCase()),
  password: z.string().min(1).max(200),
});

export const mfaSchema = z.object({
  challengeToken: z.string().trim().min(20).max(2000),
  code: z.string().trim().min(6).max(32),
});

export const reauthSchema = z.object({
  password: z.string().min(1).max(200),
  code: z.string().trim().min(6).max(32),
});

export const reportQuerySchema = z.object({
  status: z.enum(['PENDING', 'REVIEWED', 'DISMISSED', 'ALL']).optional().default('PENDING'),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  // newest: newest first. overdue/urgent: oldest unread first, because those
  // are the rows that have already broken the first-response promise. unread:
  // newest first among reports nobody has opened yet. One keyset cursor.
  queue: z.enum(['newest', 'overdue', 'urgent', 'unread']).optional().default('newest'),
  cursor: z.string().max(600).optional(),
});

export const memberSearchQuerySchema = z.object({
  // Two characters keeps the read bounded and avoids dumping the directory for
  // a single-letter query. An exact member id also matches through `q`.
  q: z.string().trim().min(2).max(100),
  limit: z.coerce.number().int().min(1).max(25).optional().default(10),
  cursor: z.string().max(600).optional(),
});

export const appealQuerySchema = z.object({
  status: z.enum(['PENDING', 'ACCEPTED', 'REJECTED', 'ALL']).optional().default('PENDING'),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  cursor: z.string().max(600).optional(),
});

export const appealDecisionSchema = z.object({
  note: z.string().trim().max(2000).optional(),
});

export const resolutionSchema = z.object({
  note: z.string().trim().max(2000).optional(),
  hideTarget: z.boolean().optional(),
  suspendUserId: z.string().trim().min(1).optional(),
  suspensionDays: z.number().int().min(1).max(3650).optional(),
  suspensionReason: z.string().trim().max(500).optional(),
});

export const suspensionSchema = z.object({
  days: z.number().int().min(1).max(3650).default(7),
  reason: z.string().trim().min(3).max(500),
});

export const razonSchema = z.object({ reason: z.string().trim().max(500).optional() });

export function statusOf(value: string): ReportStatus | undefined {
  return value === 'ALL' ? undefined : (value as ReportStatus);
}

/**
 * Keyset cursors keep the queue stable while new reports arrive. An offset
 * would either repeat or skip rows when the newest-first page shifts, which is
 * exactly what happens at 200 pending reports.
 */
export function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`, 'utf8').toString('base64url');
}

export function decodeCursor(value: string | undefined): { createdAt: Date; id: string } | null {
  if (!value) return null;
  const [iso, id] = Buffer.from(value, 'base64url').toString('utf8').split('|');
  const createdAt = new Date(iso);
  if (!id || Number.isNaN(createdAt.getTime())) return null;
  return { createdAt, id };
}

export function hardenConsole(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  );
}

/**
 * Verify a TOTP or a one-time recovery code and consume the proof in the same
 * conditional write. The returned method is audited, never the code itself.
 */
export async function verifySecondFactor(
  moderator: {
    id: string;
    totpSecretEnc: string | null;
    recoveryCodeHashes: string[];
    lastTotpStep: number | null;
  },
  code: string,
  options: { allowCurrentStep?: boolean } = {}
): Promise<'totp' | 'recovery' | null> {
  if (moderator.totpSecretEnc) {
    try {
      const secret = decryptTotpSecret(moderator.totpSecretEnc);
      const result = verifyTotp(secret, code);
      const isCurrentStep =
        Boolean(options.allowCurrentStep) && moderator.lastTotpStep === result.step;
      if (
        result.valid &&
        result.step !== null &&
        (moderator.lastTotpStep === null ||
          result.step > moderator.lastTotpStep ||
          isCurrentStep)
      ) {
        // A login must always advance the TOTP step. Re-auth may reuse the
        // current step: otherwise the very code that just signed in is
        // rejected and the operator has to wait for the next 30-second window.
        if (isCurrentStep) return 'totp';
        const claimed = await prisma.moderator.updateMany({
          where: {
            id: moderator.id,
            OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: result.step } }],
          },
          data: { lastTotpStep: result.step },
        });
        if (claimed.count === 1) return 'totp';
      }
    } catch (error) {
      console.error('[moderation] TOTP verification failed:', (error as Error).message);
    }
  }

  const index = matchesRecoveryCode(code, moderator.recoveryCodeHashes);
  if (index < 0) return null;
  const nextHashes = [...moderator.recoveryCodeHashes];
  nextHashes.splice(index, 1);
  const claimed = await prisma.moderator.updateMany({
    where: {
      id: moderator.id,
      recoveryCodeHashes: { equals: moderator.recoveryCodeHashes },
    },
    data: { recoveryCodeHashes: nextHashes },
  });
  return claimed.count === 1 ? 'recovery' : null;
}
