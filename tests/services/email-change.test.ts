import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));

const boundary = vi.hoisted(() => ({
  enqueueEmail: vi.fn(),
  kickEmailOutbox: vi.fn(),
  recordSecurityEvent: vi.fn(),
}));

vi.mock('../../src/services/emailOutbox', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/emailOutbox')>(
    '../../src/services/emailOutbox'
  );
  return {
    ...actual,
    enqueueEmail: boundary.enqueueEmail,
    kickEmailOutbox: boundary.kickEmailOutbox,
  };
});
vi.mock('../../src/services/securityAudit', () => ({
  recordSecurityEvent: boundary.recordSecurityEvent,
}));

import { resetServiceDb, serviceDb } from './support/db';
import {
  confirmEmailChange,
  pruneEmailChangeRequests,
  requestEmailChange,
} from '../../src/services/emailChange';

const HASHED_OLD = createHash('sha256').update('old-token').digest('hex');
const HASHED_NEW = createHash('sha256').update('new-token').digest('hex');

function input(overrides: Record<string, unknown> = {}): any {
  return {
    userId: 'user-1',
    oldEmail: 'old@example.test',
    newEmail: 'new@example.test',
    verifiedPasswordHash: 'hash:correct',
    lang: 'en' as const,
    locale: 'en',
    ip: '127.0.0.1',
    userAgent: 'vitest',
    sessionId: 'session-1',
    ...overrides,
  };
}

function requestRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'req-1',
    userId: 'user-1',
    oldEmail: 'old@example.test',
    newEmail: 'new@example.test',
    oldTokenHash: HASHED_OLD,
    newTokenHash: HASHED_NEW,
    oldConfirmedAt: null,
    newConfirmedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
    user: { id: 'user-1', locale: 'en' },
    ...overrides,
  };
}

