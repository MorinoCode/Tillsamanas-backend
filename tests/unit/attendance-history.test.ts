import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, resetPrisma } from '../controllers/support/prisma';

vi.mock('../../src/db/prisma', async () => {
  const support = await import('../controllers/support/prisma');
  return { prisma: support.prismaMock };
});
import {
  attendanceSummariesFor,
  recordAttendance,
} from '../../src/services/attendanceHistory';

describe('attendance history', () => {
  beforeEach(() => {
    resetPrisma();
    vi.clearAllMocks();
  });

  it('appends a fact with and without a lead time', async () => {
    const create = vi.fn().mockResolvedValue({});
    const eventChatMessage = { deleteMany: vi.fn(), create: vi.fn() };
    const tx = { attendanceRecord: { create }, eventChatMessage } as any;

    await recordAttendance(tx, {
      eventId: 'e1',
      userId: 'u1',
      kind: 'CANCELLED',
      actor: 'MEMBER',
      leadMinutes: 30,
    });
    await recordAttendance(tx, {
      eventId: 'e1',
      userId: 'u2',
      kind: 'JOINED',
      actor: 'HOST',
    });

    expect(create).toHaveBeenNthCalledWith(1, {
      data: {
        eventId: 'e1',
        userId: 'u1',
        kind: 'CANCELLED',
        actor: 'MEMBER',
        leadMinutes: 30,
      },
    });
    expect(create).toHaveBeenNthCalledWith(2, {
      data: {
        eventId: 'e1',
        userId: 'u2',
        kind: 'JOINED',
        actor: 'HOST',
        leadMinutes: null,
      },
    });
    // Only the join is announced in the event chat, and only once per guest.
    expect(eventChatMessage.deleteMany).toHaveBeenCalledTimes(1);
    expect(eventChatMessage.create).toHaveBeenCalledTimes(1);
    expect(eventChatMessage.create.mock.calls[0][0].data).toMatchObject({
      senderId: 'u2',
      systemType: 'GUEST_JOINED',
    });
  });

  it('returns an empty map without querying for no guests', async () => {
    const result = await attendanceSummariesFor([]);
    expect(result.size).toBe(0);
    expect(prismaMock.attendanceRecord.groupBy).not.toHaveBeenCalled();
    expect(prismaMock.attendanceRecord.findMany).not.toHaveBeenCalled();
  });

  it('summarises counts, late cancellations and recent cancellations per guest', async () => {
    prismaMock.attendanceRecord.groupBy
      .mockResolvedValueOnce([
        { userId: 'u1', kind: 'JOINED', _count: { _all: 4 } },
        { userId: 'u1', kind: 'CANCELLED', _count: { _all: 2 } },
      ])
      .mockResolvedValueOnce([{ userId: 'u1', _count: { _all: 1 } }]);
    prismaMock.attendanceRecord.findMany
      .mockResolvedValueOnce([
        {
          leadMinutes: 120,
          createdAt: new Date('2026-11-03T09:30:00.000Z'),
          event: { startsAt: new Date('2026-11-02T12:00:00.000Z') },
        },
      ])
      .mockResolvedValueOnce([]);

    const result = await attendanceSummariesFor(['u1', 'u2', 'u1']);

    expect(result.get('u1')).toEqual({
      joined: 4,
      cancelled: 2,
      lateCancelled: 1,
      recent: [
        {
          startsAt: '2026-11-02T12:00:00.000Z',
          createdAt: '2026-11-03T09:30:00.000Z',
          leadMinutes: 120,
        },
      ],
    });
    expect(result.get('u2')).toEqual({
      joined: 0,
      cancelled: 0,
      lateCancelled: 0,
      recent: [],
    });
    expect(prismaMock.attendanceRecord.findMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.attendanceRecord.groupBy.mock.calls[1][0]).toMatchObject({
      where: { leadMinutes: { lt: 1440 } },
    });
  });
});
