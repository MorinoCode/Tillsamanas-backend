import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, ioMock } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { NOW, event } from '../controllers/support/fixtures';
import { authHeader, loginAs } from '../controllers/support/http';

describe('RSVP and attendee decision safeguards', () => {
  it('keeps a host decline that lands while the member withdraws', async () => {
    const token = loginAs('u1');
    prismaMock.event.findUnique.mockResolvedValue(
      event({ joinPolicy: 'APPROVAL', spotsLeft: 5 })
    );
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique
      .mockResolvedValueOnce({ status: 'PENDING' })
      .mockResolvedValueOnce({ status: 'REJECTED' });

    const res = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('RSVP_HOST_DECLINED');
    expect(prismaMock.eventAttendee.delete).not.toHaveBeenCalled();
    expect(prismaMock.attendanceRecord.create).not.toHaveBeenCalled();
  });

  it('collapses repeated RSVP request notices for the same event and requester within an hour', async () => {
    const token = loginAs('u1');
    prismaMock.event.findUnique.mockResolvedValue(
      event({ joinPolicy: 'APPROVAL', spotsLeft: 5 })
    );
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.eventAttendee.findFirst.mockResolvedValue(null);
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.user.findUnique.mockResolvedValue({ name: 'Requesting Guest' });
    prismaMock.notification.create.mockResolvedValue({
      id: 'n1',
      type: 'EVENT_RSVP_REQUESTED',
      data: '{}',
      createdAt: NOW,
    });

    // First request: no recent notice, so the host gets one notification.
    prismaMock.notification.findFirst.mockResolvedValueOnce(null);
    const first = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(first.status).toBe(200);
    expect(first.body.data.rsvpStatus).toBe('PENDING');
    expect(prismaMock.notification.create).toHaveBeenCalledTimes(1);
    const notice = prismaMock.notification.create.mock.calls[0][0].data;
    expect(JSON.parse(notice.data)).toMatchObject({
      eventId: 'e1',
      eventTitle: 'Fika',
      requesterId: 'u1',
      requesterName: 'Requesting Guest',
    });

    const noticeQuery = prismaMock.notification.findFirst.mock.calls.at(-1)![0].where;
    expect(noticeQuery).toMatchObject({
      userId: 'u2',
      type: 'EVENT_RSVP_REQUESTED',
      AND: [
        { data: { contains: '"eventId":"e1"' } },
        { data: { contains: '"requesterId":"u1"' } },
      ],
    });

    // Second request inside the window: success, but no new row and no frame.
    ioMock.emit.mockClear();
    prismaMock.notification.findFirst.mockResolvedValueOnce({ id: 'n1' });
    const second = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(second.status).toBe(200);
    expect(second.body.data.rsvpStatus).toBe('PENDING');
    expect(prismaMock.notification.create).toHaveBeenCalledTimes(1);
    expect(ioMock.emit).not.toHaveBeenCalledWith('event_notification', expect.anything());
  });

  it('rejects host approval when the event host blocked the guest', async () => {
    const token = loginAs('u1');
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce({
        title: 'Fika',
        hostId: 'u1',
        cancelledAt: null,
        hiddenAt: null,
        spotsLeft: 5,
      });
    prismaMock.eventAttendee.findUnique.mockResolvedValue({
      userId: 'u2',
      status: 'PENDING',
      user: { id: 'u2', name: 'Guest' },
    });
    prismaMock.block.findFirst.mockResolvedValueOnce({ id: 'host-block' });

    const res = await request(app)
      .post('/api/v1/events/e1/attendees/u2/approve')
      .set(authHeader(token));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EVENT_BLOCKED_ATTENDEE');
    expect(prismaMock.block.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { blockerId: 'u1', blockedId: 'u2' },
          { blockerId: 'u2', blockedId: 'u1' },
        ],
      },
      select: { id: true },
    });
    expect(prismaMock.eventAttendee.updateMany).not.toHaveBeenCalled();
  });

  it('rejects host approval when an approved attendee is blocked', async () => {
    const token = loginAs('u1');
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce({
        title: 'Fika',
        hostId: 'u1',
        cancelledAt: null,
        hiddenAt: null,
        spotsLeft: 5,
      });
    prismaMock.eventAttendee.findUnique.mockResolvedValue({
      userId: 'u2',
      status: 'PENDING',
      user: { id: 'u2', name: 'Guest' },
    });
    prismaMock.eventAttendee.findFirst.mockResolvedValueOnce({ id: 'blocked-row' });

    const res = await request(app)
      .post('/api/v1/events/e1/attendees/u2/approve')
      .set(authHeader(token));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EVENT_BLOCKED_ATTENDEE');
    expect(prismaMock.eventAttendee.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.attendanceRecord.create).not.toHaveBeenCalled();
    expect(prismaMock.eventAttendee.findFirst).toHaveBeenCalledWith({
      where: {
        eventId: 'e1',
        userId: { not: 'u2' },
        status: 'APPROVED',
        user: {
          OR: [
            { blocksMade: { some: { blockedId: 'u2' } } },
            { blocksReceived: { some: { blockerId: 'u2' } } },
          ],
        },
      },
      select: { id: true },
    });
  });
});
