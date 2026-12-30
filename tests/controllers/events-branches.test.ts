import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app, ioMock } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, user, event, future } from './support/fixtures';
import { authHeader, loginAs } from './support/http';

/**
 * Branch cases for the events controller. Each test drives a real request
 * through the router and asserts the observable contract: status, body shape,
 * persisted data or socket frame. They exist to cover the paths a normal happy
 * path never reaches (past cursors, guest viewers, cleared fields, rethrows).
 */
describe('events branch behaviour', () => {
  it('paginates the past feed backwards and serialises cancelled or priced rows', async () => {
    const cursor = encodeURIComponent(
      `${new Date(Date.now() + 86_400_000).toISOString()}|e9`
    );
    prismaMock.event.findMany.mockResolvedValue([
      event({
        id: 'e1',
        endsAt: null,
        cancelledAt: NOW,
        isFree: false,
        priceSEK: 50,
        _count: { attendees: 0 },
      }),
      event({ id: 'e2', isFree: true, priceSEK: 0, _count: { attendees: 0 } }),
    ]);

    const res = await request(app).get(
      `/api/v1/events?scope=past&limit=2&cursor=${cursor}`
    );

    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({
      endsAt: null,
      cancelledAt: NOW.toISOString(),
      formattedPrice: '50 kr',
    });
    expect(res.body.data[1].formattedPrice).toBe('Free');

    const where = prismaMock.event.findMany.mock.calls.at(-1)![0].where;
    const cursorFilter = where.AND.find(
      (clause: any) => clause.OR && clause.OR.some((part: any) => part.startsAt?.lt)
    );
    expect(cursorFilter).toBeTruthy();
    expect(
      cursorFilter.OR.some((part: any) => part.startsAt?.gt)
    ).toBe(false);
  });

  it('serves an anonymous viewer the public detail and calendar without private context', async () => {
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.event.findUnique.mockResolvedValue(
      event({
        hostId: 'u2',
        endsAt: null,
        privateVenue: null,
        joinPolicy: 'OPEN',
        _count: { attendees: 1 },
        attendees: [],
      })
    );

    const detail = await request(app).get('/api/v1/events/e1');
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({
      isGoing: false,
      isHost: false,
      rsvpStatus: null,
    });
    expect(detail.body.data.attendees).toBeUndefined();

    const ics = await request(app).get('/api/v1/events/e1/calendar.ics');
    expect(ics.status).toBe(200);
    expect(ics.headers['cache-control']).toBe('public, max-age=60');
    expect(ics.text).toContain('BEGIN:VCALENDAR');
  });

  it('serves a guest an approved RSVP and a public calendar cache header', async () => {
    const token = loginAs('u1');
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.event.findUnique.mockResolvedValue(
      event({
        hostId: 'u2',
        endsAt: null,
        privateVenue: null,
        joinPolicy: 'OPEN',
        _count: { attendees: 1 },
      })
    );
    prismaMock.eventAttendee.findUnique.mockResolvedValue({ status: 'APPROVED' });

    const detail = await request(app)
      .get('/api/v1/events/e1')
      .set(authHeader(token));
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({
      isGoing: true,
      isHost: false,
      rsvpStatus: 'APPROVED',
    });
    expect(detail.body.data.attendees).toBeUndefined();
    // Non-host viewers must never trigger a full attendee-list query.
    expect(prismaMock.eventAttendee.findMany).not.toHaveBeenCalled();

    const ics = await request(app)
      .get('/api/v1/events/e1/calendar.ics')
      .set(authHeader(token));
    expect(ics.status).toBe(200);
    expect(ics.headers['cache-control']).toBe('public, max-age=60');
    expect(ics.text).toContain('BEGIN:VCALENDAR');
  });

  it('applies a full edit, clears nullable fields and records venue history', async () => {
    const token = loginAs('u1');
    const existing = event({
      hostId: 'u1',
      privateVenue: 'Secret',
      privateVenueHistory: ['Old'],
      privateDetails: 'Door code',
      persianTitle: 'فیکا',
      priceSEK: 0,
      isFree: true,
      endsAt: future(120),
    });
    prismaMock.event.findUnique.mockResolvedValue(existing);
    prismaMock.event.update.mockResolvedValue(
      event({
        hostId: 'u1',
        title: 'Renamed',
        priceSEK: 50,
        isFree: false,
        endsAt: null,
        privateVenue: 'New secret',
        joinPolicy: 'APPROVAL',
        _count: { attendees: 0 },
      })
    );
    prismaMock.eventAttendee.count.mockResolvedValue(0);

    const res = await request(app)
      .patch('/api/v1/events/e1')
      .set(authHeader(token))
      .send({
        title: 'Renamed',
        category: 'CAFE',
        venue: 'New venue',
        privateVenue: 'New secret',
        privateDetails: null,
        persianTitle: '',
        publicArea: 'Square',
        imageUrl: '/assets/new.png',
        description: 'A different plan',
        priceSEK: 50,
        spotsLeft: null,
        joinPolicy: 'APPROVAL',
        endsAt: null,
      });

    expect(res.status).toBe(200);
    expect(res.body.data.formattedPrice).toBe('50 kr');
    const data = prismaMock.event.update.mock.calls[0][0].data;
    expect(data).toMatchObject({
      title: 'Renamed',
      category: 'CAFE',
      venue: 'New venue',
      privateVenue: 'New secret',
      privateDetails: null,
      persianTitle: '',
      publicArea: 'Square',
      imageUrl: '/assets/new.png',
      description: 'A different plan',
      priceSEK: 50,
      isFree: false,
      spotsLeft: null,
      joinPolicy: 'APPROVAL',
      endsAt: null,
    });
    expect(data.privateVenueHistory).toEqual(['Old', 'Secret']);
  });

  it('declines a pending request and tells the guest why', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ hostId: 'u1' }));
    prismaMock.eventAttendee.findUnique.mockResolvedValue({
      userId: 'u2',
      status: 'PENDING',
      user: { id: 'u2', name: 'Guest' },
    });
    prismaMock.eventAttendee.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.notification.create.mockResolvedValue({
      id: 'n1',
      type: 'EVENT_RSVP_REJECTED',
      data: '{}',
      createdAt: NOW,
    });

    const res = await request(app)
      .post('/api/v1/events/e1/attendees/u2/decline')
      .set(authHeader(token))
      .send({ reason: 'not a fit' });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      userId: 'u2',
      status: 'REJECTED',
      reason: 'not a fit',
    });
    expect(prismaMock.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: 'EVENT_RSVP_REJECTED' }),
      })
    );
    expect(ioMock.emit).toHaveBeenCalledWith('event_changed', {
      eventId: 'e1',
      kind: 'EVENT_RSVP_REJECTED',
    });
  });

  it('rethrows a leave or join failure that is not an idempotency race', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(event({ joinPolicy: 'OPEN' }));
    prismaMock.block.count.mockResolvedValue(0);

    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ status: 'APPROVED' });
    prismaMock.eventAttendee.delete.mockRejectedValueOnce(
      Object.assign(new Error('connection lost'), { code: 'P2010' })
    );
    const leave = await request(app)
      .post('/api/v1/events/e1/rsvp')
      .set(authHeader(token));
    expect(leave.status).toBe(500);
    expect(leave.body.success).toBe(false);
    expect(prismaMock.eventAttendee.delete).toHaveBeenCalled();

    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
    prismaMock.eventAttendee.findFirst.mockResolvedValue(null);
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.create.mockRejectedValueOnce(
      Object.assign(new Error('write conflict'), { code: 'P2010' })
    );
    const join = await request(app)
      .post('/api/v1/events/e1/rsvp')
      .set(authHeader(token));
    expect(join.status).toBe(500);
    expect(join.body.success).toBe(false);
    expect(prismaMock.eventAttendee.create).toHaveBeenCalled();
  });

  it('returns a warning when cancellation notices cannot be queued', async () => {
    const token = loginAs();
    prismaMock.event.findUnique.mockResolvedValue(
      event({ hostId: 'u1', privateVenue: null, privateVenueHistory: ['Old'] })
    );
    prismaMock.event.update.mockResolvedValue(
      event({ hostId: 'u1', cancelledAt: NOW, cancelledReason: 'weather' })
    );
    prismaMock.emailOutbox.deleteMany.mockRejectedValueOnce(new Error('queue down'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app)
      .delete('/api/v1/events/e1')
      .set(authHeader(token))
      .send({ reason: 'weather' });

    expect(res.status).toBe(200);
    expect(res.body.notificationWarning).toBe(true);
    expect(res.body.message).toMatch(/could not be completed/);
    expect(res.body.data).toMatchObject({
      cancelledAt: NOW.toISOString(),
      cancelledReason: 'weather',
    });
    consoleError.mockRestore();
  });

  it('omits shared context when a guest has no mutual event with the host', async () => {
    const token = loginAs();
    const pendingUser = user({ id: 'u2' });
    prismaMock.event.findUnique.mockResolvedValue(
      event({
        hostId: 'u1',
        _count: { attendees: 3 },
      })
    );
    prismaMock.block.count.mockResolvedValue(0);
    prismaMock.event.groupBy.mockResolvedValue([{ hostId: 'u2', _count: { _all: 0 } }]);
    prismaMock.eventAttendee.findMany
      .mockResolvedValueOnce([
        { userId: 'u1', status: 'APPROVED', decidedAt: null, decisionReason: null, checkedInAt: null, user: user() },
        {
          userId: 'u2',
          status: 'PENDING',
          decidedAt: null,
          decisionReason: null,
          checkedInAt: null,
          user: pendingUser,
        },
        {
          userId: 'u3',
          status: 'PENDING',
          decidedAt: null,
          decisionReason: null,
          checkedInAt: null,
          user: user({ id: 'u3' }),
        },
      ])
      .mockResolvedValueOnce([
        { userId: 'u2', event: null },
        {
          userId: 'u2',
          event: {
            id: 'e2',
            title: 'Not mutual',
            startsAt: future(60),
            hostId: 'u3',
            attendees: [],
          },
        },
        {
          userId: 'u3',
          event: {
            id: 'e3',
            title: 'Mutual',
            startsAt: future(120),
            hostId: 'u3',
            attendees: [{ id: 'a1' }],
          },
        },
      ]);

    const res = await request(app)
      .get('/api/v1/events/e1')
      .set(authHeader(token));

    expect(res.status).toBe(200);
    const byId = Object.fromEntries(
      res.body.data.attendees.map((row: any) => [row.id, row])
    );
    expect(byId.u2.context).toMatchObject({
      hostedEventCount: 0,
      approvedRsvpCount: 1,
      sharedEventCount: 0,
      sharedEvents: [],
    });
    expect(byId.u3.context).toMatchObject({
      hostedEventCount: 0,
      approvedRsvpCount: 0,
      sharedEventCount: 1,
      sharedEvents: [{ id: 'e3', title: 'Mutual' }],
    });
  });

  it('filters blocked hosts out of the feed and handles non-host null RSVP and host without self-attendee row', async () => {
    const token = loginAs('u1');
    prismaMock.block.findMany.mockResolvedValueOnce([
      { blockerId: 'u1', blockedId: 'host-blocked' },
    ]);
    prismaMock.event.findMany.mockResolvedValueOnce([
      event({ id: 'e-blocked', hostId: 'host-blocked', _count: { attendees: 0 } }),
      event({ id: 'e-ok', hostId: 'u2', _count: { attendees: 1 } }),
    ]);
    prismaMock.eventAttendee.findMany.mockResolvedValueOnce([]);
    const list = await request(app)
      .get('/api/v1/events?limit=2')
      .set(authHeader(token));
    expect(list.status).toBe(200);
    expect(list.body.data.map((row: { id: string }) => row.id)).toEqual(['e-ok']);

    // Non-host member with no RSVP row gets null rsvpStatus without attendee-list scan.
    prismaMock.event.findUnique.mockResolvedValueOnce(
      event({ id: 'e-ok', hostId: 'u2', _count: { attendees: 1 } })
    );
    prismaMock.block.count.mockResolvedValueOnce(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
    const nonHost = await request(app)
      .get('/api/v1/events/e-ok')
      .set(authHeader(token));
    expect(nonHost.status).toBe(200);
    expect(nonHost.body.data).toMatchObject({ isHost: false, isGoing: false, rsvpStatus: null });

    // Host whose own row is absent from attendees still gets host view with null rsvpStatus.
    prismaMock.event.findUnique.mockResolvedValueOnce(
      event({ id: 'e-host', hostId: 'u1', _count: { attendees: 0 } })
    );
    prismaMock.eventAttendee.findMany.mockResolvedValueOnce([]);
    const hostRes = await request(app)
      .get('/api/v1/events/e-host')
      .set(authHeader(token));
    expect(hostRes.status).toBe(200);
    expect(hostRes.body.data).toMatchObject({
      isHost: true,
      isGoing: false,
      rsvpStatus: null,
      attendees: [],
    });
  });

  it('marks a calendar private when only the private details are set', async () => {
    prismaMock.event.findUnique.mockResolvedValue(
      event({
        hostId: 'u2',
        privateVenue: null,
        privateDetails: 'Door code',
        joinPolicy: 'OPEN',
      })
    );
    const res = await request(app).get('/api/v1/events/e1/calendar.ics');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('answers 404 for a hidden event even when it was also cancelled', async () => {
    const token = loginAs('u1');
    prismaMock.event.findUnique.mockResolvedValue(
      event({ hostId: 'u2', hiddenAt: NOW, cancelledAt: NOW })
    );
    const res = await request(app)
      .post('/api/v1/events/e1/rsvp')
      .set(authHeader(token));
    expect(res.status).toBe(404);
  });
});