beforeEach(() => {
  resetServiceDb();
  boundary.enqueueEmail.mockReset().mockResolvedValue(true);
  boundary.kickEmailOutbox.mockReset();
  boundary.recordSecurityEvent.mockReset().mockResolvedValue(undefined);
  serviceDb.user.findFirst.mockResolvedValue(null);
  serviceDb.user.findUnique.mockResolvedValue({
    email: 'old@example.test',
    password: 'hash:correct',
    deletedAt: null,
  });
  serviceDb.emailChangeRequest.deleteMany.mockResolvedValue({ count: 0 });
  serviceDb.emailChangeRequest.create.mockResolvedValue({ id: 'req-1' });
  serviceDb.emailChangeRequest.findFirst.mockResolvedValue(null);
  serviceDb.emailChangeRequest.findUnique.mockResolvedValue(null);
  serviceDb.user.updateMany.mockResolvedValue({ count: 1 });
  serviceDb.session.updateMany.mockResolvedValue({ count: 0 });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('requestEmailChange', () => {
  it('ignores a request for the current address without touching the database', async () => {
    await expect(requestEmailChange(input({ newEmail: 'OLD@example.test' }))).resolves.toEqual({
      outcome: 'ignored',
    });

    expect(serviceDb.user.findFirst).not.toHaveBeenCalled();
    expect(boundary.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { outcome: 'ignored', reason: 'same_address' } })
    );
  });

  it('ignores a missing old or new address', async () => {
    await expect(requestEmailChange(input({ oldEmail: null }))).resolves.toEqual({
      outcome: 'ignored',
    });
    await expect(requestEmailChange(input({ newEmail: '' }))).resolves.toEqual({
      outcome: 'ignored',
    });
  });

  it('keeps ownership private when another account already owns the address', async () => {
    serviceDb.user.findFirst.mockResolvedValue({ id: 'other-user' });

    await expect(requestEmailChange(input())).resolves.toEqual({ outcome: 'ignored' });
    expect(serviceDb.emailChangeRequest.create).not.toHaveBeenCalled();
    expect(boundary.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { outcome: 'ignored', reason: 'owned' } })
    );
  });

  it('creates a request with hashed one-time tokens and queues both confirmations in its transaction', async () => {
    const events: string[] = [];
    const tx = {
      $queryRaw: vi.fn(async () => [{ locked: true }]),
      user: serviceDb.user,
      emailChangeRequest: serviceDb.emailChangeRequest,
    };
    serviceDb.$transaction.mockImplementation(async (work: (client: unknown) => unknown) => {
      const result = await work(tx);
      events.push('commit');
      return result;
    });
    boundary.kickEmailOutbox.mockImplementation(() => events.push('kick'));

    await expect(requestEmailChange(input())).resolves.toEqual({ outcome: 'created' });

    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(serviceDb.emailChangeRequest.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        OR: expect.arrayContaining([{ userId: 'user-1' }]),
      }),
    });
    const created = serviceDb.emailChangeRequest.create.mock.calls[0][0].data;
    expect(created).toMatchObject({
      userId: 'user-1',
      oldEmail: 'old@example.test',
      newEmail: 'new@example.test',
    });
    expect(created.oldTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(created.newTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(created.oldTokenHash).not.toBe(created.newTokenHash);
    expect(created.expiresAt.getTime()).toBeGreaterThan(Date.now());

    expect(boundary.enqueueEmail).toHaveBeenCalledTimes(2);
    expect(boundary.enqueueEmail).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        to: 'old@example.test',
        kind: 'security_email_change_old',
        dedupeKey: 'email-change-old:req-1',
      }),
      { client: tx }
    );
    expect(boundary.enqueueEmail).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        to: 'new@example.test',
        kind: 'security_email_change_new',
        dedupeKey: 'email-change-new:req-1',
      }),
      { client: tx }
    );
    expect(events).toEqual(['commit', 'kick']);
    expect(boundary.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { outcome: 'created' } })
    );
  });

  it('uses the request language when no separate locale is supplied', async () => {
    await expect(
      requestEmailChange(input({ locale: null, lang: 'sv' }))
    ).resolves.toEqual({ outcome: 'created' });

    expect(boundary.enqueueEmail).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ locale: 'sv' }),
      { client: serviceDb }
    );
    expect(boundary.enqueueEmail).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ locale: 'sv' }),
      { client: serviceDb }
    );
  });

  it('ignores a request when the account was erased or its credentials changed during the check', async () => {
    const states = [
      null,
      { email: 'old@example.test', password: 'hash:correct', deletedAt: new Date() },
      { email: 'other@example.test', password: 'hash:correct', deletedAt: null },
      { email: 'old@example.test', password: 'hash:rotated', deletedAt: null },
    ];
    for (const state of states) {
      serviceDb.user.findUnique.mockResolvedValueOnce(state);
      await expect(requestEmailChange(input())).resolves.toEqual({ outcome: 'ignored' });
    }
    expect(serviceDb.emailChangeRequest.create).not.toHaveBeenCalled();
    expect(boundary.enqueueEmail).not.toHaveBeenCalled();
    expect(boundary.kickEmailOutbox).not.toHaveBeenCalled();
    expect(boundary.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { outcome: 'ignored', reason: 'stale_state' } })
    );
  });

  it('treats a uniqueness race as a generic success-shaped ignore', async () => {
    serviceDb.$transaction.mockRejectedValue({ code: 'P2002' });

    await expect(requestEmailChange(input())).resolves.toEqual({ outcome: 'ignored' });
    expect(boundary.kickEmailOutbox).not.toHaveBeenCalled();
    expect(boundary.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { outcome: 'ignored', reason: 'race' } })
    );
  });

  it('rethrows unrelated transaction failures', async () => {
    const failure = new Error('transaction failed');
    serviceDb.$transaction.mockRejectedValue(failure);

    await expect(requestEmailChange(input())).rejects.toBe(failure);
    expect(boundary.kickEmailOutbox).not.toHaveBeenCalled();
  });

  it('rolls back the request when a confirmation cannot be queued', async () => {
    const failure = new Error('queue down');
    boundary.enqueueEmail.mockRejectedValue(failure);

    await expect(requestEmailChange(input())).rejects.toBe(failure);
    expect(boundary.enqueueEmail).toHaveBeenCalledTimes(1);
    expect(boundary.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'security_email_change_old' }),
      { client: serviceDb }
    );
    expect(boundary.kickEmailOutbox).not.toHaveBeenCalled();
    expect(boundary.recordSecurityEvent).not.toHaveBeenCalled();
  });

  it('does not start the drain when the transaction fails after queueing', async () => {
    const failure = new Error('commit failed');
    serviceDb.$transaction.mockImplementation(async (work: (client: unknown) => unknown) => {
      await work(serviceDb);
      throw failure;
    });

    await expect(requestEmailChange(input())).rejects.toBe(failure);
    expect(boundary.enqueueEmail).toHaveBeenCalledTimes(2);
    expect(boundary.enqueueEmail).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ kind: 'security_email_change_new' }),
      { client: serviceDb }
    );
    expect(boundary.kickEmailOutbox).not.toHaveBeenCalled();
    expect(boundary.recordSecurityEvent).not.toHaveBeenCalled();
  });
});

