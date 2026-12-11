import type { NotificationType } from '@prisma/client';
import { prisma } from '../db/prisma';
import { enqueueEmail } from './emailOutbox';
import { emitNotificationFrame } from './notificationFrames';
import { getSocketIO } from '../modules/chat/chat.gateway';
import { hostReviewOutcomeEmail, reportOutcomeEmail } from './emailTemplates';
import { isLanguage, type Language } from './lang';

/**
 * Outcome notices to the member who filed a report, or who asked for hosting
 * review. The in-app payload carries ids only: the moderator's note and any
 * action taken against another member stay internal. The email repeats the
 * same generic wording and is transactional, so it is sent even when the
 * member opted out of lifecycle mail.
 */
async function deliverOutcome(input: {
  userId: string;
  type: NotificationType;
  data: Record<string, string | boolean>;
  email: (lang: Language) => { subject: string; text: string };
  kind: string;
  dedupeKey: string;
}): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { id: true, email: true, locale: true, deletedAt: true },
  });
  if (!user || user.deletedAt) return;

  const notice = await prisma.notification.create({
    data: {
      userId: user.id,
      type: input.type,
      data: JSON.stringify(input.data),
    },
    select: { id: true, type: true, createdAt: true },
  });
  emitNotificationFrame(getSocketIO(), user.id, 'notification', notice);

  if (!user.email) return;
  const lang = isLanguage(user.locale) ? user.locale : 'fa';
  const message = input.email(lang);
  await enqueueEmail({
    to: user.email,
    subject: message.subject,
    text: message.text,
    kind: input.kind,
    userId: user.id,
    locale: lang,
    dedupeKey: input.dedupeKey,
  });
}

export async function notifyReportOutcome(input: {
  reportId: string;
  reporterId: string;
  outcome: 'RESOLVED' | 'DISMISSED';
}): Promise<void> {
  await deliverOutcome({
    userId: input.reporterId,
    type: input.outcome === 'RESOLVED' ? 'REPORT_RESOLVED' : 'REPORT_DISMISSED',
    data: { reportId: input.reportId },
    email: (lang) => reportOutcomeEmail(lang, input.outcome),
    kind: 'report_outcome',
    dedupeKey: `report-outcome:${input.reportId}`,
  });
}

export async function notifyHostReviewOutcome(input: {
  requestId: string;
  userId: string;
  approved: boolean;
}): Promise<void> {
  await deliverOutcome({
    userId: input.userId,
    type: input.approved ? 'HOST_REVIEW_APPROVED' : 'HOST_REVIEW_REJECTED',
    data: { requestId: input.requestId, approved: input.approved },
    email: (lang) => hostReviewOutcomeEmail(lang, input.approved),
    kind: 'host_review_outcome',
    dedupeKey: `host-review-outcome:${input.requestId}`,
  });
}
