import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app, ioMock } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, user, event, future, eventBody } from './support/fixtures';
import { authHeader, loginAs } from './support/http';
import { EventsController } from '../../src/modules/events/events.controller';
import { invokeController } from './support/invoke';
import { authCounters } from '../../src/services/authMetrics';

describe('events', () => {
  it('rejects an invalid cursor and lists public events with a cursor page', async () => {
    const bad = await request(app).get('/api/v1/events?cursor=nope');
    expect(bad.status).toBe(400);

    const cursor = encodeURIComponent(`${new Date(Date.now() + 86_400_000).toISOString()}|e1`);
    prismaMock.event.findMany.mockResolvedValueOnce([event({ _count: { attendees: 1 } })]);
    const cursorPage = await request(app).get(`/api/v1/events?limit=1&cursor=${cursor}`);
    expect(cursorPage.status).toBe(200);
    expect(prismaMock.event.findMany.mock.calls.at(-1)![0].where.AND).toBeTruthy();

    prismaMock.event.findMany.mockResolvedValue([
      event({ _count: { attendees: 2 } }),
      event({ id: 'e2', startsAt: future(), _count: { attendees: 0 } }),
    ]);
    const res = await request(app).get('/api/v1/events?limit=1&q=fika&city=Stockholm&category=CULTURE&scope=past');
    expect(res.status).toBe(200);
    expect(res.body.pagination.hasMore).toBe(true);
    expect(res.body.data[0].attendeeCount).toBe(2);
  });

  it('adds member RSVP status and my-events filtering', async () => {
    const token = loginAs();
    prismaMock.event.findMany.mockResolvedValue([
      event({ hostId: 'u1', _count: { attendees: 1 } }),
      event({ id: 'e2', _count: { attendees: 0 } }),
    ]);
    prismaMock.eventAttendee.findMany.mockResolvedValue([
      { eventId: 'e1', status: 'APPROVED' },
    ]);
    const res = await request(app)
      .get('/api/v1/events?tab=my_events&case=member')
      .set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ hostId: 'u1', isGoing: true, rsvpStatus: 'APPROVED' });
    expect(res.body.data[1].rsvpStatus).toBeNull();
    const where = prismaMock.event.findMany.mock.calls.at(-1)![0].where;
    expect(where.attendees).toBeTruthy();
  });

  it('hides missing, hidden and blocked events from detail', async () => {
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).get('/api/v1/events/e1')).status).toBe(404);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hiddenAt: NOW, _count: { attendees: 0 }, attendees: [] }));
    expect((await request(app).get('/api/v1/events/e1')).status).toBe(404);

    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ _count: { attendees: 0 }, attendees: [] }));
    prismaMock.block.count.mockResolvedValueOnce(1);
    expect((await request(app).get('/api/v1/events/e1').set(authHeader(token))).status).toBe(404);
  });

  it('returns host-only attendee context for pending guests', async () => {
    const token = loginAs();
    const pendingUser = user({
      id: 'u2',
      name: 'Pending Guest',
      bio: 'Bio',
      interests: 'music,art',
      languages: 'FA,SV',
      city: 'Malmö',
      createdAt: NOW,
    });
    prismaMock.event.findUnique.mockResolvedValue(
      event({
        hostId: 'u1',
        _count: { attendees: 1 },
        attendees: [
          { userId: 'u1', status: 'APPROVED', decidedAt: null, decisionReason: null, user: pendingUser },
          { userId: 'u2', status: 'PENDING', decidedAt: null, decisionReason: null, user: pendingUser },
        ],
      })
    );
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.event.groupBy.mockResolvedValue([{ hostId: 'u2', _count: { _all: 2 } }]);
    prismaMock.eventAttendee.findMany.mockResolvedValue([
      { userId: 'u2', event: { id: 'e2', title: 'Later', startsAt: future(48 * 60), hostId: 'u1', attendees: [{ id: 'a' }] } },
      { userId: 'u2', event: { id: 'e3', title: 'Earlier', startsAt: future(24 * 60), hostId: 'u1', attendees: [{ id: 'b' }] } },
    ]);
    prismaMock.attendanceRecord.groupBy
      .mockResolvedValueOnce([
        { userId: 'u2', kind: 'JOINED', _count: { _all: 3 } },
        { userId: 'u2', kind: 'CANCELLED', _count: { _all: 2 } },
      ])
      .mockResolvedValueOnce([{ userId: 'u2', _count: { _all: 1 } }]);
    prismaMock.attendanceRecord.findMany.mockResolvedValue([
      {
        leadMinutes: 60,
        createdAt: new Date('2026-11-03T09:30:00.000Z'),
        event: { startsAt: new Date('2026-11-02T12:00:00.000Z') },
      },
    ]);

    const res = await request(app).get('/api/v1/events/e1').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.isHost).toBe(true);
    expect(res.body.data.attendees).toHaveLength(1);
    expect(res.body.data.attendees[0].context).toMatchObject({
      hostedEventCount: 2,
      approvedRsvpCount: 2,
      sharedEventCount: 2,
      attendance: {
        joined: 3,
        cancelled: 2,
        lateCancelled: 1,
        recent: [
          {
            startsAt: '2026-11-02T12:00:00.000Z',
            createdAt: '2026-11-03T09:30:00.000Z',
            leadMinutes: 60,
          },
        ],
      },
    });
    expect(res.body.data.attendees[0].context.sharedEvents.map((row: any) => row.id)).toEqual([
      'e3',
      'e2',
    ]);
  });

  it('creates events only for eligible hosts, rejecting leaks and invalid bodies', async () => {
    const token = loginAs();
    const before = authCounters().unauthorized;
    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).post('/api/v1/events').set(authHeader(token)).send(eventBody())).status).toBe(401);
    expect(authCounters().unauthorized).toBe(before + 1);

    prismaMock.user.findUnique.mockResolvedValueOnce(user({ isVerified: false, canHostOverride: false }));
    const ineligible = await request(app).post('/api/v1/events').set(authHeader(token)).send(eventBody());
    expect(ineligible.status).toBe(403);

    prismaMock.user.findUnique.mockResolvedValue(user({ isVerified: true }));
    const invalid = await request(app).post('/api/v1/events').set(authHeader(token)).send(eventBody({ city: 'Atlantis', title: 'x' }));
    expect(invalid.status).toBe(400);

    const leak = await request(app)
      .post('/api/v1/events')
      .set(authHeader(token))
      .send(eventBody({ venue: 'Secret Street 1', privateVenue: 'Secret Street 1' }));
    expect(leak.status).toBe(400);
  });

  it('creates a free event and invalidates the feed', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user({ isVerified: true }));
    prismaMock.event.create.mockResolvedValue(event({ id: 'e9', hostId: 'u1', isFree: true }));
    const res = await request(app).post('/api/v1/events').set(authHeader(token)).send(eventBody());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ id: 'e9', formattedPrice: 'Free' });
    expect(prismaMock.event.create.mock.calls[0][0].data.attendees.create.userId).toBe('u1');
  });

  it('guards event edits by ownership and lifecycle state', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).patch('/api/v1/events/e1').set(authHeader(token)).send({ title: 'New' })).status).toBe(404);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u2' }));
    expect((await request(app).patch('/api/v1/events/e1').set(authHeader(token)).send({ title: 'New' })).status).toBe(403);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', cancelledAt: NOW }));
    expect((await request(app).patch('/api/v1/events/e1').set(authHeader(token)).send({ title: 'New' })).status).toBe(409);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', hiddenAt: NOW }));
    expect((await request(app).patch('/api/v1/events/e1').set(authHeader(token)).send({ title: 'New' })).status).toBe(409);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', startsAt: new Date(Date.now() - 60_000), endsAt: null }));
    expect((await request(app).patch('/api/v1/events/e1').set(authHeader(token)).send({ title: 'New' })).status).toBe(409);
  });

  it('rejects private leaks and invalid move times on update', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ hostId: 'u1', privateVenue: 'Secret Street 1' }));
    const leak = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ venue: 'Secret Street 1' });
    expect(leak.status).toBe(400);

    const negativePrice = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ priceSEK: -1 });
    expect(negativePrice.status).toBe(400);

    const soon = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ startsAt: new Date(Date.now() + 30_000).toISOString() });
    expect(soon.status).toBe(400);

    const badEnd = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ endsAt: new Date(Date.now() + 1000).toISOString() });
    expect(badEnd.status).toBe(400);
  });

  it('updates an event, clears reminders and notifies once for material changes', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ hostId: 'u1' }));
    prismaMock.event.update.mockResolvedValue(event({ hostId: 'u1', title: 'Updated title' }));
    prismaMock.eventAttendee.count.mockResolvedValue(2);
    prismaMock.eventAttendee.findMany.mockResolvedValue([
      { user: { id: 'u2', email: 'u2@example.test', locale: 'en', emailNotifications: true, deletedAt: null } },
    ]);
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'EVENT_UPDATED', data: '{}', createdAt: NOW });
    prismaMock.event.count.mockResolvedValue(0);
    const res = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ title: 'Updated title', venue: 'New venue', spotsLeft: 5 });
    expect(res.status).toBe(200);
    expect(res.body.data.isHost).toBe(true);
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalled();
    expect(prismaMock.notification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: 'EVENT_UPDATED', userId: 'u2' }),
    }));
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalled();
  });

  it('tracks every material change field and rejects a bad decision reason', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({
      hostId: 'u1', priceSEK: 0, persianTitle: 'فیکا', publicArea: null, privateDetails: null,
    }));
    prismaMock.event.update.mockResolvedValue(event({
      hostId: 'u1', title: 'Changed title', venue: 'New venue', city: 'Malmö', spotsLeft: 7, priceSEK: 50,
    }));
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findMany.mockResolvedValue([
      { user: { id: 'u2', email: 'u2@example.test', locale: 'en', emailNotifications: true, deletedAt: null } },
    ]);
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'EVENT_UPDATED', data: '{}', createdAt: NOW });
    prismaMock.event.count.mockResolvedValue(0);
    const res = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({
        startsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
        endsAt: new Date(Date.now() + 4 * 86_400_000).toISOString(),
        venue: 'New venue', privateVenue: 'New secret', privateDetails: 'Door code',
        city: 'Malmö', spotsLeft: 7, title: 'Changed title', persianTitle: 'تغییر',
        publicArea: 'Square', priceSEK: 50,
      });
    expect(res.status).toBe(200);
    const noticeData = JSON.parse(prismaMock.notification.create.mock.calls[0][0].data.data);
    expect(new Set(noticeData.changes)).toEqual(
      new Set(['time', 'venue', 'city', 'capacity', 'title', 'price'])
    );

    const tooLong = await request(app)
      .post('/api/v1/events/e1/attendees/u2/approve')
      .set(authHeader(token))
      .send({ reason: 'x'.repeat(2001) });
    expect(tooLong.status).toBe(400);
  });

  it('keeps an edit successful when attendee notices fail', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ hostId: 'u1' }));
    prismaMock.event.update.mockResolvedValue(event({ hostId: 'u1' }));
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findMany.mockResolvedValue([
      { user: { id: 'u2', email: 'u2@example.test', locale: 'en', emailNotifications: true, deletedAt: null } },
    ]);
    prismaMock.notification.create.mockRejectedValueOnce(new Error('socket down'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ venue: 'Changed' });
    expect(res.status).toBe(200);
    expect(res.body.notificationWarning).toBe(true);
    consoleError.mockRestore();
  });

  it('maps capacity and raced edit failures', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ hostId: 'u1' }));
    prismaMock.eventAttendee.count.mockResolvedValue(2);
    const capacity = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ spotsLeft: 1 });
    expect(capacity.status).toBe(400);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1' }));
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    const missing = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ title: 'Moved' });
    expect(missing.status).toBe(404);
  });

  it('cancels idempotently and handles ownership, ended and hidden guards', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).delete('/api/v1/events/e1').set(authHeader(token))).status).toBe(404);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u2' }));
    expect((await request(app).delete('/api/v1/events/e1').set(authHeader(token))).status).toBe(403);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', startsAt: new Date(Date.now() - 1000), endsAt: null }));
    expect((await request(app).delete('/api/v1/events/e1').set(authHeader(token))).status).toBe(409);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', cancelledAt: NOW }));
    const already = await request(app).delete('/api/v1/events/e1').set(authHeader(token));
    expect(already.body.alreadyCancelled).toBe(true);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', hiddenAt: NOW }));
    expect((await request(app).delete('/api/v1/events/e1').set(authHeader(token))).status).toBe(409);
  });

  it('maps cancellation leak, missing, hidden, raced and success results', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', privateVenue: 'Secret Street 1' }));
    const leak = await request(app)
      .delete('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ reason: 'Secret Street 1 is closed' });
    expect(leak.status).toBe(400);

    prismaMock.event.findUnique.mockReset();
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce(null);
    expect((await request(app).delete('/api/v1/events/e1').set(authHeader(token))).status).toBe(404);

    prismaMock.event.findUnique.mockReset();
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce(event({ hostId: 'u1', hiddenAt: NOW }));
    expect((await request(app).delete('/api/v1/events/e1').set(authHeader(token))).status).toBe(409);

    prismaMock.event.findUnique.mockReset();
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce(event({ hostId: 'u1', cancelledAt: NOW }));
    const raced = await request(app).delete('/api/v1/events/e1').set(authHeader(token));
    expect(raced.body.alreadyCancelled).toBe(true);

    prismaMock.event.findUnique.mockReset();
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValue(event({ hostId: 'u1', hiddenAt: null }));
    prismaMock.event.update.mockResolvedValue(event({ hostId: 'u1', cancelledAt: NOW, cancelledReason: 'weather' }));
    prismaMock.eventAttendee.findMany.mockResolvedValue([
      { user: { id: 'u2', email: 'u2@example.test', locale: 'en', emailNotifications: true, deletedAt: null } },
    ]);
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'EVENT_CANCELLED', data: '{}', createdAt: NOW });
    prismaMock.event.count.mockResolvedValue(0);
    prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 1 });
    const ok = await request(app).delete('/api/v1/events/e1').set(authHeader(token)).send({ reason: 'weather' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.cancelledReason).toBe('weather');
    expect(prismaMock.event.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ cancelledReason: 'weather' }),
    }));
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalled();
    expect(prismaMock.notification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: 'EVENT_CANCELLED', userId: 'u2' }),
    }));
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalled();
    expect(ok.body.notificationWarning).toBe(false);
  });

  it('rejects RSVP for missing, cancelled, hidden, blocked, ended and declined states', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    const missing = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('EVENT_NOT_FOUND');

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ cancelledAt: NOW }));
    const cancelled = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.code).toBe('EVENT_CANCELLED');

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hiddenAt: NOW }));
    const hidden = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(hidden.status).toBe(404);
    expect(hidden.body.code).toBe('EVENT_NOT_FOUND');

    prismaMock.event.findUnique.mockResolvedValue(event());
    prismaMock.block.count.mockResolvedValueOnce(1);
    const blocked = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('EVENT_UNAVAILABLE');

    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ startsAt: new Date(Date.now() - 1000), endsAt: null }));
    const ended = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(ended.status).toBe(409);
    expect(ended.body.code).toBe('EVENT_ENDED');

    prismaMock.event.findUnique.mockResolvedValueOnce(event());
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ status: 'REJECTED' });
    const declined = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(declined.status).toBe(409);
    expect(declined.body.code).toBe('RSVP_HOST_DECLINED');
  });

  it('blocks a join when another attendee is blocked', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event());
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.eventAttendee.findFirst.mockResolvedValue({ id: 'a1' });
    const res = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EVENT_BLOCKED_ATTENDEE');
  });

  it('joins an open event and leaves an existing RSVP', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ spotsLeft: 10 }));
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
    prismaMock.eventAttendee.findFirst.mockResolvedValue(null);
    prismaMock.eventAttendee.count.mockResolvedValue(1);
    const joined = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(joined.status).toBe(200);
    expect(joined.body.data.isGoing).toBe(true);
    expect(prismaMock.attendanceRecord.create).toHaveBeenCalledWith({
      data: { eventId: 'e1', userId: 'u1', kind: 'JOINED', actor: 'MEMBER', leadMinutes: null },
    });

    prismaMock.attendanceRecord.create.mockClear();
    prismaMock.event.findUnique.mockResolvedValueOnce(event());
    prismaMock.eventAttendee.findUnique.mockResolvedValue({ status: 'APPROVED' });
    prismaMock.eventAttendee.delete.mockResolvedValue({});
    const left = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(left.body.data.isGoing).toBe(false);
    expect(left.body.message).toMatch(/Left/);
    expect(prismaMock.attendanceRecord.create).toHaveBeenCalledWith({
      data: {
        eventId: 'e1',
        userId: 'u1',
        kind: 'CANCELLED',
        actor: 'MEMBER',
        leadMinutes: expect.any(Number),
      },
    });
  });

  it('writes no attendance fact for a pending request or a duplicate join', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ joinPolicy: 'APPROVAL' }));
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ status: 'PENDING' });
    prismaMock.eventAttendee.delete.mockResolvedValueOnce({});
    const leftPending = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(leftPending.status).toBe(200);
    expect(leftPending.body.data.rsvpStatus).toBeNull();
    expect(prismaMock.attendanceRecord.create).not.toHaveBeenCalled();

    prismaMock.event.findUnique.mockResolvedValue(event({ spotsLeft: 5 }));
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
    prismaMock.eventAttendee.findFirst.mockResolvedValue(null);
    prismaMock.eventAttendee.count.mockResolvedValue(1);
    prismaMock.eventAttendee.create.mockRejectedValueOnce({ code: 'P2002' });
    const duplicate = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(duplicate.status).toBe(200);
    expect(prismaMock.attendanceRecord.create).not.toHaveBeenCalled();

    // A host's own auto-approved row is not guest attendance history.
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1' }));
    prismaMock.eventAttendee.findUnique.mockResolvedValue({ status: 'APPROVED' });
    prismaMock.eventAttendee.delete.mockResolvedValue({});
    const hostLeave = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(hostLeave.status).toBe(200);
    expect(prismaMock.attendanceRecord.create).not.toHaveBeenCalled();
  });

  it('requests approval and notifies the host', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ joinPolicy: 'APPROVAL', spotsLeft: 5 }));
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.eventAttendee.findFirst.mockResolvedValue(null);
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.user.findUnique.mockResolvedValueOnce({ name: 'Requesting Guest' });
    prismaMock.notification.create.mockResolvedValue({
      id: 'n1', type: 'EVENT_RSVP_REQUESTED', data: '{}', createdAt: NOW,
    });
    const res = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.rsvpStatus).toBe('PENDING');
    expect(ioMock.emit).toHaveBeenCalledWith('event_notification', expect.any(Object));
    const notice = prismaMock.notification.create.mock.calls.at(-1)![0].data;
    expect(JSON.parse(notice.data)).toMatchObject({
      eventId: 'e1',
      eventTitle: 'Fika',
      requesterName: 'Requesting Guest',
    });
  });

  it.each([
    ['full', { spotsLeft: 0 }, { count: 0 }, 409, 'EVENT_FULL'],
    ['unavailable', { spotsLeft: 5 }, null, 409, undefined],
    ['invite only', { joinPolicy: 'INVITE_ONLY', spotsLeft: 5 }, null, 403, undefined],
    ['blocked', { spotsLeft: 5 }, { id: 'a' }, 403, undefined],
  ])('maps a %s join race', async (_name, fresh, countOrAttendee, status, code) => {
    const token = loginAs();
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event())
      .mockResolvedValueOnce('unavailable' === _name ? null : fresh);
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.eventAttendee.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(_name === 'blocked' ? countOrAttendee : null);
    if (countOrAttendee && typeof countOrAttendee === 'object' && 'count' in countOrAttendee) {
      prismaMock.eventAttendee.count.mockResolvedValue(countOrAttendee.count);
    }
    const res = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(res.status).toBe(status);
    if (code) expect(res.body.code).toBe(code);
  });

  it('approves an attendee, writes a notice and emits frames', async () => {
    const token = loginAs();
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce({ title: 'Fika', hostId: 'u1', cancelledAt: null, hiddenAt: null, spotsLeft: 2 });
    prismaMock.eventAttendee.findUnique.mockResolvedValue({
      userId: 'u2', status: 'PENDING', user: { id: 'u2', name: 'Guest' },
    });
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'EVENT_RSVP_APPROVED', data: '{}', createdAt: NOW });
    const res = await request(app)
      .post('/api/v1/events/e1/attendees/u2/approve')
      .set(authHeader(token))
      .send({ reason: 'welcome' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ userId: 'u2', status: 'APPROVED', reason: 'welcome' });
    expect(prismaMock.notification.create).toHaveBeenCalled();
    expect(prismaMock.attendanceRecord.create).toHaveBeenCalledWith({
      data: { eventId: 'e1', userId: 'u2', kind: 'JOINED', actor: 'HOST', leadMinutes: null },
    });
  });

  it('guards attendee decisions and maps transaction outcomes', async () => {
    const token = loginAs();
    const initial = event({ hostId: 'u1' });
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).post('/api/v1/events/e1/attendees/u2/decline').set(authHeader(token))).status).toBe(404);

    prismaMock.event.findUnique.mockResolvedValueOnce(initial);
    expect((await request(app).post('/api/v1/events/e1/attendees/u2/decline').set(authHeader(loginAs('u9')))).status).toBe(403);

    loginAs();
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', cancelledAt: NOW }));
    expect((await request(app).post('/api/v1/events/e1/attendees/u2/decline').set(authHeader(token))).status).toBe(409);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', startsAt: new Date(Date.now() - 1000), endsAt: null }));
    expect((await request(app).post('/api/v1/events/e1/attendees/u2/decline').set(authHeader(token))).status).toBe(409);

    prismaMock.event.findUnique.mockResolvedValueOnce(initial);
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).post('/api/v1/events/e1/attendees/u2/decline').set(authHeader(token))).status).toBe(404);

    prismaMock.event.findUnique.mockResolvedValueOnce(initial);
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ userId: 'u2', status: 'APPROVED', user: { id: 'u2', name: 'G' } });
    expect((await request(app).post('/api/v1/events/e1/attendees/u2/decline').set(authHeader(token))).status).toBe(409);
  });

  it.each([
    ['hidden', { hiddenAt: NOW, hostId: 'u1' }, 404],
    ['cancelled', { cancelledAt: NOW, hostId: 'u1' }, 409],
    ['missing', null, 403],
  ])('maps a %s transaction outcome for attendee decisions', async (_name, fresh, status) => {
    const token = loginAs();
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce(fresh);
    prismaMock.eventAttendee.findUnique.mockResolvedValue({ userId: 'u2', status: 'PENDING', user: { id: 'u2', name: 'G' } });
    const res = await request(app)
      .post('/api/v1/events/e1/attendees/u2/approve')
      .set(authHeader(token));
    expect(res.status).toBe(status);
  });

  it('maps full capacity and an already-decided attendee', async () => {
    const token = loginAs();
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce({ title: 'Fika', hostId: 'u1', cancelledAt: null, hiddenAt: null, spotsLeft: 1 });
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ userId: 'u2', status: 'PENDING', user: { id: 'u2', name: 'G' } });
    prismaMock.eventAttendee.count.mockResolvedValueOnce(1);
    const full = await request(app)
      .post('/api/v1/events/e1/attendees/u2/approve')
      .set(authHeader(token));
    expect(full.status).toBe(409);
    expect(full.body.code).toBe('EVENT_FULL');

    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce({ title: 'Fika', hostId: 'u1', cancelledAt: null, hiddenAt: null, spotsLeft: 5 });
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ userId: 'u2', status: 'PENDING', user: { id: 'u2', name: 'G' } });
    prismaMock.eventAttendee.updateMany.mockResolvedValueOnce({ count: 0 });
    const decided = await request(app)
      .post('/api/v1/events/e1/attendees/u2/approve')
      .set(authHeader(token));
    expect(decided.status).toBe(409);
    expect(decided.body.message).toMatch(/already been decided/);
  });

  it('validates image URLs and end times on creation and prices a paid event', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user({ isVerified: true }));

    const badImage = await request(app)
      .post('/api/v1/events')
      .set(authHeader(token))
      .send(eventBody({ imageUrl: 'ftp://files.example.test/a.png' }));
    expect(badImage.status).toBe(400);

    const badEnd = await request(app)
      .post('/api/v1/events')
      .set(authHeader(token))
      .send(eventBody({ endsAt: future(60).toISOString() }));
    expect(badEnd.status).toBe(400);

    prismaMock.event.create.mockResolvedValue(event({ id: 'e8', hostId: 'u1', isFree: true }));
    const https = await request(app)
      .post('/api/v1/events')
      .set(authHeader(token))
      .send(eventBody({ imageUrl: 'https://cdn.example.test/a.png' }));
    expect(https.status).toBe(201);

    prismaMock.event.create.mockResolvedValue(
      event({ id: 'e9', hostId: 'u1', isFree: false, priceSEK: 75 })
    );
    const priced = await request(app)
      .post('/api/v1/events')
      .set(authHeader(token))
      .send(eventBody({ priceSEK: 75 }));
    expect(priced.status).toBe(201);
    expect(priced.body.data.formattedPrice).toBe('75 kr');
  });

  it('serves a non-host detail without the host guest list', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(
      event({ hostId: 'u2', attendees: [], _count: { attendees: 0 } })
    );
    prismaMock.block.count.mockResolvedValue(0);

    const res = await request(app).get('/api/v1/events/e1').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.isHost).toBe(false);
    expect(res.body.data.attendees).toBeUndefined();
    expect(res.body.data.attendeeCount).toBe(0);
  });

  it('summarises empty guest fields and one de-duplicated shared event', async () => {
    const token = loginAs();
    const pendingUser = user({
      id: 'u2',
      name: 'Pending Guest',
      bio: null,
      interests: null,
      languages: null,
      city: null,
      createdAt: NOW,
    });
    prismaMock.event.findUnique.mockResolvedValue(
      event({
        hostId: 'u1',
        _count: { attendees: 2 },
        attendees: [
          { userId: 'u1', status: 'APPROVED', decidedAt: null, decisionReason: null, user: pendingUser },
          { userId: 'u2', status: 'PENDING', decidedAt: null, decisionReason: null, user: pendingUser },
          {
            userId: 'u3',
            status: 'APPROVED',
            decidedAt: null,
            decisionReason: null,
            user: user({ id: 'u3', name: 'Approved Guest' }),
          },
        ],
      })
    );
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.event.groupBy.mockResolvedValue([]);
    const shared = {
      userId: 'u2',
      event: { id: 'e2', title: 'Later', startsAt: future(48 * 60), hostId: 'u1', attendees: [{ id: 'a' }] },
    };
    prismaMock.eventAttendee.findMany.mockResolvedValue([shared, shared]);

    const res = await request(app).get('/api/v1/events/e1').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.attendees[0].context).toMatchObject({
      interests: [],
      languages: [],
      sharedEventCount: 1,
    });
    expect(res.body.data.attendees[0].context.sharedEvents).toHaveLength(1);
    const direct = await invokeController(EventsController.getEventById, {
      user: { id: 'u1' },
      params: { id: 'e1' },
    });
    const payload = direct.json.mock.calls[0][0];
    const approved = (payload.data.attendees as Array<{ id: string }>).find(
      (entry) => entry.id === 'u3'
    );
    // JSON drops an undefined property, so assert the raw payload never added one.
    expect(Object.hasOwn(approved!, 'context')).toBe(false);
  });

  it('updates an open-ended event, clears its venue and records the old one', async () => {
    const token = loginAs();
    const existing = event({
      hostId: 'u1',
      endsAt: null,
      privateVenue: 'Old address',
      privateVenueHistory: null,
    });
    prismaMock.event.findUnique
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce({
        cancelledAt: null,
        hiddenAt: null,
        privateVenue: 'Old address',
        privateVenueHistory: null,
      });
    prismaMock.event.update.mockResolvedValue(
      event({
        hostId: 'u1',
        endsAt: future(48 * 60),
        privateVenue: null,
        privateVenueHistory: ['Old address'],
      })
    );
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findMany.mockResolvedValue([]);

    const res = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ endsAt: future(48 * 60).toISOString(), privateVenue: '' });
    expect(res.status).toBe(200);
    const data = prismaMock.event.update.mock.calls[0][0].data;
    expect(data.privateVenue).toBeNull();
    expect(data.privateVenueHistory).toEqual(['Old address']);
    expect(data.endsAt).toEqual(expect.any(Date));
  });

  it('accepts a no-op edit without clearing reminders or notifying attendees', async () => {
    const token = loginAs();
    const existing = event({ hostId: 'u1' });
    prismaMock.event.findUnique
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce({
        cancelledAt: null,
        hiddenAt: null,
        privateVenue: existing.privateVenue,
        privateVenueHistory: existing.privateVenueHistory,
      });
    prismaMock.event.update.mockResolvedValue(existing);
    prismaMock.eventAttendee.count.mockResolvedValue(0);

    const res = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ endsAt: existing.endsAt!.toISOString() });
    expect(res.status).toBe(200);
    const data = prismaMock.event.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('category');
    expect(data).not.toHaveProperty('joinPolicy');
    expect(data).not.toHaveProperty('priceSEK');
    expect(data).not.toHaveProperty('privateVenue');
    expect(data).not.toHaveProperty('description');
    expect(prismaMock.emailOutbox.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.notification.create).not.toHaveBeenCalled();
  });

  it('returns an ics calendar with private cache headers for a host', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(
      event({ hostId: 'u1', privateVenue: 'Secret', joinPolicy: 'OPEN' })
    );
    const res = await request(app).get('/api/v1/events/e1/calendar.ics').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/calendar');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.text).toContain('BEGIN:VCALENDAR');
  });

  it('maps controller failures and the remaining lifecycle races', async () => {
    const token = loginAs();

    prismaMock.event.findMany.mockRejectedValueOnce(new Error('feed down'));
    expect((await request(app).get('/api/v1/events')).status).toBe(500);

    prismaMock.event.findUnique.mockRejectedValueOnce(new Error('detail down'));
    expect((await request(app).get('/api/v1/events/e1')).status).toBe(500);

    prismaMock.event.findUnique.mockRejectedValueOnce(new Error('decision down'));
    expect((await request(app).post('/api/v1/events/e1/attendees/u2/approve').set(authHeader(token))).status).toBe(500);

    prismaMock.event.findUnique.mockRejectedValueOnce(new Error('rsvp down'));
    expect((await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token))).status).toBe(500);

    prismaMock.event.findUnique.mockRejectedValueOnce(new Error('calendar down'));
    expect((await request(app).get('/api/v1/events/e1/calendar.ics')).status).toBe(500);

    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockRejectedValueOnce(new Error('cancel down'));
    expect((await request(app).delete('/api/v1/events/e1').set(authHeader(token))).status).toBe(500);
  });

  it('maps the transaction rethrow and cancel/edit visibility races on update', async () => {
    const token = loginAs();

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1' }));
    prismaMock.$transaction.mockRejectedValueOnce(new Error('edit tx down'));
    expect((await request(app).patch('/api/v1/events/e1').set(authHeader(token)).send({ title: 'New' })).status).toBe(500);

    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce({ cancelledAt: NOW, hiddenAt: null });
    const cancelled = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ title: 'New' });
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.message).toBe('This event was cancelled');

    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce({ cancelledAt: null, hiddenAt: NOW });
    const hidden = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ title: 'New' });
    expect(hidden.status).toBe(409);
    expect(hidden.body.message).toBe('This event is under moderation');
  });

  it('keeps an edit successful when reminder cleanup fails and maps a late count failure', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ hostId: 'u1' }));
    prismaMock.event.update.mockResolvedValue(event({ hostId: 'u1' }));
    prismaMock.eventAttendee.findMany.mockResolvedValue([]);
    prismaMock.emailOutbox.deleteMany.mockRejectedValueOnce(new Error('reminder down'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ venue: 'Changed' });
    expect(res.status).toBe(200);
    expect(consoleError).toHaveBeenCalledWith(
      '[events] could not clear stale reminders:',
      'reminder down'
    );

    prismaMock.eventAttendee.count.mockRejectedValueOnce(new Error('count down'));
    const failed = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ title: 'Same' });
    expect(failed.status).toBe(500);
    consoleError.mockRestore();
  });

  it('swallows P2025 on leave and P2002 on join', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ spotsLeft: 10 }));
    prismaMock.block.count.mockResolvedValue(0);

    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ status: 'APPROVED' });
    prismaMock.eventAttendee.delete.mockRejectedValueOnce(
      Object.assign(new Error('gone'), { code: 'P2025' })
    );
    expect((await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token))).status).toBe(200);

    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
    prismaMock.eventAttendee.findFirst.mockResolvedValue(null);
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.create.mockRejectedValueOnce(
      Object.assign(new Error('duplicate'), { code: 'P2002' })
    );
    const joined = await request(app)
      .post('/api/v1/events/e1/rsvp')
      .set(authHeader(token));
    expect(joined.status).toBe(200);
    expect(joined.body.data.isGoing).toBe(true);
  });

  it('cancels without venue history and serialises a missing timestamp', async () => {
    const token = loginAs();
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1', privateVenueHistory: null }))
      .mockResolvedValueOnce(event({ hostId: 'u1' }));
    prismaMock.event.update.mockResolvedValue(
      event({ hostId: 'u1', cancelledAt: null, cancelledReason: null })
    );
    prismaMock.eventAttendee.findMany.mockResolvedValue([]);
    prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 0 });

    const res = await request(app).delete('/api/v1/events/e1').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.cancelledAt).toBeNull();
  });

  it('serialises a null timestamp on an already-cancelled claim', async () => {
    const token = loginAs();
    // The service only returns `alreadyCancelled` for a dated row, but the
    // serializer still has to handle a null timestamp defensively.
    let reads = 0;
    const raced = event({ hostId: 'u1' });
    Object.defineProperty(raced, 'cancelledAt', {
      get: () => (reads++ === 0 ? NOW : null),
    });
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce(raced);

    const already = await request(app).delete('/api/v1/events/e1').set(authHeader(token));
    expect(already.status).toBe(200);
    expect(already.body.alreadyCancelled).toBe(true);
    expect(already.body.data.cancelledAt).toBeNull();
  });

  it('joins an unlimited event without a capacity count', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ spotsLeft: null }));
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.eventAttendee.findFirst.mockResolvedValue(null);
    prismaMock.eventAttendee.create.mockResolvedValue({});
    prismaMock.eventAttendee.count.mockResolvedValue(1);

    const res = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.isGoing).toBe(true);
    expect(prismaMock.eventAttendee.create).toHaveBeenCalled();
    expect(prismaMock.eventAttendee.count).toHaveBeenCalledTimes(1);
  });

  it('skips the host notice when the event vanishes inside the approval transaction', async () => {
    const token = loginAs();
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event())
      .mockResolvedValueOnce(event({ joinPolicy: 'APPROVAL', spotsLeft: 5 }))
      .mockResolvedValueOnce(null);
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.eventAttendee.findFirst.mockResolvedValue(null);
    prismaMock.eventAttendee.create.mockResolvedValue({});
    prismaMock.eventAttendee.count.mockResolvedValue(0);

    const res = await request(app).post('/api/v1/events/e1/rsvp').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.rsvpStatus).toBe('PENDING');
    expect(prismaMock.notification.create).not.toHaveBeenCalled();
    expect(ioMock.emit).not.toHaveBeenCalledWith('event_notification', expect.anything());
  });

  it('accepts an attendee decision without a request body', async () => {
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u1' }))
      .mockResolvedValueOnce({
        title: 'Fika', hostId: 'u1', cancelledAt: null, hiddenAt: null, spotsLeft: 5,
      });
    prismaMock.eventAttendee.findUnique.mockResolvedValue({
      userId: 'u2', status: 'PENDING', user: { id: 'u2', name: 'Guest' },
    });
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.notification.create.mockResolvedValue({
      id: 'n1', type: 'EVENT_RSVP_APPROVED', data: '{}', createdAt: NOW,
    });

    const { status, json } = await invokeController(EventsController.approveAttendee, {
      user: { id: 'u1' },
      params: { id: 'e1', userId: 'u2' },
      body: undefined,
    });
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(prismaMock.eventAttendee.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'APPROVED', decisionReason: null }),
      })
    );
  });

  it('hides a missing, hidden or blocked calendar', async () => {
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).get('/api/v1/events/e1/calendar.ics')).status).toBe(404);
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hiddenAt: NOW }));
    expect((await request(app).get('/api/v1/events/e1/calendar.ics')).status).toBe(404);

    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValueOnce(event());
    prismaMock.block.count.mockResolvedValueOnce(1);
    expect((await request(app).get('/api/v1/events/e1/calendar.ics').set(authHeader(token))).status).toBe(404);
  });
});