describe('confirmEmailChange', () => {
  it('rejects an unknown or expired token without revealing which', async () => {
    await expect(confirmEmailChange(input({ token: 'missing-token' }))).resolves.toEqual({
      outcome: 'invalid',
    });
    expect(serviceDb.emailChangeRequest.findFirst).toHaveBeenCalledWith({
      where: {
        OR: expect.arrayContaining([
          { oldTokenHash: expect.any(String) },
          { newTokenHash: expect.any(String) },
        ]),
        expiresAt: { gt: expect.any(Date) },
      },
      include: { user: { select: { id: true, locale: true } } },
    });
    expect(boundary.recordSecurityEvent).not.toHaveBeenCalled();
  });

  it('consumes only the side named by the token and reports pending until both sides', async () => {
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(requestRow());
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(
      requestRow({ oldConfirmedAt: new Date() })
    );

    await expect(confirmEmailChange(input({ token: 'old-token' }))).resolves.toEqual({
      outcome: 'pending',
    });
    expect(serviceDb.emailChangeRequest.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: 'req-1',
        oldTokenHash: expect.any(String),
        oldConfirmedAt: null,
      }),
      data: { oldConfirmedAt: expect.any(Date) },
    });
    expect(boundary.enqueueEmail).not.toHaveBeenCalled();
  });

  it('swaps the address and revokes every active session when both sides are confirmed', async () => {
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(requestRow());
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(
      requestRow({ oldConfirmedAt: new Date(), newConfirmedAt: new Date() })
    );
    serviceDb.emailChangeRequest.deleteMany.mockResolvedValue({ count: 1 });
    serviceDb.user.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.session.updateMany.mockResolvedValue({ count: 3 });

    await expect(confirmEmailChange(input({ token: 'old-token' }))).resolves.toEqual({
      outcome: 'changed',
      revoked: 3,
    });

    expect(serviceDb.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', email: 'old@example.test' },
      data: { email: 'new@example.test', isVerified: true, calendarTokenVersion: { increment: 1 } },
    });
    expect(serviceDb.session.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', revokedAt: null },
      data: {
        revokedAt: expect.any(Date),
        previousTokenHash: null,
        replayTokenUntil: null,
      },
    });
    expect(serviceDb.$queryRaw).toHaveBeenCalled();
    expect(serviceDb.$queryRaw.mock.calls[0][1]).toBe('auth-token:user-1:PASSWORD_RESET');
    expect(serviceDb.authToken.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        type: 'PASSWORD_RESET',
        usedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      data: { usedAt: expect.any(Date) },
    });
    expect(serviceDb.emailOutbox.deleteMany).toHaveBeenCalledWith({
      where: {
        to: { equals: 'old@example.test', mode: 'insensitive' },
        status: { in: ['PENDING', 'SENDING'] },
        kind: { in: ['event_reminder', 'event_updated', 'event_cancelled', 'event_rsvp', 'weekly_digest', 'invite_received', 'invite_accepted'] },
      },
    });
    expect(boundary.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'old@example.test',
        kind: 'security_email_changed',
        dedupeKey: 'email-changed:req-1',
      })
    );
    expect(boundary.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'EMAIL_CHANGED', metadata: { sessionsRevoked: 3 } })
    );
  });

  it('confirms the new-address side with its own token', async () => {
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(requestRow());
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(
      requestRow({ oldConfirmedAt: new Date(), newConfirmedAt: new Date() })
    );
    serviceDb.emailChangeRequest.deleteMany.mockResolvedValue({ count: 1 });
    serviceDb.user.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.session.updateMany.mockResolvedValue({ count: 2 });

    await expect(confirmEmailChange(input({ token: 'new-token' }))).resolves.toEqual({
      outcome: 'changed',
      revoked: 2,
    });
    expect(serviceDb.emailChangeRequest.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: 'req-1',
        newTokenHash: HASHED_NEW,
        newConfirmedAt: null,
      }),
      data: { newConfirmedAt: expect.any(Date) },
    });
  });

  it('turns a vanished request after the side claim into invalid', async () => {
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(requestRow());
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(null);

    await expect(confirmEmailChange(input({ token: 'old-token' }))).resolves.toEqual({
      outcome: 'invalid',
    });
  });

  it('reports conflict when another actor claimed the row first', async () => {
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(requestRow());
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(
      requestRow({ oldConfirmedAt: new Date(), newConfirmedAt: new Date() })
    );
    serviceDb.emailChangeRequest.deleteMany.mockResolvedValue({ count: 0 });

    await expect(confirmEmailChange(input({ token: 'old-token' }))).resolves.toEqual({
      outcome: 'conflict',
    });
  });

  it('reports conflict when the account address changed after the request started', async () => {
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(requestRow());
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(
      requestRow({ oldConfirmedAt: new Date(), newConfirmedAt: new Date() })
    );
    serviceDb.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => {
      const result = await work(serviceDb);
      return result;
    });
    serviceDb.user.updateMany.mockResolvedValue({ count: 0 });

    await expect(confirmEmailChange(input({ token: 'old-token' }))).resolves.toEqual({
      outcome: 'conflict',
    });
    expect(serviceDb.emailChangeRequest.deleteMany).toHaveBeenCalledWith({
      where: { id: 'req-1' },
    });
    expect(boundary.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'EMAIL_CHANGE_CONFLICT' })
    );
  });

  it('treats a lost address update as a stale-request conflict', async () => {
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(requestRow());
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(
      requestRow({ oldConfirmedAt: new Date(), newConfirmedAt: new Date() })
    );
    serviceDb.emailChangeRequest.deleteMany.mockResolvedValue({ count: 1 });
    serviceDb.user.updateMany.mockResolvedValue({ count: 0 });

    await expect(confirmEmailChange(input({ token: 'old-token' }))).resolves.toEqual({
      outcome: 'conflict',
    });
    expect(serviceDb.emailChangeRequest.deleteMany).toHaveBeenCalledWith({
      where: { id: 'req-1' },
    });
    expect(boundary.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'EMAIL_CHANGE_CONFLICT',
        metadata: { reason: 'stale_request' },
      })
    );
    expect(boundary.enqueueEmail).not.toHaveBeenCalled();
  });

  it('cleans up and reports conflict on an address uniqueness race', async () => {
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(requestRow());
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(
      requestRow({ oldConfirmedAt: new Date(), newConfirmedAt: new Date() })
    );
    serviceDb.$transaction.mockRejectedValue({ code: 'P2002' });

    await expect(confirmEmailChange(input({ token: 'old-token' }))).resolves.toEqual({
      outcome: 'conflict',
    });
    expect(serviceDb.emailChangeRequest.deleteMany).toHaveBeenCalledWith({
      where: { id: 'req-1' },
    });
    expect(boundary.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'EMAIL_CHANGE_CONFLICT',
        metadata: { reason: 'address_taken' },
      })
    );
  });

  it('falls back to English for the outcome notice with an unsupported locale', async () => {
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(
      requestRow({ user: { id: 'user-1', locale: 'de' } })
    );
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(
      requestRow({ oldConfirmedAt: new Date(), newConfirmedAt: new Date() })
    );
    serviceDb.emailChangeRequest.deleteMany.mockResolvedValue({ count: 1 });
    serviceDb.user.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.session.updateMany.mockResolvedValue({ count: 1 });

    await expect(confirmEmailChange(input({ token: 'old-token' }))).resolves.toEqual({
      outcome: 'changed',
      revoked: 1,
    });
    expect(boundary.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'old@example.test',
        kind: 'security_email_changed',
        locale: 'en',
      })
    );
  });

  it('rethrows unrelated confirmation transaction failures', async () => {
    const failure = new Error('transaction failed');
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(requestRow());
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(
      requestRow({ oldConfirmedAt: new Date(), newConfirmedAt: new Date() })
    );
    serviceDb.$transaction.mockRejectedValue(failure);

    await expect(confirmEmailChange(input({ token: 'old-token' }))).rejects.toBe(failure);
  });

  it('still completes the change when the outcome notice cannot be queued', async () => {
    boundary.enqueueEmail.mockRejectedValue(new Error('smtp down'));
    serviceDb.emailChangeRequest.findFirst.mockResolvedValue(requestRow());
    serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue(
      requestRow({ oldConfirmedAt: new Date(), newConfirmedAt: new Date() })
    );
    serviceDb.emailChangeRequest.deleteMany.mockResolvedValue({ count: 1 });
    serviceDb.user.updateMany.mockResolvedValue({ count: 1 });
    serviceDb.session.updateMany.mockResolvedValue({ count: 1 });

    await expect(confirmEmailChange(input({ token: 'old-token' }))).resolves.toEqual({
      outcome: 'changed',
      revoked: 1,
    });
    expect(console.error).toHaveBeenCalledWith(
      '[security] email-change notice could not be queued:',
      'smtp down'
    );
  });
});

describe('pruneEmailChangeRequests', () => {
  it('deletes requests older than the grace window and returns the count', async () => {
    serviceDb.emailChangeRequest.deleteMany.mockResolvedValue({ count: 4 });
    await expect(pruneEmailChangeRequests(1_000_000)).resolves.toBe(4);
    expect(serviceDb.emailChangeRequest.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: expect.any(Date) } },
    });
  });
});
