import { beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  enqueueEmail: vi.fn(),
  kickEmailOutbox: vi.fn(),
  getSocketIO: vi.fn(),
  invalidatePublicCache: vi.fn(),
}));

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));
vi.mock('../../src/modules/chat/chat.gateway', () => ({
  getSocketIO: boundary.getSocketIO,
}));
vi.mock('../../src/services/emailOutbox', () => ({
  enqueueEmail: boundary.enqueueEmail,
  kickEmailOutbox: boundary.kickEmailOutbox,
}));
vi.mock('../../src/middlewares/publicCache', () => ({
  invalidatePublicCache: boundary.invalidatePublicCache,
}));

import {
  finishEventHidden,
  finishSuspension,
  hideEventInTransaction,
  hideMessageInTransaction,
  recordModerationAction,
  restoreEvent,
  suspendUserInTransaction,
} from '../../src/services/moderation';
import { resetServiceDb, serviceDb } from './support/db';

beforeEach(() => {
  resetServiceDb();
  boundary.enqueueEmail.mockReset();
  boundary.kickEmailOutbox.mockReset();
  boundary.getSocketIO.mockReset().mockReturnValue(null);
  boundary.invalidatePublicCache.mockReset().mockResolvedValue(undefined);
  serviceDb.user.findUnique.mockResolvedValue({ deletedAt: null });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const suspendedUser = {
  id: 'u1',
  email: 'u1@example.test',
  locale: 'sv',
  until: new Date('2027-01-01T00:00:00Z'),
  suspendedAt: new Date('2026-12-01T00:00:00Z'),
};

describe('finishSuspension', () => {
  it('drains the transactional notice and disconnects sockets', async () => {
    const disconnectSockets = vi.fn();
    const inRoom = vi.fn().mockReturnValue({ disconnectSockets });
    boundary.getSocketIO.mockReturnValue({ in: inRoom });

    await finishSuspension(suspendedUser);

    expect(boundary.kickEmailOutbox).toHaveBeenCalledTimes(1);
    expect(inRoom).toHaveBeenCalledWith('u1');
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });

  it('logs a socket adapter failure after kicking the outbox', async () => {
    boundary.getSocketIO.mockReturnValue({
      in: () => ({
        disconnectSockets: () => {
          throw new Error('socket down');
        },
      }),
    });

    await finishSuspension(suspendedUser);

    expect(boundary.kickEmailOutbox).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      '[moderation] could not disconnect suspended sockets:',
      'socket down'
    );
  });
});

describe('suspendUserInTransaction', () => {
  const input = { moderatorId: 'm1', userId: 'u1', days: 3, reason: ' abuse ' };

  function arrangeUser(overrides: Record<string, unknown> = {}) {
    serviceDb.user.findUnique.mockResolvedValueOnce({
      id: 'u1',
      email: 'u1@example.test',
      locale: 'sv',
      deletedAt: null,
      ...overrides,
    });
    serviceDb.session.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.user.update.mockResolvedValue({});
    serviceDb.moderationAction.create.mockResolvedValue({ id: 'a1' });
  }

  it('queues the notice in the transaction with the member language', async () => {
    arrangeUser();
    boundary.enqueueEmail.mockResolvedValue(true);

    const result = await suspendUserInTransaction(serviceDb, input);

    expect(result).toMatchObject({ id: 'u1', email: 'u1@example.test' });
    expect(boundary.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('&lang=sv'),
        locale: 'sv',
        kind: 'account_suspended',
        userId: 'u1',
      }),
      { client: serviceDb }
    );
    expect(serviceDb.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ suspensionReason: 'abuse' }) })
    );
  });

  it('skips mail without an address and falls back to Persian for an unknown locale', async () => {
    arrangeUser({ email: null });
    await suspendUserInTransaction(serviceDb, input);
    expect(boundary.enqueueEmail).not.toHaveBeenCalled();

    arrangeUser({ locale: null });
    boundary.enqueueEmail.mockResolvedValue(true);
    await suspendUserInTransaction(serviceDb, input);
    expect(boundary.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ locale: 'fa' }),
      { client: serviceDb }
    );
  });

  it('refuses a deleted or missing account without queueing mail', async () => {
    arrangeUser({ deletedAt: new Date() });
    await expect(suspendUserInTransaction(serviceDb, input)).resolves.toBeNull();
    serviceDb.user.findUnique.mockResolvedValueOnce(null);
    await expect(suspendUserInTransaction(serviceDb, input)).resolves.toBeNull();
    expect(boundary.enqueueEmail).not.toHaveBeenCalled();
  });
});

