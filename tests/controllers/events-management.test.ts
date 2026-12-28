import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app, ioMock } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, event } from './support/fixtures';
import { authHeader, loginAs } from './support/http';

vi.mock('../../src/services/indexNow', async (original) => ({
  ...(await original<typeof import('../../src/services/indexNow')>()),
  pingIndexNow: vi.fn(),
}));
import { pingIndexNow } from '../../src/services/indexNow';

const auth = (userId = 'u2') => authHeader(loginAs(userId));

describe('my events', () => {
  const mine = (query: string, userId = 'u1') =>
    request(app).get(`/api/v1/events/mine?${query}`).set(auth(userId));
  const card = (overrides = {}) =>
    event({ _count: { attendees: 1 }, attendees: [], bookmarks: [], ...overrides });

  it('rejects a bad tab or cursor', async () => {
    expect((await mine('tab=all')).status).toBe(400);
    expect((await mine('tab=going&cursor=x')).status).toBe(400);
    expect((await mine('tab=going&cursor=x|e1')).status).toBe(400);
    prismaMock.event.findMany.mockRejectedValue(new Error('down'));
    expect((await mine('tab=going')).status).toBe(500);
  });

  it('keeps private copy for people who are in, and pages', async () => {
    prismaMock.event.findMany.mockResolvedValue([
      card({ id: 'a', privateVenue: 'Storgatan 12', attendees: [{ status: 'APPROVED' }] }),
      card({ id: 'b', privateVenue: 'Storgatan 12', bookmarks: [{ id: 'k' }] }),
      ...Array.from({ length: 19 }, (_, index) => card({ id: `c${index}` })),
    ]);
    const res = await mine(`tab=going&cursor=${encodeURIComponent(`${NOW.toISOString()}|z`)}`);
    expect(res.body.data).toHaveLength(20);
    expect(res.body.pagination.nextCursor).toMatch(/\|c17$/);
    const [a, b] = res.body.data;
    expect(a).toMatchObject({ isGoing: true, rsvpStatus: 'APPROVED', isHost: false });
    expect(JSON.stringify(a)).toContain('Storgatan 12');
    expect(b).toMatchObject({ isGoing: false, rsvpStatus: null, isBookmarked: true });
    expect(JSON.stringify(b)).not.toContain('Storgatan 12');
    expect(prismaMock.eventAttendee.groupBy).not.toHaveBeenCalled();
  });

  it('lists open-ended events as upcoming and archives newest first', async () => {
    prismaMock.event.findMany.mockResolvedValue([]);
    await mine('tab=going');
    // `NOT ended` would drop events without an end time in SQL.
    expect(JSON.stringify(prismaMock.event.findMany.mock.calls[0][0].where)).toContain(
      '{"endsAt":null,"startsAt":{"gt"'
    );
    await mine(`tab=past&cursor=${encodeURIComponent(`${NOW.toISOString()}|z`)}`);
    expect(prismaMock.event.findMany.mock.calls[1][0].orderBy[0]).toEqual({ startsAt: 'desc' });
  });

  it('counts pending requests on hosted events only', async () => {
    prismaMock.event.findMany.mockResolvedValue([card({ id: 'a' }), card({ id: 'b' })]);
    prismaMock.eventAttendee.groupBy.mockResolvedValue([{ eventId: 'a', _count: { _all: 3 } }]);
    const res = await mine('tab=hosting', 'u2');
    expect(res.body.data.map((item: any) => item.pendingRequests)).toEqual([3, 0]);
    expect(res.body.pagination.nextCursor).toBeNull();
  });
});

