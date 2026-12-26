import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app, ioMock } from './support/context';
import { prismaMock } from './support/prisma';
import {
  NOW,
  user,
  event,
  invite,
  inviteRecipient,
  participant,
  pendingEventInvite,
} from './support/fixtures';
import { authHeader, loginAs } from './support/http';
import { inviteEmail } from '../../src/services/emailTemplates';

describe('invites', () => {
  function mockEventAcceptance(
    options: { joinPolicy?: 'OPEN' | 'APPROVAL'; spotsLeft?: number } = {}
  ): void {
    const joinPolicy = options.joinPolicy ?? 'OPEN';
    prismaMock.event.findUnique
      .mockResolvedValueOnce({
        hostId: 'u1', hiddenAt: null, cancelledAt: null,
        startsAt: new Date(Date.now() + 60_000), joinPolicy,
        spotsLeft: options.spotsLeft ?? 5,
      })
      .mockResolvedValueOnce({ hostId: 'u1', joinPolicy });
  }

  function mockAcceptSettlement(
    options: { messageCount?: number; eventCount?: number; conversationId?: string } = {}
  ): void {
    prismaMock.invite.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.chatConversation.upsert.mockResolvedValue({
      id: options.conversationId ?? 'c1',
    });
    prismaMock.message.count.mockResolvedValue(options.messageCount ?? 1);
    prismaMock.notification.create.mockResolvedValue({
      id: 'n1', type: 'INVITE_ACCEPTED', data: '{}', createdAt: NOW,
    });
    prismaMock.event.count.mockResolvedValue(options.eventCount ?? 1);
    prismaMock.user.findUnique.mockResolvedValue(null);
  }

  it('lists received and sent invitations while filtering blocked pairs', async () => {
    const token = loginAs();
    prismaMock.block.findMany.mockResolvedValue([
      { blockerId: 'u1', blockedId: 'u3' },
      { blockerId: 'u4', blockedId: 'u1' },
    ]);
    prismaMock.invite.findMany.mockResolvedValue([
      invite({ event: event({ title: 'Fika night' }) }),
      invite({ id: 'i2', type: 'PLAN', planType: null, event: null }),
    ]);

    const received = await request(app).get('/api/v1/invites').set(authHeader(token));
    expect(received.status).toBe(200);
    expect(received.body.count).toBe(2);
    expect(received.body.data[0].event.title).toBe('Fika night');
    expect(received.body.data[0].event.formattedPrice).toBe('Free');
    expect(received.body.data[1].plan).toBeNull();
    expect(prismaMock.invite.findMany.mock.calls[0][0].where.senderId).toEqual({ notIn: ['u3', 'u4'] });

    await request(app).get('/api/v1/invites?type=sent').set(authHeader(token));
    expect(prismaMock.invite.findMany.mock.calls[1][0].where.senderId).toBe('u1');
    expect(prismaMock.invite.findMany.mock.calls[1][0].where.recipientId).toEqual({ notIn: ['u3', 'u4'] });
  });

  it('requires authentication for the invitation inbox', async () => {
    expect((await request(app).get('/api/v1/invites')).status).toBe(401);
  });

  it('validates invitations, self-invites and unavailable recipients', async () => {
    const token = loginAs();
    const missingEvent = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'EVENT' });
    expect(missingEvent.status).toBe(400);

    const self = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u1', type: 'PLAN' });
    expect(self.status).toBe(400);
    expect(self.body.code).toBe('INVITE_SELF');

    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    const missingRecipient = await request(app).post('/api/v1/invites').set(authHeader(token)).send({ recipientId: 'u2', type: 'PLAN' });
    expect(missingRecipient.status).toBe(404);
    expect(missingRecipient.body.code).toBe('RECIPIENT_NOT_FOUND');

    prismaMock.user.findUnique.mockResolvedValueOnce(inviteRecipient({ deletedAt: NOW }));
    const deletedRecipient = await request(app).post('/api/v1/invites').set(authHeader(token)).send({ recipientId: 'u2', type: 'PLAN' });
    expect(deletedRecipient.status).toBe(404);
    expect(deletedRecipient.body.code).toBe('RECIPIENT_NOT_FOUND');

    prismaMock.user.findUnique.mockResolvedValueOnce(inviteRecipient({ isPrivateMode: true }));
    const privateRecipient = await request(app).post('/api/v1/invites').set(authHeader(token)).send({ recipientId: 'u2', type: 'PLAN' });
    expect(privateRecipient.status).toBe(403);
    expect(privateRecipient.body.code).toBe('RECIPIENT_PRIVATE');

    prismaMock.user.findUnique.mockResolvedValueOnce(inviteRecipient({ isDemo: true }));
    const demoRecipient = await request(app).post('/api/v1/invites').set(authHeader(token)).send({ recipientId: 'u2', type: 'PLAN' });
    expect(demoRecipient.status).toBe(403);
    expect(demoRecipient.body.code).toBe('RECIPIENT_DEMO');
  });

  it('rejects blocked pairs and pair-level invitation spam', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst.mockResolvedValueOnce({ id: 'b1' });
    const blocked = await request(app).post('/api/v1/invites').set(authHeader(token)).send({ recipientId: 'u2', type: 'PLAN' });
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('RECIPIENT_BLOCKED');

    prismaMock.block.findFirst.mockResolvedValueOnce(null);
    prismaMock.invite.count.mockResolvedValueOnce(5);
    const limited = await request(app).post('/api/v1/invites').set(authHeader(token)).send({ recipientId: 'u2', type: 'PLAN' });
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('INVITE_RATE_LIMITED');
  });

  it('guards event invitations by existence, lifecycle and attendance', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.count.mockResolvedValue(0);
    const body = { recipientId: 'u2', type: 'EVENT', eventId: 'e1' };

    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    const missingEvent = await request(app).post('/api/v1/invites').set(authHeader(token)).send(body);
    expect(missingEvent.status).toBe(404);
    expect(missingEvent.body.code).toBe('EVENT_NOT_FOUND');

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ cancelledAt: NOW }));
    const cancelledEvent = await request(app).post('/api/v1/invites').set(authHeader(token)).send(body);
    expect(cancelledEvent.status).toBe(409);
    expect(cancelledEvent.body.code).toBe('EVENT_CANCELLED');

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hiddenAt: NOW }));
    const hiddenEvent = await request(app).post('/api/v1/invites').set(authHeader(token)).send(body);
    expect(hiddenEvent.status).toBe(404);
    expect(hiddenEvent.body.code).toBe('EVENT_NOT_FOUND');

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ startsAt: new Date(Date.now() - 1000) }));
    const startedEvent = await request(app).post('/api/v1/invites').set(authHeader(token)).send(body);
    expect(startedEvent.status).toBe(409);
    expect(startedEvent.body.code).toBe('EVENT_STARTED');

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u9', attendees: [] }));
    const notAttendee = await request(app).post('/api/v1/invites').set(authHeader(token)).send(body);
    expect(notAttendee.status).toBe(403);
    expect(notAttendee.body.code).toBe('INVITE_NOT_ATTENDEE');
  });

  it('rejects an existing pending invitation between the pair', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.count.mockResolvedValue(0);
    prismaMock.invite.findFirst.mockResolvedValue({ id: 'i9' });
    const res = await request(app).post('/api/v1/invites').set(authHeader(token)).send({ recipientId: 'u2', type: 'PLAN' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INVITE_ALREADY_PENDING');
  });

  it('sends a plan invitation, emits frames and queues mail', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.count.mockResolvedValue(0);
    prismaMock.invite.findFirst.mockResolvedValue(null);
    prismaMock.invite.create.mockResolvedValue(invite({ id: 'i5' }));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'INVITE_RECEIVED', data: '{}', createdAt: NOW });

    const res = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'PLAN', planType: 'Fika', planWhen: 'Friday', planLocation: 'Cafe', planNote: 'Hi' });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('PENDING');
    expect(prismaMock.invite.create.mock.calls[0][0].data).toMatchObject({ senderId: 'u1', recipientId: 'u2', status: 'PENDING' });
    expect(ioMock.emit).toHaveBeenCalledWith('invite_received', expect.any(Object));
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalled();
  });

  it('sends an event invitation and returns the redacted event title', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.count.mockResolvedValue(1);
    prismaMock.invite.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', attendees: [{ userId: 'u1' }] }));
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ title: 'Fresh title', hostId: 'u1' }));
    prismaMock.invite.create.mockResolvedValue(invite({ id: 'i6', type: 'EVENT', eventId: 'e1', event: event({ id: 'e1' }) }));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'INVITE_RECEIVED', data: '{}', createdAt: NOW });
    prismaMock.event.count.mockResolvedValue(1);

    const res = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'EVENT', eventId: 'e1' });
    expect(res.status).toBe(201);
    expect(res.body.data.event.title).toBe('Fresh title');
  });

  it('maps a raced event hide to 404 and a unique race to 409', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.count.mockResolvedValue(0);
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', attendees: [{ userId: 'u1' }] }));
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    const gone = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'EVENT', eventId: 'e1' });
    expect(gone.status).toBe(404);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', attendees: [{ userId: 'u1' }] }));
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1' }));
    prismaMock.invite.findFirst.mockResolvedValue(null);
    prismaMock.invite.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    const duplicate = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'EVENT', eventId: 'e1' });
    expect(duplicate.status).toBe(409);
  });

  it('suppresses frames and mail when the event disappears after commit', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.count.mockResolvedValue(0);
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1', attendees: [{ userId: 'u1' }] }));
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1' }));
    prismaMock.invite.findFirst.mockResolvedValue(null);
    prismaMock.invite.create.mockResolvedValue(invite({ id: 'i7', type: 'EVENT', eventId: 'e1', event: event({ id: 'e1' }) }));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'INVITE_RECEIVED', data: '{}', createdAt: NOW });
    prismaMock.event.count.mockResolvedValue(0);
    const res = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'EVENT', eventId: 'e1' });
    expect(res.status).toBe(201);
    expect(ioMock.emit).not.toHaveBeenCalledWith('invite_received', expect.any(Object));
    expect(prismaMock.emailOutbox.createMany).not.toHaveBeenCalled();
  });

  it('keeps the invitation successful when mail queueing fails', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.count.mockResolvedValue(0);
    prismaMock.invite.findFirst.mockResolvedValue(null);
    prismaMock.invite.create.mockResolvedValue(invite({ id: 'i8' }));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'INVITE_RECEIVED', data: '{}', createdAt: NOW });
    prismaMock.emailOutbox.createMany.mockRejectedValueOnce(new Error('outbox down'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'PLAN' });
    expect(res.status).toBe(201);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('guards invitation acceptance by existence, ownership, blocks and lifecycle', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token))).status).toBe(404);

    prismaMock.invite.findUnique.mockResolvedValueOnce(invite({ recipientId: 'u9' }));
    expect((await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token))).status).toBe(403);

    prismaMock.invite.findUnique.mockResolvedValue(invite({ recipientId: 'u2' }));
    prismaMock.block.findFirst.mockResolvedValueOnce({ id: 'b1' });
    expect((await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token))).status).toBe(403);

    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.findUnique.mockResolvedValueOnce(invite({ recipientId: 'u2', event: event({ hiddenAt: NOW }) }));
    expect((await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token))).status).toBe(409);

    prismaMock.invite.findUnique.mockResolvedValueOnce(invite({ recipientId: 'u2', event: event({ cancelledAt: NOW }) }));
    expect((await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token))).status).toBe(409);

    prismaMock.invite.findUnique.mockResolvedValueOnce(invite({ recipientId: 'u2', event: event({ startsAt: new Date(Date.now() - 1000) }) }));
    expect((await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token))).status).toBe(409);

    prismaMock.invite.findUnique.mockResolvedValueOnce(invite({ recipientId: 'u2', status: 'DECLINED' }));
    expect((await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token))).status).toBe(409);
  });

  it('stops a block that commits after the invite precheck in either flow', async () => {
    const senderToken = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u2', email: 'u2@example.test' }));
    prismaMock.invite.findFirst.mockResolvedValue(null);
    prismaMock.block.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'b1' });
    const send = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(senderToken))
      .send({ recipientId: 'u2', type: 'PLAN', planType: 'Fika' });
    expect(send.status).toBe(403);
    expect(send.body.code).toBe('RECIPIENT_BLOCKED');
    expect(prismaMock.invite.create).not.toHaveBeenCalled();

    const recipientToken = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(invite({ recipientId: 'u2' }));
    prismaMock.block.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'b1' });
    const accept = await request(app)
      .patch('/api/v1/invites/i1/accept')
      .set(authHeader(recipientToken));
    expect(accept.status).toBe(403);
    expect(accept.body.code).toBe('INVITATION_BLOCKED');
    expect(prismaMock.chatConversation.upsert).not.toHaveBeenCalled();

    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        recipientId: 'u2',
        type: 'EVENT',
        eventId: 'e1',
        event: event({ hostId: 'u1', joinPolicy: 'OPEN' }),
      })
    );
    prismaMock.block.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'b1' });
    const acceptEvent = await request(app)
      .patch('/api/v1/invites/i1/accept')
      .set(authHeader(recipientToken));
    expect(acceptEvent.status).toBe(403);
    expect(acceptEvent.body.code).toBe('EVENT_BLOCKED_ATTENDEE');
    expect(prismaMock.invite.updateMany).not.toHaveBeenCalled();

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
      .mockResolvedValueOnce({ id: 'b1' });
    const replayEvent = await request(app)
      .patch('/api/v1/invites/i1/accept')
      .set(authHeader(recipientToken));
    expect(replayEvent.status).toBe(403);
    expect(replayEvent.body.code).toBe('EVENT_BLOCKED_ATTENDEE');
    expect(prismaMock.chatConversation.findUnique).not.toHaveBeenCalled();

    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', status: 'ACCEPTED', type: 'PLAN', event: null })
    );
    prismaMock.block.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'b1' });
    const replayPlan = await request(app)
      .patch('/api/v1/invites/i1/accept')
      .set(authHeader(recipientToken));
    expect(replayPlan.status).toBe(403);
    expect(replayPlan.body.code).toBe('INVITATION_BLOCKED');
    expect(prismaMock.chatConversation.findUnique).not.toHaveBeenCalled();
  });

  it('replays an already accepted event invitation idempotently', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', status: 'ACCEPTED', event: event() })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique.mockResolvedValueOnce({ hiddenAt: null });
    prismaMock.chatConversation.findUnique.mockResolvedValue({ id: 'c1' });
    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/already accepted/);
    expect(res.body.data.conversationId).toBe('c1');
    expect(prismaMock.invite.updateMany).not.toHaveBeenCalled();
  });

  it('rejects an accepted invitation whose event became hidden', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', status: 'ACCEPTED', event: event() })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(409);
  });

  it('accepts an event invitation and creates the chat, attendee and notice', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', type: 'EVENT', eventId: 'e1', event: event({ hostId: 'u1', joinPolicy: 'OPEN' }) })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique
      .mockResolvedValueOnce({ hostId: 'u1', hiddenAt: null, cancelledAt: null, startsAt: new Date(Date.now() + 60_000), joinPolicy: 'OPEN', spotsLeft: 5 })
      .mockResolvedValueOnce({ hostId: 'u1', joinPolicy: 'OPEN' });
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.invite.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.chatConversation.upsert.mockResolvedValue({ id: 'c1' });
    prismaMock.message.count.mockResolvedValue(0);
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'INVITE_ACCEPTED', data: '{}', createdAt: NOW });
    prismaMock.event.count.mockResolvedValue(1);
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u1', email: 'u1@example.test', locale: 'en' }));

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.conversationId).toBe('c1');
    expect(prismaMock.eventAttendee.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ eventId: 'e1', userId: 'u2', status: 'APPROVED' }),
    });
    expect(prismaMock.attendanceRecord.create).toHaveBeenCalledWith({
      data: { eventId: 'e1', userId: 'u2', kind: 'JOINED', actor: 'MEMBER', leadMinutes: null },
    });
    expect(prismaMock.message.createMany).toHaveBeenCalled();
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalled();
  });

  it('records a join when accepting an invite upgrades a pending request', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', type: 'EVENT', eventId: 'e1', event: event({ hostId: 'u1', joinPolicy: 'OPEN' }) })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique
      .mockResolvedValueOnce({ hostId: 'u1', hiddenAt: null, cancelledAt: null, startsAt: new Date(Date.now() + 60_000), joinPolicy: 'OPEN', spotsLeft: 5 })
      .mockResolvedValueOnce({ hostId: 'u1', joinPolicy: 'OPEN' });
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.invite.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.eventAttendee.findUnique.mockResolvedValue({ status: 'PENDING' });
    prismaMock.eventAttendee.update.mockResolvedValue({});
    prismaMock.chatConversation.upsert.mockResolvedValue({ id: 'c1' });
    prismaMock.message.count.mockResolvedValue(0);
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'INVITE_ACCEPTED', data: '{}', createdAt: NOW });
    prismaMock.event.count.mockResolvedValue(1);
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u1', email: 'u1@example.test', locale: 'en' }));

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(prismaMock.eventAttendee.update).toHaveBeenCalled();
    expect(prismaMock.attendanceRecord.create).toHaveBeenCalledWith({
      data: { eventId: 'e1', userId: 'u2', kind: 'JOINED', actor: 'MEMBER', leadMinutes: null },
    });
  });

  it('maps full, decided, unavailable and non-event acceptance outcomes', async () => {
    const token = loginAs('u2');
    prismaMock.block.findFirst.mockResolvedValue(null);

    prismaMock.invite.findUnique.mockResolvedValueOnce(pendingEventInvite());
    prismaMock.event.findUnique.mockResolvedValueOnce({ hostId: 'u1', hiddenAt: null, cancelledAt: null, startsAt: new Date(Date.now() + 60_000), joinPolicy: 'OPEN', spotsLeft: 1 });
    prismaMock.eventAttendee.count.mockResolvedValueOnce(1);
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
    const full = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(full.status).toBe(409);
    expect(full.body.code).toBe('EVENT_FULL');

    prismaMock.invite.findUnique.mockResolvedValueOnce(pendingEventInvite());
    prismaMock.event.findUnique.mockResolvedValueOnce({ hostId: 'u1', hiddenAt: null, cancelledAt: null, startsAt: new Date(Date.now() + 60_000), joinPolicy: 'OPEN', spotsLeft: 5 });
    prismaMock.invite.updateMany.mockResolvedValueOnce({ count: 0 });
    const decided = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(decided.status).toBe(409);

    prismaMock.invite.findUnique.mockResolvedValueOnce(pendingEventInvite());
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    const unavailable = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(unavailable.status).toBe(409);

    prismaMock.invite.findUnique.mockResolvedValueOnce(invite({ recipientId: 'u2', type: 'PLAN', event: null }));
    prismaMock.invite.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.chatConversation.upsert.mockResolvedValueOnce({ id: 'c2' });
    prismaMock.message.count.mockResolvedValueOnce(1);
    prismaMock.notification.create.mockResolvedValueOnce({ id: 'n2', type: 'INVITE_ACCEPTED', data: '{}', createdAt: NOW });
    const plan = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(plan.status).toBe(200);
    expect(plan.body.data.conversationId).toBe('c2');
    expect(prismaMock.message.createMany).not.toHaveBeenCalled();
  });

  it('leaves a pending attendee awaiting approval and updates a pending row', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', type: 'EVENT', eventId: 'e1', event: event({ hostId: 'u1', joinPolicy: 'APPROVAL' }) })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique
      .mockResolvedValueOnce({ hostId: 'u1', hiddenAt: null, cancelledAt: null, startsAt: new Date(Date.now() + 60_000), joinPolicy: 'APPROVAL', spotsLeft: 5 })
      .mockResolvedValueOnce({ hostId: 'u1', joinPolicy: 'APPROVAL' });
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.invite.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ status: 'PENDING' });
    prismaMock.chatConversation.upsert.mockResolvedValue({ id: 'c1' });
    prismaMock.message.count.mockResolvedValue(1);
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'INVITE_ACCEPTED', data: '{}', createdAt: NOW });
    prismaMock.event.count.mockResolvedValue(1);
    prismaMock.user.findUnique.mockResolvedValue(null);
    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(prismaMock.eventAttendee.update).toHaveBeenCalled();
  });

  it('queues a bare plan invitation in the fallback language', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient({ locale: 'zz' }));
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.count.mockResolvedValue(0);
    prismaMock.invite.findFirst.mockResolvedValue(null);
    prismaMock.invite.create.mockResolvedValue(
      invite({ id: 'i10', planType: null, planWhen: null, planLocation: null, planNote: null })
    );
    prismaMock.notification.create.mockResolvedValue({
      id: 'n1', type: 'INVITE_RECEIVED', data: '{}', createdAt: NOW,
    });

    const res = await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'PLAN' });
    expect(res.status).toBe(201);
    const notice = JSON.parse(prismaMock.notification.create.mock.calls[0][0].data.data);
    expect(Object.hasOwn(notice, 'planType')).toBe(true);
    expect(notice.planType).toBeNull();
    expect(ioMock.emit).toHaveBeenCalledWith(
      'invite_received',
      expect.objectContaining({ planType: null })
    );
    const queued = prismaMock.emailOutbox.createMany.mock.calls[0][0].data[0];
    expect(queued.locale).toBe('fa');
    expect(queued.dedupeKey).toBe('invite-received:i10');
    expect(queued.subject).toBe(inviteEmail('fa', 'Member One', 'PLAN', '').subject);
  });

  it('accepts a bare event invite with a fallback title and greeting', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', type: 'EVENT', eventId: null, event: null, planNote: null, planType: null })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockAcceptSettlement({ messageCount: 0 });
    prismaMock.message.createMany.mockResolvedValue({ count: 1 });

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.contextTitle).toBe('🎉 رویداد');
    expect(prismaMock.message.createMany.mock.calls[0][0].data[0].text).toBe(
      'سلام! خوشحالم دعوتم رو قبول کردی.'
    );
  });

  it('accepts a bare plan invite with the fallback greeting', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        recipientId: 'u2', type: 'PLAN', event: null,
        planType: null, planWhen: null, planLocation: null, planNote: null,
      })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockAcceptSettlement({ messageCount: 0, conversationId: 'c2' });
    prismaMock.message.createMany.mockResolvedValue({ count: 1 });

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.contextTitle).toMatch(/^☕ Fika/);
    expect(prismaMock.message.createMany.mock.calls[0][0].data[0].text).toBe(
      'سلام! خوشحالم برنامه فیکا رو قبول کردی.'
    );
  });

  it('keeps a Swedish bare-plan title and greeting free of English fallbacks', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        recipientId: 'u2', type: 'PLAN', event: null,
        planType: null, planWhen: null, planLocation: null, planNote: null,
        sender: participant({ id: 'u1', name: 'Member One', locale: 'sv' }),
      })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockAcceptSettlement({ messageCount: 0, conversationId: 'c4' });
    prismaMock.message.createMany.mockResolvedValue({ count: 1 });

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    // A missing location is omitted, never rendered as "Location not specified".
    expect(res.body.data.contextTitle).toBe('☕ Fika');
    expect(prismaMock.message.createMany.mock.calls[0][0].data[0].text).toBe(
      'Hej! Vad kul att du tackade ja till fikan.'
    );
  });

  it('uses the sender locale for an event fallback title', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        recipientId: 'u2', type: 'EVENT', eventId: null, event: null,
        planNote: null,
        sender: participant({ id: 'u1', name: 'Member One', locale: 'sv' }),
      })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockAcceptSettlement({ messageCount: 0, conversationId: 'c5' });
    prismaMock.message.createMany.mockResolvedValue({ count: 1 });

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.contextTitle).toBe('🎉 Evenemang');
  });

  it('writes the fallback greeting in the sender locale', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        recipientId: 'u2', type: 'PLAN', event: null,
        planType: null, planWhen: null, planLocation: null, planNote: null,
        sender: participant({ id: 'u1', name: 'Member One', locale: 'sv' }),
      })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockAcceptSettlement({ messageCount: 0, conversationId: 'c3' });
    prismaMock.message.createMany.mockResolvedValue({ count: 1 });

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(prismaMock.message.createMany.mock.calls[0][0].data[0].text).toBe(
      'Hej! Vad kul att du tackade ja till fikan.'
    );
  });

  it('lets an already-approved attendee re-accept a full event', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', type: 'EVENT', eventId: 'e1', event: event({ hostId: 'u1', joinPolicy: 'OPEN' }) })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockEventAcceptance({ spotsLeft: 1 });
    prismaMock.eventAttendee.count.mockResolvedValue(1);
    prismaMock.eventAttendee.findUnique
      .mockResolvedValueOnce({ status: 'APPROVED' })
      .mockResolvedValueOnce({ status: 'APPROVED' });
    mockAcceptSettlement();

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(prismaMock.eventAttendee.create).not.toHaveBeenCalled();
    expect(prismaMock.eventAttendee.update).not.toHaveBeenCalled();
  });

  it('auto-approves an existing pending attendee when the event is open', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', type: 'EVENT', eventId: 'e1', event: event({ hostId: 'u1', joinPolicy: 'OPEN' }) })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockEventAcceptance();
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValue({ status: 'PENDING' });
    mockAcceptSettlement();

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(prismaMock.eventAttendee.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: 'APPROVED', decidedAt: expect.any(Date) },
      })
    );
  });

  it('re-approves a rejected attendee when the host invites them again', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        senderId: 'u1',
        recipientId: 'u2',
        type: 'EVENT',
        eventId: 'e1',
        event: event({ hostId: 'u1', joinPolicy: 'APPROVAL' }),
      })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockEventAcceptance({ joinPolicy: 'APPROVAL' });
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValue({ status: 'REJECTED' });
    mockAcceptSettlement();

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(prismaMock.eventAttendee.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          status: 'APPROVED',
          decidedAt: expect.any(Date),
          decisionReason: null,
        },
      })
    );
  });

  it('leaves a non-host pending attendee awaiting approval with no decision time', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({
        senderId: 'u9', recipientId: 'u2', type: 'EVENT', eventId: 'e1',
        event: event({ hostId: 'u1', joinPolicy: 'APPROVAL' }),
      })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockEventAcceptance({ joinPolicy: 'APPROVAL' });
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValue({ status: 'PENDING' });
    mockAcceptSettlement();

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(prismaMock.eventAttendee.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: 'PENDING', decidedAt: null },
      })
    );
  });

  it('skips the acceptance frame and mail when the event disappears after commit', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', type: 'EVENT', eventId: 'e1', event: event({ hostId: 'u1', joinPolicy: 'OPEN' }) })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockEventAcceptance();
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    mockAcceptSettlement({ eventCount: 0 });

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(prismaMock.emailOutbox.createMany).not.toHaveBeenCalled();
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    expect(ioMock.emit).not.toHaveBeenCalledWith('notification', expect.anything());
    expect(ioMock.emit).toHaveBeenCalledWith('invite_accepted', expect.anything());
  });

  it('accepts without a socket server attached', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', type: 'PLAN', event: null })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    mockAcceptSettlement({ conversationId: 'c9' });

    const original = (ioMock as any).io;
    (ioMock as any).io = undefined;
    try {
      const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
      expect(res.status).toBe(200);
    } finally {
      (ioMock as any).io = original;
    }
    expect(ioMock.emit).not.toHaveBeenCalled();
  });

  it('maps inbox and send failures to the error envelope', async () => {
    const token = loginAs();
    prismaMock.invite.findMany.mockRejectedValueOnce(new Error('inbox down'));
    expect((await request(app).get('/api/v1/invites').set(authHeader(token))).status).toBe(500);

    prismaMock.user.findUnique.mockResolvedValue(inviteRecipient());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.invite.count.mockResolvedValue(0);
    prismaMock.invite.findFirst.mockResolvedValue(null);
    prismaMock.invite.create.mockRejectedValueOnce(new Error('invite down'));
    expect((await request(app)
      .post('/api/v1/invites')
      .set(authHeader(token))
      .send({ recipientId: 'u2', type: 'PLAN' })).status).toBe(500);
  });

  it('reuses or creates the canonical conversation for an accepted invite', async () => {
    const token = loginAs('u2');
    prismaMock.block.findFirst.mockResolvedValue(null);

    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', status: 'ACCEPTED', event: event() })
    );
    prismaMock.event.findUnique.mockResolvedValueOnce({ hiddenAt: null });
    prismaMock.chatConversation.findUnique.mockResolvedValueOnce(null);
    prismaMock.chatConversation.create.mockResolvedValueOnce({ id: 'c9' });
    const created = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(created.status).toBe(200);
    expect(created.body.data.conversationId).toBe('c9');

    prismaMock.invite.findUnique.mockResolvedValueOnce(
      invite({ recipientId: 'u2', status: 'ACCEPTED', event: event() })
    );
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    const unavailable = await request(app)
      .patch('/api/v1/invites/i1/accept')
      .set(authHeader(token));
    expect(unavailable.status).toBe(409);

    prismaMock.invite.findUnique.mockResolvedValueOnce(
      invite({ recipientId: 'u2', status: 'ACCEPTED', type: 'PLAN', event: null })
    );
    prismaMock.chatConversation.findUnique.mockResolvedValueOnce(null);
    prismaMock.chatConversation.create.mockResolvedValueOnce({ id: 'c8' });
    const plan = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(plan.status).toBe(200);
    expect(plan.body.data.conversationId).toBe('c8');
  });

  it('keeps an accepted event successful when its notice mail cannot be queued', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockResolvedValue(
      invite({ recipientId: 'u2', type: 'EVENT', eventId: 'e1', event: event({ hostId: 'u1' }) })
    );
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.event.findUnique
      .mockResolvedValueOnce({ hostId: 'u1', hiddenAt: null, cancelledAt: null, startsAt: new Date(Date.now() + 60_000), joinPolicy: 'OPEN', spotsLeft: 5 })
      .mockResolvedValueOnce({ hostId: 'u1', joinPolicy: 'OPEN' });
    prismaMock.eventAttendee.count.mockResolvedValue(0);
    prismaMock.invite.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.chatConversation.upsert.mockResolvedValue({ id: 'c1' });
    prismaMock.message.count.mockResolvedValue(0);
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'INVITE_ACCEPTED', data: '{}', createdAt: NOW });
    prismaMock.event.count.mockResolvedValue(1);
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u1', email: 'u1@example.test', locale: 'en' }));
    prismaMock.emailOutbox.createMany.mockRejectedValueOnce(new Error('outbox down'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.conversationId).toBe('c1');
    expect(consoleError).toHaveBeenCalledWith(
      '[invites] could not queue acceptance mail:',
      'outbox down'
    );
    consoleError.mockRestore();
  });

  it('maps an accept query failure to the error envelope', async () => {
    const token = loginAs('u2');
    prismaMock.invite.findUnique.mockRejectedValueOnce(new Error('accept down'));
    expect((await request(app).patch('/api/v1/invites/i1/accept').set(authHeader(token))).status).toBe(500);
  });

  it('declines pending invitations and maps missing or decided rows', async () => {
    const token = loginAs('u2');
    prismaMock.invite.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.invite.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).patch('/api/v1/invites/i1/decline').set(authHeader(token))).status).toBe(404);

    prismaMock.invite.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.invite.findUnique.mockResolvedValueOnce({ recipientId: 'u9', status: 'PENDING' });
    expect((await request(app).patch('/api/v1/invites/i1/decline').set(authHeader(token))).status).toBe(404);

    prismaMock.invite.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.invite.findUnique.mockResolvedValueOnce({ recipientId: 'u2', status: 'ACCEPTED' });
    const decided = await request(app).patch('/api/v1/invites/i1/decline').set(authHeader(token));
    expect(decided.status).toBe(409);
    expect(decided.body.message).toMatch(/ACCEPTED/);

    prismaMock.invite.updateMany.mockResolvedValueOnce({ count: 1 });
    const ok = await request(app).patch('/api/v1/invites/i1/decline').set(authHeader(token));
    expect(ok.status).toBe(200);

    prismaMock.invite.updateMany.mockRejectedValueOnce(new Error('decline down'));
    expect((await request(app).patch('/api/v1/invites/i1/decline').set(authHeader(token))).status).toBe(500);
  });

  it('marks a cancelled event invitation and redacts its cancellation copy', async () => {
    const token = loginAs();
    prismaMock.block.findMany.mockResolvedValue([]);
    const secret = 'Hemliggatan 12';
    prismaMock.invite.findMany.mockResolvedValue([
      invite({
        event: event({
          cancelledAt: NOW,
          cancelledReason: `Rain at ${secret}`,
          privateVenue: secret,
        }),
      }),
    ]);
    const res = await request(app).get('/api/v1/invites').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data[0].event).toMatchObject({
      cancelledAt: NOW.toISOString(),
      cancelledReason: 'Rain at [private]',
    });
  });
});
