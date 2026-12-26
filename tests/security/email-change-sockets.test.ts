import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  io: { name: 'io' } as { name: string } | null,
  disconnectSessionSockets: vi.fn(async () => undefined),
  enqueueEmail: vi.fn(),
  alertOps: vi.fn(),
  recordSecurityEvent: vi.fn(),
}));

vi.mock('../../src/modules/chat/chat.gateway', () => ({
  getSocketIO: () => boundary.io,
  disconnectSessionSockets: boundary.disconnectSessionSockets,
}));
vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('../services/support/db')).serviceDb,
}));
vi.mock('../../src/services/emailOutbox', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/emailOutbox')>(
    '../../src/services/emailOutbox'
  );
  return {
    ...actual,
    enqueueEmail: boundary.enqueueEmail,
    alertOps: boundary.alertOps,
  };
});
vi.mock('../../src/services/securityAudit', () => ({
  recordSecurityEvent: boundary.recordSecurityEvent,
}));

import { resetServiceDb, serviceDb } from '../services/support/db';
import { confirmEmailChange } from '../../src/services/emailChange';

const HASHED_OLD = createHash('sha256').update('old-token').digest('hex');

beforeEach(() => {
  resetServiceDb();
  boundary.io = { name: 'io' };
  boundary.disconnectSessionSockets.mockClear();
  boundary.enqueueEmail.mockReset().mockResolvedValue(undefined);
  boundary.alertOps.mockReset().mockResolvedValue(undefined);
  boundary.recordSecurityEvent.mockReset().mockResolvedValue(undefined);
  serviceDb.emailChangeRequest.findFirst.mockResolvedValue({
    id: 'req-1',
    userId: 'u-1',
    oldEmail: 'old@example.test',
    newEmail: 'new@example.test',
    oldTokenHash: HASHED_OLD,
    newTokenHash: 'other',
    oldConfirmedAt: null,
    newConfirmedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    user: { id: 'u-1', locale: 'en' },
  });
  serviceDb.emailChangeRequest.updateMany.mockResolvedValue({ count: 1 });
  serviceDb.emailChangeRequest.deleteMany.mockResolvedValue({ count: 1 });
  serviceDb.emailChangeRequest.findUnique.mockResolvedValue({
    id: 'req-1',
    oldConfirmedAt: new Date(),
    newConfirmedAt: new Date(),
    oldEmail: 'old@example.test',
    newEmail: 'new@example.test',
  });
  serviceDb.user.updateMany.mockResolvedValue({ count: 1 });
  serviceDb.session.updateMany.mockResolvedValue({ count: 2 });
  serviceDb.authToken.updateMany.mockResolvedValue({ count: 1 });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('email-change completion side effects', () => {
  it('invalidates pending reset tokens and closes live sockets', async () => {
    await expect(confirmEmailChange({ token: 'old-token' })).resolves.toEqual({
      outcome: 'changed',
      revoked: 2,
    });

    expect(serviceDb.authToken.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'u-1',
        type: 'PASSWORD_RESET',
        usedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      data: { usedAt: expect.any(Date) },
    });
    expect(boundary.disconnectSessionSockets).toHaveBeenCalledWith(boundary.io, 'u-1', {});
  });

  it('completes the change when no socket server is attached', async () => {
    boundary.io = null;
    await expect(confirmEmailChange({ token: 'old-token' })).resolves.toMatchObject({
      outcome: 'changed',
    });
    expect(boundary.disconnectSessionSockets).not.toHaveBeenCalled();
  });

  it('does not touch reset tokens or sockets while the change is pending', async () => {
    serviceDb.emailChangeRequest.findUnique.mockResolvedValue({
      id: 'req-1',
      oldConfirmedAt: new Date(),
      newConfirmedAt: null,
      oldEmail: 'old@example.test',
      newEmail: 'new@example.test',
    });

    await expect(confirmEmailChange({ token: 'old-token' })).resolves.toEqual({
      outcome: 'pending',
    });
    expect(serviceDb.authToken.updateMany).not.toHaveBeenCalled();
    expect(boundary.disconnectSessionSockets).not.toHaveBeenCalled();
  });
});
