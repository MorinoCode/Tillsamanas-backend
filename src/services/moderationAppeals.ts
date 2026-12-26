import { prisma } from '../db/prisma';
import { config } from '../config';
import { verifyAppealToken } from './appealTokens';
import { emailTokenHash } from './emailTokens';
import { appealAlertEmail, appealOutcomeEmail } from './emailTemplates';
import { enqueueEmail } from './emailOutbox';
import { recordModerationAction } from './moderation';
import { isLanguage } from './lang';

/**
 * Suspension appeals. Filing one does not require a session (suspension revokes
 * every session); the signed link from the suspension email is the capability.
 *
 * The database limit is the real one. A plain count-then-create is a bypass
 * under concurrency, so filing takes a per-member transaction advisory lock and
 * re-reads the suspension inside it. Decisions are a conditional update from
 * PENDING, so two moderators cannot accept and reject the same appeal.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

export type PendingAppealView = {
  id: string;
  message: string;
  createdAt: Date;
};

export type SubmitAppealResult =
  | {
      ok: true;
      id: string;
      createdAt: Date;
      reason: string;
      until: Date | null;
    }
  | { ok: false; code: 'invalid' | 'not_suspended' }
  | {
      ok: false;
      code: 'rate_limited';
      pending: PendingAppealView | null;
      reason: string;
      until: Date | null;
    };

/** The pending request for the current suspension episode, if one exists. */
export async function findPendingAppeal(
  userId: string,
  suspendedAt: Date
): Promise<PendingAppealView | null> {
  return (
    (await prisma.moderationAppeal.findFirst({
      where: {
        userId,
        status: 'PENDING',
        createdAt: { gte: suspendedAt },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, message: true, createdAt: true },
    })) ?? null
  );
}

function activeSuspension(user: {
  suspendedAt: Date | null;
  suspendedUntil: Date | null;
}): boolean {
  if (!user.suspendedAt) return false;
  return !user.suspendedUntil || user.suspendedUntil.getTime() > Date.now();
}

type RateLimitedOutcome = {
  code: 'rate_limited';
  pending: PendingAppealView | null;
  reason: string;
  until: Date | null;
};

type SubmitOutcome =
  | { code: 'invalid' | 'not_suspended' }
  | RateLimitedOutcome
  | {
      appeal: { id: string; createdAt: Date };
      user: {
        id: string;
        name: string;
        email: string | null;
        suspendedUntil: Date | null;
        suspensionReason: string | null;
      };
    };

