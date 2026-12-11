import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, ioMock } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, event, invite, user } from './support/fixtures';
import { authHeader, loginAs } from './support/http';

/**
 * Branch cases for the invites controller: priced event cards, bare plan
 * invitations (no note, no plan type), a non-host sender on an approval-only
 * event and an event that disappears inside the accept transaction.
 */
describe('invites branch behaviour', () => {
  it('renders a priced event card and a plan row without a type', async () => {
    const token = loginAs();
    prismaMock.block.findMany.mockResolvedValue([]);
    prismaMock.invite.findMany.mockResolvedValue([
      invite({
        id: 'i1',
        type: 'EVENT',
        eventId: 'e1',
        event: event({ id: 'e1', isFree: false, priceSEK: 75 }),
      }),
      invite({ id: 'i2', type: 'PLAN', planType: undefined, event: null }),
    ]);

    const res = await request(app).get('/api/v1/invites').set(authHeader(token));

    expect(res.status).toBe(200);
    expect(res.body.data[0].event.formattedPrice).toBe('75 kr');
    expect(res.body.data[1].type).toBe('PLAN');
    expect(res.body.data[1].plan).toBeNull();
  });

  it('accepts a bare plan invitation, uses the fallback greeting and queues sender mail', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        id: 'i1',
        recipientId: 'u2',
        type: 'PLAN',
        planType: null,
        planNote: null,
        event: null,
      })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.chatConversation.upsert.mockResolvedValue({ id: 'c7' });
    prismaMock.message.count.mockResolvedValue(1);
    prismaMock.notification.create.mockResolvedValue({
      id: 'n1',
      type: 'INVITE_ACCEPTED',
      data: '{}',
      createdAt: NOW,
    });
    prismaMock.user.findUnique.mockResolvedValue(
      user({ id: 'u1', email: 'u1@example.test', locale: 'zz', emailNotifications: true })
    );

    const res = await request(app)
      .patch('/api/v1/invites/i1/accept')
      .set(authHeader(token));

    expect(res.status).toBe(200);
    expect(res.body.data.conversationId).toBe('c7');
    expect(ioMock.emit).toHaveBeenCalled();
    const queued = JSON.stringify(prismaMock.emailOutbox.createMany.mock.calls[0][0]);
    expect(queued).toContain('invite-accepted:i1');
  });

  it('keeps a non-host invitee pending on an approval-only event', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        id: 'i1',
        recipientId: 'u2',
        senderId: 'u3',
        type: 'EVENT',
        eventId: 'e1',
        event: event({ hostId: 'u1', joinPolicy: 'APPROVAL' }),
      })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique
      .mockResolvedValueOnce({
        hostId: 'u1',
        hiddenAt: null,
        cancelledAt: null,
        startsAt: new Date(Date.now() + 60_000),
        joinPolicy: 'APPROVAL',
        spotsLeft: 5,
      })
      .mockResolvedValueOnce({ hostId: 'u1', joinPolicy: 'APPROVAL' });
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.invite.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.chatConversation.upsert.mockResolvedValue({ id: 'c3' });
    prismaMock.message.count.mockResolvedValue(1);
    prismaMock.notification.create.mockResolvedValue({
      id: 'n3',
      type: 'INVITE_ACCEPTED',
      data: '{}',
      createdAt: NOW,
    });
    prismaMock.event.count.mockResolvedValue(1);
    prismaMock.user.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .patch('/api/v1/invites/i1/accept')
      .set(authHeader(token));

    expect(res.status).toBe(200);
    expect(prismaMock.eventAttendee.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventId: 'e1',
        userId: 'u2',
        status: 'PENDING',
        decidedAt: null,
      }),
    });
  });

  it('refuses an event that vanished inside the accept transaction', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        id: 'i1',
        recipientId: 'u2',
        type: 'EVENT',
        eventId: 'e1',
        event: event({ hostId: 'u1', joinPolicy: 'OPEN' }),
      })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique
      .mockResolvedValueOnce({
        hostId: 'u1',
        hiddenAt: null,
        cancelledAt: null,
        startsAt: new Date(Date.now() + 60_000),
        joinPolicy: 'OPEN',
        spotsLeft: 5,
      })
      .mockResolvedValueOnce(null);
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.invite.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app)
      .patch('/api/v1/invites/i1/accept')
      .set(authHeader(token));

    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toMatch(/cancelled/);
    expect(prismaMock.eventAttendee.create).not.toHaveBeenCalled();
  });
});
