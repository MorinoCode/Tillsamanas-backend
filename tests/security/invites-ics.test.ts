import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, ioMock } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { event, invite, inviteRecipient } from '../controllers/support/fixtures';
import { authHeader, loginAs } from '../controllers/support/http';
import { eventCalendarIcs } from '../../src/services/ics';

describe('invite authorization and calendar escaping safeguards', () => {
  it('rejects a PLAN invitation that carries an eventId', async () => {
    const token = loginAs('u1');
    const res = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'PLAN', eventId: 'e1' });

    expect(res.status).toBe(400);
    expect(prismaMock.invite.create).not.toHaveBeenCalled();
  });

  it('rejects invite acceptance when an approved attendee is blocked', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        recipientId: 'u2',
        type: 'EVENT',
        eventId: 'e1',
        event: event({ hostId: 'u1', joinPolicy: 'OPEN' }),
      })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique.mockResolvedValueOnce({
      hostId: 'u1',
      hiddenAt: null,
      cancelledAt: null,
      startsAt: new Date(Date.now() + 60_000),
      joinPolicy: 'OPEN',
      spotsLeft: 5,
    });
    prismaMock.eventAttendee.findFirst.mockResolvedValueOnce({ id: 'blocked-row' });

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EVENT_BLOCKED_ATTENDEE');
    expect(prismaMock.invite.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.eventAttendee.create).not.toHaveBeenCalled();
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

  it('rejects invite acceptance when the event host blocked the recipient without the host attendee row', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        recipientId: 'u2',
        senderId: 'u1',
        type: 'EVENT',
        eventId: 'e1',
        event: event({ hostId: 'u3', joinPolicy: 'OPEN' }),
      })
    );
    prismaMock.block.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'host-block' });
    prismaMock.event.findUnique.mockResolvedValueOnce({
      hostId: 'u3',
      hiddenAt: null,
      cancelledAt: null,
      startsAt: new Date(Date.now() + 60_000),
      joinPolicy: 'OPEN',
      spotsLeft: 5,
    });

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EVENT_BLOCKED_ATTENDEE');
    expect(prismaMock.block.findFirst).toHaveBeenNthCalledWith(2, {
      where: {
        OR: [
          { blockerId: 'u1', blockedId: 'u2' },
          { blockerId: 'u2', blockedId: 'u1' },
        ],
      },
      select: { id: true },
    });
    expect(prismaMock.block.findFirst).toHaveBeenNthCalledWith(3, {
      where: {
        OR: [
          { blockerId: 'u2', blockedId: 'u3' },
          { blockerId: 'u3', blockedId: 'u2' },
        ],
      },
      select: { id: true },
    });
    expect(prismaMock.invite.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.eventAttendee.create).not.toHaveBeenCalled();
  });

  it('rejects a replayed accepted invitation when the host blocked the recipient', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        recipientId: 'u2',
        status: 'ACCEPTED',
        type: 'EVENT',
        eventId: 'e1',
        event: event({ hostId: 'u1', joinPolicy: 'OPEN' }),
      })
    );
    prismaMock.block.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'host-block' });
    prismaMock.event.findUnique.mockResolvedValueOnce({ hiddenAt: null, hostId: 'u1' });

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EVENT_BLOCKED_ATTENDEE');
    expect(prismaMock.chatConversation.findUnique).not.toHaveBeenCalled();
  });

  it('rejects an event invitation when the event host blocked the recipient', async () => {
    const token = loginAs('u1');
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'host-block' });
    prismaMock.event.findUnique.mockResolvedValueOnce(
      event({ hostId: 'u3', attendees: [{ userId: 'u1' }] })
    );

    const res = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'EVENT', eventId: 'e1' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('RECIPIENT_BLOCKED');
    expect(prismaMock.invite.create).not.toHaveBeenCalled();
  });

  it('rejects an event invitation when the host block lands before the transaction write', async () => {
    const token = loginAs('u1');
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'host-block' });
    prismaMock.invite.count.mockResolvedValue(0);
    prismaMock.invite.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique
      .mockResolvedValueOnce(event({ hostId: 'u3', attendees: [{ userId: 'u1' }] }))
      .mockResolvedValueOnce(event({ hostId: 'u3' }));

    const res = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'EVENT', eventId: 'e1' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('RECIPIENT_BLOCKED');
    expect(prismaMock.invite.create).not.toHaveBeenCalled();
  });

  it('does not re-emit invite_accepted when an accepted invitation is replayed', async () => {
    const token = loginAs('u2');
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', status: 'ACCEPTED', type: 'PLAN', event: null })
    );
    prismaMock.chatConversation.findUnique.mockResolvedValueOnce({ id: 'c1' });

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));

    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/already accepted/);
    expect(ioMock.emit).not.toHaveBeenCalledWith('invite_accepted', expect.anything());
  });

  it('escapes bare carriage returns and strips illegal control characters from calendar text', () => {
    const ics = eventCalendarIcs({
      id: 'evt-1',
      title: 'Fika\rSUMMARY:Injected',
      description: 'Line1\rLine2\nLine3\u0000\u0007\u001F',
      venue: 'Cafe',
      city: 'Stockholm',
      startsAt: new Date('2026-12-12T14:00:00Z'),
      endsAt: null,
      cancelledAt: null,
    });

    expect(ics).toContain('SUMMARY:Fika\\nSUMMARY:Injected');
    expect(ics).toContain('DESCRIPTION:Line1\\nLine2\\nLine3');
    expect(ics.split('\r\n').filter((line) => line.startsWith('SUMMARY:'))).toHaveLength(1);
    expect(ics).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  });
});
