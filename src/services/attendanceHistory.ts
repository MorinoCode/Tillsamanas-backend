import { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';
import { postEventSystemMessage } from './eventSystemMessages';

/** A cancellation inside this window is "late" and counts against the guest. */
export const LATE_CANCEL_MINUTES = 24 * 60;

export type AttendanceKind = 'JOINED' | 'CANCELLED';
export type AttendanceActor = 'MEMBER' | 'HOST' | 'SYSTEM';

export interface AttendanceSummary {
  /** Every approved join, including a re-join after a cancellation. */
  joined: number;
  cancelled: number;
  lateCancelled: number;
  /**
   * Newest first, capped at five. The event date, the recorded cancellation
   * time and the lead time only, never a title.
   */
  recent: Array<{ startsAt: string; createdAt: string; leadMinutes: number | null }>;
}

const RECENT_LIMIT = 5;

/**
 * Append one fact. Callers pass the transaction that changes the RSVP, so a
 * rollback cannot leave a record for a join or cancellation that did not
 * happen. The table's trigger rejects update and delete for every role.
 * Every approved join passes here, so the chat's join notice is written here too.
 */
export async function recordAttendance(
  tx: Prisma.TransactionClient,
  input: {
    eventId: string;
    userId: string;
    kind: AttendanceKind;
    actor: AttendanceActor;
    leadMinutes?: number | null;
  }
): Promise<void> {
  await tx.attendanceRecord.create({
    data: {
      eventId: input.eventId,
      userId: input.userId,
      kind: input.kind,
      actor: input.actor,
      leadMinutes: input.leadMinutes ?? null,
    },
  });
  if (input.kind === 'JOINED') {
    await postEventSystemMessage(tx, {
      eventId: input.eventId,
      senderId: input.userId,
      type: 'GUEST_JOINED',
    });
  }
}

/**
 * Summaries for the pending guests of one event. The query is bulk for the
 * counts and one small read per guest for the five newest cancellations:
 * pending lists are short and only the host of that event reaches this path.
 * Every requested id is present in the result, even with no history.
 */
export async function attendanceSummariesFor(
  userIds: string[]
): Promise<Map<string, AttendanceSummary>> {
  const unique = [...new Set(userIds)];
  const summaries = new Map<string, AttendanceSummary>();
  for (const userId of unique) {
    summaries.set(userId, { joined: 0, cancelled: 0, lateCancelled: 0, recent: [] });
  }
  if (unique.length === 0) return summaries;

  const [counts, lateCounts, recentRows] = await Promise.all([
    prisma.attendanceRecord.groupBy({
      by: ['userId', 'kind'],
      // A host removing a guest is not a cancellation by that guest.
      where: { userId: { in: unique }, NOT: { kind: 'CANCELLED', actor: 'HOST' } },
      _count: { _all: true },
    }),
    prisma.attendanceRecord.groupBy({
      by: ['userId'],
      where: {
        userId: { in: unique },
        kind: 'CANCELLED',
        actor: { not: 'HOST' },
        leadMinutes: { lt: LATE_CANCEL_MINUTES },
      },
      _count: { _all: true },
    }),
    Promise.all(
      unique.map((userId) =>
        prisma.attendanceRecord.findMany({
          where: { userId, kind: 'CANCELLED', actor: { not: 'HOST' } },
          orderBy: { createdAt: 'desc' },
          take: RECENT_LIMIT,
          select: {
            leadMinutes: true,
            createdAt: true,
            event: { select: { startsAt: true } },
          },
        })
      )
    ),
  ]);

  for (const row of counts) {
    const summary = summaries.get(row.userId)!;
    if (row.kind === 'JOINED') summary.joined = row._count._all;
    else summary.cancelled = row._count._all;
  }
  for (const row of lateCounts) {
    summaries.get(row.userId)!.lateCancelled = row._count._all;
  }
  unique.forEach((userId, index) => {
    summaries.get(userId)!.recent = recentRows[index].map((row) => ({
      startsAt: row.event.startsAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      leadMinutes: row.leadMinutes,
    }));
  });

  return summaries;
}
