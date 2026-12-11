import type { Prisma } from '@prisma/client';
import { config } from '../config';

/**
 * One definition of the first-response promise. Both the moderator stats
 * endpoint and the overdue queue use this cutoff, so the number shown to an
 * operator is the number that actually decides what is late. `REPORT_SLA_HOURS`
 * is only a legacy fallback for `SAFETY_FIRST_RESPONSE_HOURS`; it must never
 * become a second source of truth.
 */
const HOUR_MS = 60 * 60 * 1000;

/**
 * Reasons that promise the urgent window rather than the first-response one.
 * `SAFETY_RISK` is the report category for immediate danger, so it gets its own
 * queue and alert instead of quietly waiting for the 24h window.
 */
export const URGENT_REPORT_REASONS = ['SAFETY_RISK'] as const;

export function firstResponseCutoff(now = new Date()): Date {
  return new Date(now.getTime() - config.safetyFirstResponseHours * HOUR_MS);
}

export function urgentResponseCutoff(now = new Date()): Date {
  return new Date(now.getTime() - config.safetyUrgentResponseHours * HOUR_MS);
}

export function unreadPendingReportWhere(): Prisma.ReportWhereInput {
  return { status: 'PENDING', readAt: null };
}

export function overduePendingReportWhere(now = new Date()): Prisma.ReportWhereInput {
  return {
    ...unreadPendingReportWhere(),
    createdAt: { lt: firstResponseCutoff(now) },
  };
}

export function urgentPendingReportWhere(now = new Date()): Prisma.ReportWhereInput {
  return {
    ...unreadPendingReportWhere(),
    reason: { in: [...URGENT_REPORT_REASONS] },
    createdAt: { lt: urgentResponseCutoff(now) },
  };
}