describe('permanent delete', () => {
  const remove = (userId = 'u2') =>
    request(app).delete('/api/v1/events/e1/permanent').set(auth(userId));

  beforeEach(() => {
    prismaMock.event.findUnique.mockResolvedValue(event());
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.attendanceRecord.count.mockResolvedValue(0);
    prismaMock.report.count.mockResolvedValue(0);
  });

  it('refuses strangers, reported events and events with guests', async () => {
    expect((await remove('u1')).status).toBe(403);
    prismaMock.report.count.mockResolvedValueOnce(1);
    expect((await remove()).body.code).toBe('EVENT_UNDER_MODERATION');
    prismaMock.eventAttendee.count.mockResolvedValueOnce(1);
    expect((await remove()).body.code).toBe('EVENT_HAS_GUESTS');
    prismaMock.attendanceRecord.count.mockResolvedValueOnce(1);
    expect((await remove()).body.code).toBe('EVENT_HAS_GUESTS');
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    expect((await remove()).status).toBe(404);
    prismaMock.event.findUnique.mockRejectedValueOnce(new Error('down'));
    expect((await remove()).status).toBe(500);
    expect(prismaMock.event.delete).not.toHaveBeenCalled();
  });

  it('deletes the event with its open invitations', async () => {
    expect((await remove()).status).toBe(200);
    expect(prismaMock.invite.deleteMany).toHaveBeenCalledWith({
      where: { eventId: 'e1', status: 'PENDING' },
    });
    expect(prismaMock.event.delete).toHaveBeenCalledWith({ where: { id: 'e1' } });
    expect(pingIndexNow).toHaveBeenCalledTimes(1);
  });

  it('still succeeds when reminders cannot be cleared', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    prismaMock.event.findUnique.mockResolvedValue(event({ isDemo: true }));
    prismaMock.emailOutbox.deleteMany.mockRejectedValue(new Error('down'));
    expect((await remove()).status).toBe(200);
    expect(error).toHaveBeenCalledWith('[events] could not clear reminders:', 'down');
    expect(pingIndexNow).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('removing a guest', () => {
  const remove = (guestId = 'u1', body: object | undefined = undefined, userId = 'u2') =>
    request(app).post(`/api/v1/events/e1/attendees/${guestId}/remove`).set(auth(userId)).send(body);
  const socketsLeave = vi.fn();

  beforeEach(() => {
    (ioMock.io as any).in = vi.fn(() => ({ socketsLeave }));
    prismaMock.event.findUnique.mockResolvedValue(event({ spotsLeft: null }));
    prismaMock.eventAttendee.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.eventAttendee.findFirst.mockResolvedValue(null);
    prismaMock.notification.create.mockResolvedValue({
      id: 'n1',
      type: 'EVENT_GUEST_REMOVED',
      data: '{}',
      createdAt: NOW,
    });
  });

  it('checks the host, the event state and the guest', async () => {
    expect((await remove('u1', { reason: 'x'.repeat(5000) })).status).toBe(400);
    expect((await remove('u1', {}, 'u3')).status).toBe(403);
    expect((await remove('u2')).status).toBe(404);
    prismaMock.eventAttendee.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await remove()).status).toBe(404);
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ cancelledAt: NOW }));
    expect((await remove()).status).toBe(409);
    prismaMock.event.findUnique.mockResolvedValueOnce(
      event({ startsAt: new Date(Date.now() - 1000), endsAt: null })
    );
    expect((await remove()).status).toBe(409);
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hiddenAt: NOW }));
    expect((await remove()).status).toBe(404);
    prismaMock.event.findUnique.mockRejectedValueOnce(new Error('down'));
    expect((await remove()).status).toBe(500);
  });

  it('closes the chat, tells the guest why and offers the spot', async () => {
    const res = await remove('u1', { reason: ' Full ' });
    expect(res.body.data).toEqual({ userId: 'u1', status: 'REJECTED', reason: 'Full' });
    expect(socketsLeave).toHaveBeenCalledWith('event_chat_e1');
    expect(JSON.parse(prismaMock.notification.create.mock.calls[0][0].data.data).reason).toBe('Full');
    expect(prismaMock.attendanceRecord.create.mock.calls[0][0].data).toMatchObject({
      kind: 'CANCELLED',
      actor: 'HOST',
    });
    expect(prismaMock.eventAttendee.findFirst).not.toHaveBeenCalled();
    prismaMock.event.findUnique.mockResolvedValue(event());
    expect((await remove()).status).toBe(200);
    expect(prismaMock.eventAttendee.findFirst).toHaveBeenCalled();
  });
});
