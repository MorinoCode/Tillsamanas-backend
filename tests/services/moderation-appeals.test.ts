import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));

const boundary = vi.hoisted(() => ({
  enqueueEmail: vi.fn(),
  recordModerationAction: vi.fn(),
}));

vi.mock('../../src/services/emailOutbox', () => ({ enqueueEmail: boundary.enqueueEmail }));
vi.mock('../../src/services/moderation', () => ({
  recordModerationAction: boundary.recordModerationAction,
}));

import { config } from '../../src/config';
import { createAppealToken } from '../../src/services/appealTokens';
import { decideAppeal, submitAppeal } from '../../src/services/moderationAppeals';
import { resetServiceDb, serviceDb } from './support/db';

const originalReportEmail = config.reportEmail;
const originalConsoleUrl = config.moderationConsoleUrl;

const SUSPENDED_USER = {
  id: 'user-1',
  name: 'Sam',
  email: 'sam@example.test',
  deletedAt: null,
  suspendedAt: new Date('2026-11-01T00:00:00Z'),
  suspendedUntil: new Date('2027-01-01T00:00:00Z'),
  suspensionReason: 'Harassment',
};

const appealToken = () =>
  createAppealToken(SUSPENDED_USER.id, {
    email: SUSPENDED_USER.email,
    suspendedAt: SUSPENDED_USER.suspendedAt,
  });

function appeal(overrides: Record<string, unknown> = {}) {
  return {
    id: 'appeal-1',
    userId: 'user-1',
    status: 'PENDING',
    createdAt: new Date('2026-11-02T00:00:00Z'),
    user: {
      id: 'user-1',
      email: 'sam@example.test',
      locale: 'fa',
      deletedAt: null,
    },
    ...overrides,
  };
}

