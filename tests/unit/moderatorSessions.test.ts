import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMocks = vi.hoisted(() => ({
  create: vi.fn(),
  findUnique: vi.fn(),
  findMany: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  deleteMany: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({
  prisma: { moderatorSession: prismaMocks },
}));

import {
  createModeratorSession,
  hasRecentReauth,
  listModeratorSessions,
  markModeratorSessionDrift,
  markSessionReauthenticated,
  pruneModeratorSessions,
  revokeModeratorSession,
  revokeOtherModeratorSessions,
  validateModeratorSession,
  type ActiveModeratorSession,
} from '../../src/services/moderatorSessions';

const NOW = new Date('2026-12-06T12:00:00.000Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function storedSession(overrides: Record<string, any> = {}) {
  return {
    id: 's1',
    moderatorId: 'm1',
    ip: '203.0.113.9',
    userAgent: 'Test Browser',
    reauthenticatedAt: null,
    idleExpiresAt: new Date(NOW.getTime() + 30 * MINUTE),
    absoluteExpiresAt: new Date(NOW.getTime() + 8 * HOUR),
    revokedAt: null,
    moderator: { isActive: true },
    ...overrides,
  };
}

describe('moderatorSessions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    prismaMocks.create.mockResolvedValue({
      id: 's1',
      idleExpiresAt: new Date(NOW.getTime() + 30 * MINUTE),
      absoluteExpiresAt: new Date(NOW.getTime() + 8 * HOUR),
    });
    prismaMocks.findUnique.mockResolvedValue(storedSession());
    prismaMocks.findMany.mockResolvedValue([]);
    prismaMocks.update.mockResolvedValue({});
    prismaMocks.updateMany.mockResolvedValue({ count: 1 });
    prismaMocks.deleteMany.mockResolvedValue({ count: 3 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a session with both TTLs, bounded user agent and no implicit reauth', async () => {
    const created = await createModeratorSession({
      moderatorId: 'm1',
      ip: '203.0.113.9',
      userAgent: 'u'.repeat(400),
    });

    expect(created.id).toBe('s1');
    const args = prismaMocks.create.mock.calls[0][0];
    expect(args.data.moderatorId).toBe('m1');
    expect(args.data.userAgent).toHaveLength(300);
    expect(args.data.reauthenticatedAt).toBeNull();
    expect(args.data.idleExpiresAt.getTime()).toBe(NOW.getTime() + 30 * MINUTE);
    expect(args.data.absoluteExpiresAt.getTime()).toBe(NOW.getTime() + 8 * HOUR);
    expect(args.select).toEqual({
      id: true,
      idleExpiresAt: true,
      absoluteExpiresAt: true,
    });
  });

  it('stores a null user agent when the client sends none', async () => {
    await createModeratorSession({ moderatorId: 'm1', ip: null, userAgent: null });
    expect(prismaMocks.create.mock.calls[0][0].data.userAgent).toBeNull();
  });

  it('validates a live session and refreshes the idle deadline', async () => {
    const active = await validateModeratorSession('s1', 'm1', '203.0.113.9', 'Test Browser');
    expect(active).toMatchObject({
      id: 's1',
      moderatorId: 'm1',
      drift: null,
    });
    expect(active?.idleExpiresAt.getTime()).toBe(NOW.getTime() + 30 * MINUTE);
    expect(prismaMocks.updateMany).toHaveBeenCalledWith({
      where: { id: 's1', revokedAt: null },
      data: {
        lastSeenAt: NOW,
        idleExpiresAt: new Date(NOW.getTime() + 30 * MINUTE),
      },
    });
  });

  it('rejects a session revoked between the read and the idle refresh', async () => {
    prismaMocks.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(validateModeratorSession('s1', 'm1')).resolves.toBeNull();
  });

  it('never extends a session past its absolute expiry', async () => {
    prismaMocks.findUnique.mockResolvedValue(
      storedSession({ absoluteExpiresAt: new Date(NOW.getTime() + 10 * MINUTE) })
    );
    const active = await validateModeratorSession('s1', 'm1');
    expect(active?.idleExpiresAt.getTime()).toBe(NOW.getTime() + 10 * MINUTE);
  });

  it.each([
    ['missing', null],
    ['another moderator', storedSession({ moderatorId: 'm2' })],
    ['revoked', storedSession({ revokedAt: NOW })],
    ['inactive moderator', storedSession({ moderator: { isActive: false } })],
    ['idle expired', storedSession({ idleExpiresAt: NOW })],
    ['absolute expired', storedSession({ absoluteExpiresAt: NOW })],
  ])('rejects a %s session without refreshing it', async (_name, row) => {
    prismaMocks.findUnique.mockResolvedValue(row);
    await expect(validateModeratorSession('s1', 'm1')).resolves.toBeNull();
    expect(prismaMocks.updateMany).not.toHaveBeenCalled();
  });

  it('reports IP and user-agent drift without blocking the request', async () => {
    const active = await validateModeratorSession('s1', 'm1', '198.51.100.7', 'Other Browser');
    expect(active?.drift).toEqual({ ip: true, userAgent: true });

    prismaMocks.findUnique.mockResolvedValue(storedSession({ ip: null, userAgent: null }));
    const noRecordedClient = await validateModeratorSession('s1', 'm1', '198.51.100.7', 'Other');
    expect(noRecordedClient?.drift).toBeNull();
  });

  it('records drift only for the values that were supplied', async () => {
    await markModeratorSessionDrift('s1', '198.51.100.7', null);
    expect(prismaMocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: 's1', revokedAt: null },
      data: { ip: '198.51.100.7' },
    });

    await markModeratorSessionDrift('s1', null, 'New Browser');
    expect(prismaMocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: 's1', revokedAt: null },
      data: { userAgent: 'New Browser' },
    });

    await markModeratorSessionDrift('s1', null, null);
    expect(prismaMocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: 's1', revokedAt: null },
      data: {},
    });
  });

  it('accepts reauthentication only when it is recent and not in the future', () => {
    const session: ActiveModeratorSession = {
      id: 's1',
      moderatorId: 'm1',
      reauthenticatedAt: new Date(NOW.getTime() - 4 * MINUTE),
      idleExpiresAt: new Date(NOW.getTime() + 30 * MINUTE),
      absoluteExpiresAt: new Date(NOW.getTime() + 8 * HOUR),
      drift: null,
    };
    expect(hasRecentReauth(session, NOW.getTime())).toBe(true);
    expect(
      hasRecentReauth(
        { ...session, reauthenticatedAt: new Date(NOW.getTime() - 6 * MINUTE) },
        NOW.getTime()
      )
    ).toBe(false);
    expect(
      hasRecentReauth(
        { ...session, reauthenticatedAt: new Date(NOW.getTime() + MINUTE) },
        NOW.getTime()
      )
    ).toBe(false);
    expect(hasRecentReauth({ ...session, reauthenticatedAt: null }, NOW.getTime())).toBe(false);
  });

  it('marks a session reauthenticated and returns the recorded time', async () => {
    const at = await markSessionReauthenticated('s1');
    expect(at).toEqual(NOW);
    expect(prismaMocks.update).toHaveBeenCalledWith({
      where: { id: 's1' },
      data: { reauthenticatedAt: NOW },
    });
  });

  it('prunes only sessions that expired or were revoked 30 days ago', async () => {
    await expect(pruneModeratorSessions(NOW.getTime())).resolves.toBe(3);
    const cutoff = new Date(NOW.getTime() - 30 * 24 * HOUR);
    expect(prismaMocks.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { absoluteExpiresAt: { lt: cutoff } },
          { revokedAt: { lt: cutoff } },
        ],
      },
    });
  });

  it('revokes one session with a default or explicit reason', async () => {
    await expect(revokeModeratorSession('s1', 'm1')).resolves.toBe(true);
    expect(prismaMocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: 's1', moderatorId: 'm1', revokedAt: null },
      data: { revokedAt: NOW, revokedReason: 'self_revoked' },
    });

    await revokeModeratorSession('s1', 'm1', 'suspicious');
    expect(prismaMocks.updateMany.mock.calls.at(-1)![0].data.revokedReason).toBe('suspicious');

    prismaMocks.updateMany.mockResolvedValue({ count: 0 });
    await expect(revokeModeratorSession('s1', 'm1')).resolves.toBe(false);
  });

  it('lists the 50 newest sessions and marks the current one', async () => {
    prismaMocks.findMany.mockResolvedValue([
      { id: 's1', ip: 'a', userAgent: 'A', createdAt: NOW },
      { id: 's2', ip: 'b', userAgent: 'B', createdAt: NOW },
    ]);
    const rows = await listModeratorSessions('m1', 's2');
    expect(rows).toEqual([
      expect.objectContaining({ id: 's1', current: false }),
      expect.objectContaining({ id: 's2', current: true }),
    ]);
    const args = prismaMocks.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ moderatorId: 'm1' });
    expect(args.orderBy).toEqual({ createdAt: 'desc' });
    expect(args.take).toBe(50);
  });

  it('revokes every other live session for the moderator', async () => {
    prismaMocks.updateMany.mockResolvedValue({ count: 4 });
    await expect(revokeOtherModeratorSessions('m1', 's1')).resolves.toBe(4);
    expect(prismaMocks.updateMany).toHaveBeenCalledWith({
      where: { moderatorId: 'm1', id: { not: 's1' }, revokedAt: null },
      data: { revokedAt: NOW, revokedReason: 'revoked_all' },
    });
  });
});