export async function submitAppeal(input: {
  token: string;
  message: string;
}): Promise<SubmitAppealResult> {
  const claim = verifyAppealToken(input.token);
  if (!claim) return { ok: false, code: 'invalid' };

  const outcome = await prisma.$transaction<SubmitOutcome>(async (tx) => {
    // One lock per member: concurrent submissions for the same account are
    // serialized, so the counts below cannot both observe "no appeal today".
    // The lock function returns void, which Prisma cannot deserialize; select
    // a constant from a subquery instead of returning the lock column.
    await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${`appeal:${claim.userId}`})::bigint)) AS appeal_lock`;

    const user = await tx.user.findUnique({
      where: { id: claim.userId },
      select: {
        id: true,
        name: true,
        email: true,
        deletedAt: true,
        suspendedAt: true,
        suspendedUntil: true,
        suspensionReason: true,
      },
    });
    if (!user || user.deletedAt) return { code: 'invalid' as const };
    if (!activeSuspension(user)) return { code: 'not_suspended' as const };
    if (
      !user.email ||
      claim.emailHash !== emailTokenHash(user.email) ||
      claim.suspendedAt !== user.suspendedAt!.getTime()
    ) {
      return { code: 'invalid' as const };
    }

    const now = Date.now();
    const [lastDay, lastWeek] = await Promise.all([
      tx.moderationAppeal.count({
        where: { userId: user.id, createdAt: { gte: new Date(now - DAY_MS) } },
      }),
      tx.moderationAppeal.count({
        where: { userId: user.id, createdAt: { gte: new Date(now - WEEK_MS) } },
      }),
    ]);
    if (lastDay >= 1 || lastWeek >= 3) {
      // A second tab can still hold the form after the first request committed.
      // Return the pending episode so the HTML branch can show it instead of a
      // generic refusal that makes the member think the first request vanished.
      const pending = await tx.moderationAppeal.findFirst({
        where: {
          userId: user.id,
          status: 'PENDING',
          createdAt: { gte: user.suspendedAt! },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, message: true, createdAt: true },
      });
      return {
        code: 'rate_limited',
        pending: pending ?? null,
        reason: user.suspensionReason || 'Safety review',
        until: user.suspendedUntil,
      };
    }

    const appeal = await tx.moderationAppeal.create({
      data: {
        userId: user.id,
        suspensionReason: user.suspensionReason || 'Safety review',
        suspendedUntil: user.suspendedUntil,
        message: input.message,
      },
      select: { id: true, createdAt: true },
    });
    return { appeal, user } as const;
  });

  if ('code' in outcome) {
    if (outcome.code === 'rate_limited') {
      return {
        ok: false,
        code: 'rate_limited',
        pending: outcome.pending,
        reason: outcome.reason,
        until: outcome.until,
      };
    }
    return { ok: false, code: outcome.code };
  }
  const { appeal, user } = outcome;

  if (config.reportEmail) {
    const mail = appealAlertEmail({
      appealId: appeal.id,
      userId: user.id,
      userName: user.name,
      userEmail: user.email,
      reason: user.suspensionReason || 'Safety review',
      until: user.suspendedUntil,
      message: input.message,
      consoleUrl: config.moderationConsoleUrl,
    });
    try {
      await enqueueEmail({
        to: config.reportEmail,
        subject: mail.subject,
        text: mail.text,
        kind: 'safety_appeal',
        dedupeKey: `appeal:${appeal.id}`,
      });
    } catch (err) {
      // The appeal is durable; a mail outage must not make the member retry
      // and create a second appeal row.
      console.error('[safety] appeal stored but its alert could not be queued:', err);
    }
  }

  return {
    ok: true,
    id: appeal.id,
    createdAt: appeal.createdAt,
    reason: user.suspensionReason || 'Safety review',
    until: user.suspendedUntil,
  };
}

class StaleAppealSuspensionError extends Error {}

export async function decideAppeal(input: {
  moderatorId: string;
  appealId: string;
  accept: boolean;
  note?: string | null;
}): Promise<{ id: string; accepted: boolean } | 'not_found' | 'conflict' | 'stale'> {
  const appeal = await prisma.moderationAppeal.findUnique({
    where: { id: input.appealId },
    include: {
      user: { select: { id: true, email: true, locale: true, deletedAt: true } },
    },
  });
  if (!appeal) return 'not_found';
  if (appeal.status !== 'PENDING') return 'conflict';

  // An appeal belongs to the suspension episode it was filed against. Check
  // before changing the decision, so a missing/deleted member or a newer
  // suspension cannot leave an ACCEPTED appeal without an unsuspension.
  let currentSuspension: Date | null = null;
  if (input.accept) {
    const current = await prisma.user.findUnique({
      where: { id: appeal.userId },
      select: { suspendedAt: true, deletedAt: true },
    });
    if (!current || current.deletedAt || !current.suspendedAt) return 'stale';
    if (current.suspendedAt > appeal.createdAt) return 'stale';
    currentSuspension = current.suspendedAt;
  }

  // The conditional update is the decision. Only one concurrent request can
  // move the row out of PENDING; the loser returns 409 without unsuspending,
  // auditing, or sending a contradictory outcome email.
  let transitioned: boolean;
  try {
    transitioned = await prisma.$transaction(async (tx) => {
      const changed = await tx.moderationAppeal.updateMany({
        where: { id: appeal.id, status: 'PENDING' },
        data: {
          status: input.accept ? 'ACCEPTED' : 'REJECTED',
          decidedAt: new Date(),
          decidedBy: input.moderatorId,
          decisionNote: input.note?.trim() || null,
        },
      });
      if (changed.count === 0) return false;

      if (input.accept) {
        // The conditional user update closes the read/write race: if another
        // suspension or unsuspension committed after the check above, this
        // matches no row and the whole decision rolls back.
        const lifted = await tx.user.updateMany({
          where: {
            id: appeal.userId,
            deletedAt: null,
            suspendedAt: currentSuspension,
          },
          data: {
            suspendedAt: null,
            suspendedUntil: null,
            suspensionReason: null,
            suspendedBy: null,
          },
        });
        if (lifted.count !== 1) throw new StaleAppealSuspensionError();
        await recordModerationAction(
          {
            moderatorId: input.moderatorId,
            action: 'USER_UNSUSPENDED',
            targetType: 'USER',
            targetId: appeal.userId,
            reason: input.note,
            metadata: { appealId: appeal.id },
          },
          tx
        );
      }
      await recordModerationAction(
        {
          moderatorId: input.moderatorId,
          action: input.accept ? 'APPEAL_ACCEPTED' : 'APPEAL_REJECTED',
          targetType: 'APPEAL',
          targetId: appeal.id,
          reason: input.note,
          metadata: { userId: appeal.userId },
        },
        tx
      );
      return true;
    });
  } catch (error) {
    if (error instanceof StaleAppealSuspensionError) return 'stale';
    throw error;
  }
  if (!transitioned) return 'conflict';

  if (appeal.user.email && !appeal.user.deletedAt) {
    const lang = isLanguage(appeal.user.locale) ? appeal.user.locale : 'fa';
    const mail = appealOutcomeEmail(lang, input.accept);
    try {
      await enqueueEmail({
        to: appeal.user.email,
        subject: mail.subject,
        text: mail.text,
        kind: 'appeal_outcome',
        userId: appeal.user.id,
        locale: lang,
        dedupeKey: `appeal-outcome:${appeal.id}`,
      });
    } catch (err) {
      console.error('[safety] appeal decision stored but its notice could not be queued:', err);
    }
  }

  return { id: appeal.id, accepted: input.accept };
}