beforeEach(() => {
  resetServiceDb();
  boundary.enqueueEmail.mockReset().mockResolvedValue(undefined);
  boundary.recordModerationAction.mockReset().mockResolvedValue(undefined);
  config.reportEmail = 'safety@example.test';
  config.moderationConsoleUrl = 'https://mod.example.test';
  serviceDb.user.findUnique.mockResolvedValue(SUSPENDED_USER);
  serviceDb.moderationAppeal.count.mockResolvedValue(0);
  serviceDb.moderationAppeal.create.mockResolvedValue({
    id: 'appeal-1',
    createdAt: new Date('2026-11-02T00:00:00Z'),
  });
  serviceDb.moderationAppeal.findUnique.mockResolvedValue(appeal());
  serviceDb.moderationAppeal.updateMany.mockResolvedValue({ count: 1 });
  serviceDb.user.updateMany.mockResolvedValue({ count: 1 });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('submitAppeal', () => {
  it('rejects a missing capability without touching the database', async () => {
    await expect(submitAppeal({ token: 'missing', message: 'please' })).resolves.toEqual({
      ok: false,
      code: 'invalid',
    });
    expect(serviceDb.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a deleted member and a member without an active suspension', async () => {
    const token = appealToken();
    serviceDb.user.findUnique.mockResolvedValue(null);
    await expect(submitAppeal({ token, message: 'please' })).resolves.toEqual({
      ok: false,
      code: 'invalid',
    });

    serviceDb.user.findUnique.mockResolvedValue({
      ...SUSPENDED_USER,
      suspendedAt: null,
    });
    await expect(submitAppeal({ token, message: 'please' })).resolves.toEqual({
      ok: false,
      code: 'not_suspended',
    });
  });

  it('rejects a link bound to a previous address or suspension episode', async () => {
    const staleEmail = createAppealToken('user-1', {
      email: 'old@example.test',
      suspendedAt: SUSPENDED_USER.suspendedAt,
    });
    await expect(submitAppeal({ token: staleEmail, message: 'please' })).resolves.toEqual({
      ok: false,
      code: 'invalid',
    });

    serviceDb.user.findUnique.mockResolvedValue({ ...SUSPENDED_USER, email: null });
    await expect(submitAppeal({ token: appealToken(), message: 'please' })).resolves.toEqual({
      ok: false,
      code: 'invalid',
    });

    serviceDb.user.findUnique.mockResolvedValue(SUSPENDED_USER);
    const staleEpisode = createAppealToken('user-1', {
      email: SUSPENDED_USER.email,
      suspendedAt: new Date(SUSPENDED_USER.suspendedAt.getTime() - 60_000),
    });
    await expect(submitAppeal({ token: staleEpisode, message: 'please' })).resolves.toEqual({
      ok: false,
      code: 'invalid',
    });
    expect(serviceDb.moderationAppeal.create).not.toHaveBeenCalled();
  });

  it('enforces the daily and weekly limits inside the transaction', async () => {
    const token = appealToken();
    serviceDb.moderationAppeal.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

    await expect(submitAppeal({ token, message: 'please' })).resolves.toEqual({
      ok: false,
      code: 'rate_limited',
      pending: null,
      reason: 'Harassment',
      until: SUSPENDED_USER.suspendedUntil,
    });
    expect(serviceDb.moderationAppeal.create).not.toHaveBeenCalled();
  });

  it('stores the appeal even when the safety alert cannot be queued', async () => {
    const token = appealToken();
    boundary.enqueueEmail.mockRejectedValue(new Error('queue down'));

    await expect(submitAppeal({ token, message: 'please reconsider' })).resolves.toEqual({
      ok: true,
      id: 'appeal-1',
      createdAt: new Date('2026-11-02T00:00:00Z'),
      reason: 'Harassment',
      until: SUSPENDED_USER.suspendedUntil,
    });
    expect(serviceDb.moderationAppeal.create).toHaveBeenCalledWith({
      data: {
        userId: 'user-1',
        suspensionReason: 'Harassment',
        suspendedUntil: SUSPENDED_USER.suspendedUntil,
        message: 'please reconsider',
      },
      select: { id: true, createdAt: true },
    });
    expect(boundary.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'safety@example.test',
        kind: 'safety_appeal',
        dedupeKey: 'appeal:appeal-1',
      })
    );
    expect(console.error).toHaveBeenCalledWith(
      '[safety] appeal stored but its alert could not be queued:',
      expect.objectContaining({ message: 'queue down' })
    );
  });

  it('stores the appeal without queueing an alert when report email is unset', async () => {
    config.reportEmail = '';
    const token = appealToken();

    await expect(submitAppeal({ token, message: 'please' })).resolves.toEqual({
      ok: true,
      id: 'appeal-1',
      createdAt: new Date('2026-11-02T00:00:00Z'),
      reason: 'Harassment',
      until: SUSPENDED_USER.suspendedUntil,
    });
    expect(serviceDb.moderationAppeal.create).toHaveBeenCalledWith({
      data: {
        userId: 'user-1',
        suspensionReason: 'Harassment',
        suspendedUntil: SUSPENDED_USER.suspendedUntil,
        message: 'please',
      },
      select: { id: true, createdAt: true },
    });
    expect(boundary.enqueueEmail).not.toHaveBeenCalled();
  });

  it('falls back to the default suspension reason in the row and the alert', async () => {
    serviceDb.user.findUnique.mockResolvedValue({
      ...SUSPENDED_USER,
      suspensionReason: null,
    });
    const token = appealToken();

    await expect(submitAppeal({ token, message: 'please' })).resolves.toEqual({
      ok: true,
      id: 'appeal-1',
      createdAt: new Date('2026-11-02T00:00:00Z'),
      reason: 'Safety review',
      until: SUSPENDED_USER.suspendedUntil,
    });
    expect(serviceDb.moderationAppeal.create).toHaveBeenCalledWith({
      data: {
        userId: 'user-1',
        suspensionReason: 'Safety review',
        suspendedUntil: SUSPENDED_USER.suspendedUntil,
        message: 'please',
      },
      select: { id: true, createdAt: true },
    });
    expect(boundary.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Suspension reason: Safety review'),
      })
    );
  });
});