describe('moderation visibility and audit', () => {
  it('writes a moderation action without a transaction', async () => {
    serviceDb.moderationAction.create.mockResolvedValue({ id: 'a1' });

    await recordModerationAction({
      moderatorId: 'm1',
      action: 'MESSAGE_HIDDEN',
      targetType: 'MESSAGE',
      targetId: 'm1',
      reason: '  spam  ',
    });

    expect(serviceDb.moderationAction.create).toHaveBeenCalledTimes(1);
    expect(serviceDb.moderationAction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ reason: 'spam' }),
      })
    );
  });

  it('invalidates the cache even when no socket server is attached', async () => {
    await finishEventHidden('e1');

    expect(boundary.getSocketIO).toHaveBeenCalledTimes(1);
    expect(boundary.invalidatePublicCache).toHaveBeenCalledTimes(1);
  });

  it('audits an already-hidden message without rewriting it', async () => {
    const hiddenAt = new Date('2026-12-01T00:00:00Z');
    serviceDb.message.findUnique.mockResolvedValueOnce({
      id: 'm1',
      hiddenAt,
      conversationId: 'c1',
    });
    serviceDb.moderationAction.create.mockResolvedValue({ id: 'a1' });

    const result = await hideMessageInTransaction(serviceDb, {
      moderatorId: 'm1',
      messageId: 'm1',
      reason: 'already handled',
    });

    expect(result).toEqual({ id: 'm1', conversationId: 'c1', hiddenAt });
    expect(serviceDb.message.update).not.toHaveBeenCalled();
    expect(serviceDb.moderationAction.create).toHaveBeenCalledTimes(1);
  });

  it('stores a null reason when hiding a visible message without one', async () => {
    serviceDb.message.findUnique.mockResolvedValueOnce({
      id: 'm1',
      hiddenAt: null,
      conversationId: 'c1',
    });
    serviceDb.message.update.mockResolvedValue({});
    serviceDb.moderationAction.create.mockResolvedValue({ id: 'a1' });

    await hideMessageInTransaction(serviceDb, {
      moderatorId: 'm1',
      messageId: 'm1',
    });

    expect(serviceDb.message.update).toHaveBeenCalledWith({
      where: { id: 'm1' },
      data: { hiddenAt: expect.any(Date), hiddenReason: null },
    });
  });

  it('audits an already-hidden event without hiding it again', async () => {
    serviceDb.event.findUnique
      .mockResolvedValueOnce({ id: 'e1' })
      .mockResolvedValueOnce({ hiddenAt: new Date(), invites: [] });
    serviceDb.notification.deleteMany.mockResolvedValue({ count: 0 });
    serviceDb.chatConversation.updateMany.mockResolvedValue({ count: 0 });
    serviceDb.emailOutbox.deleteMany.mockResolvedValue({ count: 0 });
    serviceDb.moderationAction.create.mockResolvedValue({ id: 'a1' });

    const result = await hideEventInTransaction(serviceDb, {
      moderatorId: 'm1',
      eventId: 'e1',
    });

    expect(result).toEqual({ id: 'e1' });
    expect(serviceDb.event.update).not.toHaveBeenCalled();
    expect(serviceDb.message.updateMany).not.toHaveBeenCalled();
    expect(serviceDb.moderationAction.create).toHaveBeenCalledTimes(1);
  });

  it('restores the title context only for an event that was hidden', async () => {
    serviceDb.event.findUnique.mockResolvedValueOnce({
      id: 'e1',
      title: 'Picnic',
      privateVenue: null,
      privateVenueHistory: null,
      hiddenAt: new Date(),
      host: { deletedAt: null },
    });
    serviceDb.event.update.mockResolvedValue({});
    serviceDb.chatConversation.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.moderationAction.create.mockResolvedValue({ id: 'a1' });

    const result = await restoreEvent({ moderatorId: 'm1', eventId: 'e1' });

    expect(result).toEqual({ id: 'e1' });
    expect(serviceDb.chatConversation.updateMany).toHaveBeenCalledWith({
      where: { invite: { eventId: 'e1' } },
      data: { contextTitle: 'Picnic' },
    });
    expect(boundary.invalidatePublicCache).toHaveBeenCalledTimes(1);
  });

  it('refuses to restore a hidden event whose host was erased', async () => {
    serviceDb.event.findUnique.mockResolvedValueOnce({
      id: 'e1',
      title: 'Picnic',
      privateVenue: null,
      privateVenueHistory: null,
      hiddenAt: new Date(),
      host: { deletedAt: new Date() },
    });

    const result = await restoreEvent({ moderatorId: 'm1', eventId: 'e1' });

    expect(result).toBeNull();
    expect(serviceDb.event.update).not.toHaveBeenCalled();
    expect(boundary.invalidatePublicCache).not.toHaveBeenCalled();
  });

  it('does not rewrite chat context when restoring a visible event', async () => {
    serviceDb.event.findUnique.mockResolvedValueOnce({
      id: 'e1',
      title: 'Picnic',
      privateVenue: null,
      privateVenueHistory: null,
      hiddenAt: null,
      host: { deletedAt: null },
    });
    serviceDb.event.update.mockResolvedValue({});
    serviceDb.moderationAction.create.mockResolvedValue({ id: 'a1' });

    const result = await restoreEvent({ moderatorId: 'm1', eventId: 'e1' });

    expect(result).toEqual({ id: 'e1' });
    expect(serviceDb.event.update).toHaveBeenCalledTimes(1);
    expect(serviceDb.chatConversation.updateMany).not.toHaveBeenCalled();
    expect(boundary.invalidatePublicCache).toHaveBeenCalledTimes(1);
  });
});