describe('decideAppeal', () => {
  it('returns not_found and conflict for missing or already decided appeals', async () => {
    serviceDb.moderationAppeal.findUnique.mockResolvedValue(null);
    await expect(
      decideAppeal({ moderatorId: 'mod-1', appealId: 'missing', accept: false })
    ).resolves.toBe('not_found');

    serviceDb.moderationAppeal.findUnique.mockResolvedValue(
      appeal({ status: 'REJECTED' })
    );
    await expect(
      decideAppeal({ moderatorId: 'mod-1', appealId: 'appeal-1', accept: true })
    ).resolves.toBe('conflict');
  });

  it('refuses to accept an appeal against a newer suspension', async () => {
    serviceDb.user.findUnique.mockResolvedValue({
      suspendedAt: new Date('2026-11-03T00:00:00Z'),
      deletedAt: null,
    });

    await expect(
      decideAppeal({ moderatorId: 'mod-1', appealId: 'appeal-1', accept: true })
    ).resolves.toBe('stale');
    expect(serviceDb.$transaction).not.toHaveBeenCalled();
  });

  it('rethrows a non-stale transaction failure', async () => {
    serviceDb.moderationAppeal.updateMany.mockRejectedValueOnce(new Error('db down'));
    await expect(
      decideAppeal({ moderatorId: 'mod-1', appealId: 'appeal-1', accept: false })
    ).rejects.toThrow('db down');
  });

  it('rolls back as stale when the conditional unsuspension matches no row', async () => {
    serviceDb.user.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      decideAppeal({ moderatorId: 'mod-1', appealId: 'appeal-1', accept: true })
    ).resolves.toBe('stale');
    expect(boundary.recordModerationAction).not.toHaveBeenCalled();
  });

  it('returns conflict when another decision claimed the appeal', async () => {
    serviceDb.moderationAppeal.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      decideAppeal({ moderatorId: 'mod-1', appealId: 'appeal-1', accept: false })
    ).resolves.toBe('conflict');
  });

  it('keeps a rejection when the outcome email cannot be queued', async () => {
    boundary.enqueueEmail.mockRejectedValue(new Error('smtp down'));

    await expect(
      decideAppeal({
        moderatorId: 'mod-1',
        appealId: 'appeal-1',
        accept: false,
        note: '  upheld  ',
      })
    ).resolves.toEqual({ id: 'appeal-1', accepted: false });

    expect(serviceDb.moderationAppeal.updateMany).toHaveBeenCalledWith({
      where: { id: 'appeal-1', status: 'PENDING' },
      data: {
        status: 'REJECTED',
        decidedAt: expect.any(Date),
        decidedBy: 'mod-1',
        decisionNote: 'upheld',
      },
    });
    expect(boundary.recordModerationAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'APPEAL_REJECTED' }),
      serviceDb
    );
    expect(console.error).toHaveBeenCalledWith(
      '[safety] appeal decision stored but its notice could not be queued:',
      expect.objectContaining({ message: 'smtp down' })
    );
  });

  it('skips the outcome email for a member with no address or a deleted account', async () => {
    const base = appeal();
    serviceDb.moderationAppeal.findUnique
      .mockResolvedValueOnce({ ...base, user: { ...base.user, email: null } })
      .mockResolvedValueOnce({ ...base, user: { ...base.user, deletedAt: new Date() } });

    await expect(
      decideAppeal({ moderatorId: 'mod-1', appealId: 'appeal-1', accept: false })
    ).resolves.toEqual({ id: 'appeal-1', accepted: false });
    await expect(
      decideAppeal({ moderatorId: 'mod-1', appealId: 'appeal-1', accept: false })
    ).resolves.toEqual({ id: 'appeal-1', accepted: false });

    expect(boundary.enqueueEmail).not.toHaveBeenCalled();
  });

  it('falls back to Persian when the member locale is unsupported', async () => {
    const base = appeal();
    serviceDb.moderationAppeal.findUnique.mockResolvedValue({
      ...base,
      user: { ...base.user, locale: 'de' },
    });

    await expect(
      decideAppeal({ moderatorId: 'mod-1', appealId: 'appeal-1', accept: false })
    ).resolves.toEqual({ id: 'appeal-1', accepted: false });
    expect(boundary.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'sam@example.test',
        locale: 'fa',
        kind: 'appeal_outcome',
      })
    );
  });
});

afterEach(() => {
  config.reportEmail = originalReportEmail;
  config.moderationConsoleUrl = originalConsoleUrl;
});
