import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const socketMock = vi.hoisted(() => ({
  io: { name: 'io' } as { name: string } | null,
  disconnectSessionSockets: vi.fn(async () => undefined),
}));

vi.mock('../../src/modules/chat/chat.gateway', () => ({
  getSocketIO: () => socketMock.io,
  disconnectSessionSockets: socketMock.disconnectSessionSockets,
}));

const prismaMocks = vi.hoisted(() => ({
  sessionCreate: vi.fn(),
  sessionFindFirst: vi.fn(),
  sessionUpdateMany: vi.fn(),
  sessionFindMany: vi.fn(),
  deviceFindUnique: vi.fn(),
  deviceCreate: vi.fn(),
  deviceUpdate: vi.fn(),
  deviceDeleteMany: vi.fn(),
  pushDeleteMany: vi.fn(),
}));
const outbox = vi.hoisted(() => ({ enqueueEmail: vi.fn(), alertOps: vi.fn() }));
const templates = vi.hoisted(() => ({ newDeviceEmail: vi.fn() }));
const audit = vi.hoisted(() => ({ recordSecurityEvent: vi.fn() }));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    session: {
      create: prismaMocks.sessionCreate,
      findFirst: prismaMocks.sessionFindFirst,
      updateMany: prismaMocks.sessionUpdateMany,
      findMany: prismaMocks.sessionFindMany,
    },
    knownDevice: {
      findUnique: prismaMocks.deviceFindUnique,
      create: prismaMocks.deviceCreate,
      update: prismaMocks.deviceUpdate,
      deleteMany: prismaMocks.deviceDeleteMany,
    },
    pushSubscription: { deleteMany: prismaMocks.pushDeleteMany },
  },
}));
vi.mock('../../src/services/emailOutbox', () => ({
  enqueueEmail: outbox.enqueueEmail,
  alertOps: outbox.alertOps,
}));
vi.mock('../../src/services/emailTemplates', () => ({ newDeviceEmail: templates.newDeviceEmail }));
vi.mock('../../src/services/securityAudit', () => ({
  recordSecurityEvent: audit.recordSecurityEvent,
}));

import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { config } from '../../src/config';
import { authCounters } from '../../src/services/authMetrics';
import {
  createSession,
  issueRefreshToken,
  listSessions,
  parseRefreshToken,
  revokeAllSessions,
  revokeOtherSessions,
  revokeSessionById,
  revokeSessionByRefresh,
  revokeUserSession,
  rotateSession,
} from '../../src/services/sessions';
import {
  deviceHashFor,
  deviceHashFromRequest,
  KNOWN_DEVICE_TTL_MS,
  pruneKnownDevices,
  touchKnownDevice,
} from '../../src/services/devices';

const SID = '11111111-1111-4111-8111-111111111111';

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function storedSession(overrides: Record<string, unknown> = {}) {
  return {
    id: SID,
    userId: 'user-1',
    tokenHash: sha(issueRefreshToken(SID, 0)),
    tokenGeneration: 0,
    previousTokenHash: null,
    replayTokenUntil: null,
    idleExpiresAt: new Date('2026-12-13T12:00:00Z'),
    absoluteExpiresAt: new Date('2027-01-05T12:00:00Z'),
    expiresAt: new Date('2026-12-20T12:00:00Z'),
    revokedAt: null,
    ...overrides,
  };
}

function request(headers: Record<string, string> = {}) {
  return {
    get: (name: string) => headers[name.toLowerCase()],
    ip: '203.0.113.9',
  } as unknown as Parameters<typeof deviceHashFromRequest>[1];
}

describe('sessions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    // clearMocks does not drop queued mockResolvedValueOnce values; a failed
    // test must not leak its queue into the next one.
    prismaMocks.sessionCreate.mockReset();
    prismaMocks.sessionFindFirst.mockReset();
    prismaMocks.sessionUpdateMany.mockReset();
    prismaMocks.sessionCreate.mockResolvedValue({ id: 'session-1' });
    prismaMocks.sessionFindFirst.mockResolvedValue(storedSession());
    prismaMocks.sessionUpdateMany.mockResolvedValue({ count: 1 });
    prismaMocks.sessionFindMany.mockResolvedValue([
      { id: 'session-1', createdAt: new Date(), lastUsedAt: new Date(), userAgent: 'UA' },
      { id: 'session-2', createdAt: new Date(), lastUsedAt: new Date(), userAgent: null },
    ]);
    audit.recordSecurityEvent.mockResolvedValue(undefined);
    outbox.alertOps.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a deterministic generation-0 token and stores only its hash', async () => {
    const issued = await createSession('user-1', 'x'.repeat(300));
    const data = prismaMocks.sessionCreate.mock.calls[0][0].data;
    expect(issued.sessionId).toBe(data.id);
    expect(issued.refreshToken).toBe(issueRefreshToken(issued.sessionId, 0));
    expect(issued.refreshToken).toMatch(/^t1\.[0-9a-f-]{36}\.0\.[0-9a-f]{64}$/);
    expect(issued.expiresAt.toISOString()).toBe('2027-01-05T12:00:00.000Z');
    expect(data.idleExpiresAt.toISOString()).toBe('2026-12-13T12:00:00.000Z');
    expect(data.absoluteExpiresAt.toISOString()).toBe('2027-01-05T12:00:00.000Z');
    expect(data.tokenHash).toBe(sha(issued.refreshToken));
    expect(data.tokenHash).not.toContain(issued.refreshToken);
    expect(data.tokenGeneration).toBe(0);
    expect(data.userAgent).toHaveLength(200);
  });

  it('rotates a current token and commits to the next generation', async () => {
    const issued = await createSession('user-1');
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({ id: issued.sessionId, tokenHash: sha(issued.refreshToken) })
    );

    const rotated = await rotateSession(issued.refreshToken, 'UA', 30_000);
    expect(rotated).toMatchObject({
      outcome: 'rotated',
      userId: 'user-1',
      sessionId: issued.sessionId,
    });
    const nextToken = rotated && 'refreshToken' in rotated ? rotated.refreshToken : '';
    expect(nextToken).toBe(issueRefreshToken(issued.sessionId, 1));

    const update = prismaMocks.sessionUpdateMany.mock.calls[0][0];
    expect(update.where).toMatchObject({
      id: issued.sessionId,
      tokenHash: sha(issued.refreshToken),
      revokedAt: null,
    });
    expect(update.data.tokenHash).toBe(sha(nextToken));
    expect(update.data.tokenGeneration).toBe(1);
    expect(update.data.previousTokenHash).toBe(sha(issued.refreshToken));
    expect(update.data.replayTokenUntil.getTime()).toBe(Date.now() + 30_000);
    expect(update.data.idleExpiresAt.toISOString()).toBe('2026-12-13T12:00:00.000Z');
    expect(update.where).toMatchObject({
      idleExpiresAt: { gt: expect.any(Date) },
      absoluteExpiresAt: { gt: expect.any(Date) },
    });
  });

  it('refuses a refresh after the idle or absolute cap', async () => {
    const issued = await createSession('user-1');
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha(issued.refreshToken),
        idleExpiresAt: new Date(Date.now() - 1_000),
      })
    );
    await expect(rotateSession(issued.refreshToken, undefined, 30_000)).resolves.toBeNull();
    expect(prismaMocks.sessionUpdateMany).not.toHaveBeenCalled();

    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha(issued.refreshToken),
        absoluteExpiresAt: new Date(Date.now() - 1_000),
      })
    );
    await expect(rotateSession(issued.refreshToken, undefined, 30_000)).resolves.toBeNull();
    expect(prismaMocks.sessionUpdateMany).not.toHaveBeenCalled();
  });

  it('answers a concurrent tab with the identical current token inside grace', async () => {
    const issued = await createSession('user-1');
    const current = issueRefreshToken(issued.sessionId, 1);
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha(current),
        tokenGeneration: 1,
        previousTokenHash: sha(issued.refreshToken),
        replayTokenUntil: new Date(Date.now() + 10_000),
      })
    );

    await expect(rotateSession(issued.refreshToken, undefined, 30_000)).resolves.toEqual({
      outcome: 'replayed',
      userId: 'user-1',
      sessionId: issued.sessionId,
      refreshToken: current,
      expiresAt: storedSession().expiresAt,
    });
    expect(prismaMocks.sessionUpdateMany).not.toHaveBeenCalled();
    expect(audit.recordSecurityEvent).not.toHaveBeenCalled();
    expect(outbox.alertOps).not.toHaveBeenCalled();
  });

  it('detects reuse two generations later and revokes the family', async () => {
    // The token from two rotations ago has no previousTokenHash row: only the
    // generation encoded in the token attributes it to the family.
    const reuseBefore = authCounters().reuseDetected;
    const issued = await createSession('user-1');
    const current = issueRefreshToken(issued.sessionId, 2);
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha(current),
        tokenGeneration: 2,
        previousTokenHash: sha(issueRefreshToken(issued.sessionId, 1)),
        replayTokenUntil: new Date(Date.now() + 10_000),
      })
    );

    await expect(rotateSession(issued.refreshToken, undefined, 30_000)).resolves.toEqual({
      outcome: 'reused',
      userId: 'user-1',
      sessionId: issued.sessionId,
    });
    expect(prismaMocks.sessionUpdateMany).toHaveBeenCalledWith({
      where: { id: issued.sessionId, revokedAt: null },
      data: expect.objectContaining({ previousTokenHash: null, replayTokenUntil: null }),
    });
    expect(audit.recordSecurityEvent).toHaveBeenCalledWith({
      userId: 'user-1',
      event: 'REFRESH_REUSE_DETECTED',
      sessionId: issued.sessionId,
      metadata: { reason: 'retired_token_replayed' },
    });
    expect(outbox.alertOps).toHaveBeenCalledTimes(1);
    expect(String(outbox.alertOps.mock.calls[0][1])).not.toContain(issued.refreshToken);
    expect(String(outbox.alertOps.mock.calls[0][1])).not.toContain(issued.sessionId);
    expect(JSON.stringify(audit.recordSecurityEvent.mock.calls)).not.toContain(
      issued.refreshToken
    );
    expect(authCounters().reuseDetected).toBe(reuseBefore + 1);
  });

  it('revokes the family when the previous token is replayed after grace', async () => {
    const issued = await createSession('user-1');
    const current = issueRefreshToken(issued.sessionId, 1);
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha(current),
        tokenGeneration: 1,
        previousTokenHash: sha(issued.refreshToken),
        replayTokenUntil: new Date(Date.now() - 1_000),
      })
    );

    await expect(rotateSession(issued.refreshToken, undefined, 30_000)).resolves.toMatchObject({
      outcome: 'reused',
    });
    expect(audit.recordSecurityEvent).toHaveBeenCalled();
  });

  it('keeps grace=0 as a strict 401 rollback without revocation', async () => {
    const issued = await createSession('user-1');
    const current = issueRefreshToken(issued.sessionId, 1);
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha(current),
        tokenGeneration: 1,
        previousTokenHash: sha(issued.refreshToken),
        replayTokenUntil: null,
      })
    );
    await expect(rotateSession(issued.refreshToken, undefined, 0)).resolves.toBeNull();
    expect(prismaMocks.sessionUpdateMany).not.toHaveBeenCalled();
    expect(audit.recordSecurityEvent).not.toHaveBeenCalled();
    expect(outbox.alertOps).not.toHaveBeenCalled();
  });

  it('refuses missing, revoked and expired sessions', async () => {
    prismaMocks.sessionFindFirst.mockResolvedValueOnce(null);
    await expect(rotateSession('x')).resolves.toBeNull();
    prismaMocks.sessionFindFirst.mockResolvedValueOnce(
      storedSession({ revokedAt: new Date() })
    );
    await expect(rotateSession('x')).resolves.toBeNull();
    prismaMocks.sessionFindFirst.mockResolvedValueOnce(
      storedSession({ expiresAt: new Date(Date.now() - 1_000) })
    );
    await expect(rotateSession('x')).resolves.toBeNull();
  });

  it('recovers the winner token when the conditional rotation loses the race', async () => {
    const issued = await createSession('user-1');
    const current = issueRefreshToken(issued.sessionId, 1);
    prismaMocks.sessionUpdateMany.mockResolvedValue({ count: 0 });
    prismaMocks.sessionFindFirst
      .mockResolvedValueOnce(
        storedSession({
          id: issued.sessionId,
          tokenHash: sha(issueRefreshToken(issued.sessionId, 0)),
        })
      )
      .mockResolvedValueOnce(
        storedSession({
          id: issued.sessionId,
          tokenHash: sha(current),
          tokenGeneration: 1,
          replayTokenUntil: new Date(Date.now() + 10_000),
        })
      );

    await expect(
      rotateSession(issueRefreshToken(issued.sessionId, 0), undefined, 30_000)
    ).resolves.toMatchObject({
      outcome: 'replayed',
      refreshToken: current,
    });
  });

  it('returns null when the lost race left no grace window', async () => {
    const issued = await createSession('user-1');
    const current = issueRefreshToken(issued.sessionId, 1);
    prismaMocks.sessionUpdateMany.mockResolvedValue({ count: 0 });
    prismaMocks.sessionFindFirst
      .mockResolvedValueOnce(
        storedSession({
          id: issued.sessionId,
          tokenHash: sha(issueRefreshToken(issued.sessionId, 0)),
        })
      )
      .mockResolvedValueOnce(
        storedSession({
          id: issued.sessionId,
          tokenHash: sha(current),
          tokenGeneration: 1,
          replayTokenUntil: null,
        })
      );

    await expect(
      rotateSession(issueRefreshToken(issued.sessionId, 0), undefined, 30_000)
    ).resolves.toBeNull();
  });

  it('fails closed when the key changed under an outstanding grace window', async () => {
    const issued = await createSession('user-1');
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha('issued-by-an-older-key'),
        tokenGeneration: 1,
        previousTokenHash: sha(issued.refreshToken),
        replayTokenUntil: new Date(Date.now() + 10_000),
      })
    );

    await expect(rotateSession(issued.refreshToken, undefined, 30_000)).resolves.toBeNull();
    expect(prismaMocks.sessionUpdateMany).not.toHaveBeenCalled();
    expect(audit.recordSecurityEvent).not.toHaveBeenCalled();
  });

  it('rotates a legacy random token into the generation format', async () => {
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({ tokenHash: sha('legacy-token'), tokenGeneration: 0 })
    );
    const rotated = await rotateSession('legacy-token');
    expect(rotated).toMatchObject({ outcome: 'rotated' });
    expect(rotated && 'refreshToken' in rotated ? rotated.refreshToken : null).toBe(
      issueRefreshToken(SID, 1)
    );
    expect(prismaMocks.sessionUpdateMany.mock.calls[0][0].data.tokenGeneration).toBe(1);
  });

  it('rejects a retired generation on the body path without revoking', async () => {
    const issued = await createSession('user-1');
    const current = issueRefreshToken(issued.sessionId, 1);
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha(current),
        tokenGeneration: 1,
        previousTokenHash: sha('legacy-old'),
        replayTokenUntil: new Date(Date.now() + 10_000),
      })
    );
    await expect(rotateSession(issued.refreshToken)).resolves.toBeNull();
    expect(prismaMocks.sessionUpdateMany).not.toHaveBeenCalled();
    expect(audit.recordSecurityEvent).not.toHaveBeenCalled();
  });

  it('rejects a non-parsable retired token on the body path', async () => {
    const issued = await createSession('user-1');
    const current = issueRefreshToken(issued.sessionId, 1);
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha(current),
        tokenGeneration: 1,
        previousTokenHash: sha('legacy-old'),
        replayTokenUntil: new Date(Date.now() + 10_000),
      })
    );
    await expect(rotateSession('legacy-old')).resolves.toBeNull();
    expect(prismaMocks.sessionUpdateMany).not.toHaveBeenCalled();
    expect(audit.recordSecurityEvent).not.toHaveBeenCalled();
  });

  it('rejects a deterministic token minted under an older key', async () => {
    const issued = await createSession('user-1');
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({ id: issued.sessionId, tokenHash: sha(issued.refreshToken) })
    );
    const previousSecret = config.jwtSecret;
    config.jwtSecret = `${previousSecret}-rotated`;
    try {
      await expect(rotateSession(issued.refreshToken, undefined, 30_000)).resolves.toBeNull();
    } finally {
      config.jwtSecret = previousSecret;
    }
    expect(prismaMocks.sessionUpdateMany).not.toHaveBeenCalled();
    expect(audit.recordSecurityEvent).not.toHaveBeenCalled();
  });

  it('rejects a non-canonical generation encoding', () => {
    const canonical = issueRefreshToken(SID, 1);
    const mac = canonical.split('.')[3]!;
    // The MAC commits to the numeric generation, so "01" would verify too.
    expect(parseRefreshToken(`t1.${SID}.01.${mac}`)).toEqual({ kind: 'invalid' });
  });

  it('does not duplicate the audit or alert when already revoked', async () => {
    const issued = await createSession('user-1');
    const current = issueRefreshToken(issued.sessionId, 2);
    prismaMocks.sessionUpdateMany.mockResolvedValue({ count: 0 });
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha(current),
        tokenGeneration: 2,
        replayTokenUntil: new Date(Date.now() + 10_000),
      })
    );
    await expect(
      rotateSession(issued.refreshToken, undefined, 30_000)
    ).resolves.toMatchObject({ outcome: 'reused' });
    expect(audit.recordSecurityEvent).not.toHaveBeenCalled();
    expect(outbox.alertOps).not.toHaveBeenCalled();
  });

  it('classifies valid, legacy and invalid token shapes', () => {
    expect(parseRefreshToken('legacy-token')).toEqual({ kind: 'legacy' });
    expect(parseRefreshToken(`t1.${SID}.0.${'0'.repeat(64)}`)).toEqual({
      kind: 'invalid',
    });
    expect(parseRefreshToken(issueRefreshToken(SID, 2))).toEqual({
      kind: 'valid',
      sessionId: SID,
      generation: 2,
    });
  });

  it('refuses a generation from the future', async () => {
    const issued = await createSession('user-1');
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({ id: issued.sessionId, tokenHash: sha(issued.refreshToken) })
    );
    await expect(rotateSession(issueRefreshToken(issued.sessionId, 3))).resolves.toBeNull();
    expect(prismaMocks.sessionUpdateMany).not.toHaveBeenCalled();
  });

  it('stores no grace window when the policy is zero', async () => {
    const issued = await createSession('user-1');
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({ id: issued.sessionId, tokenHash: sha(issued.refreshToken) })
    );
    await expect(rotateSession(issued.refreshToken, undefined, 0)).resolves.toMatchObject({
      outcome: 'rotated',
    });
    expect(prismaMocks.sessionUpdateMany.mock.calls[0][0].data.replayTokenUntil).toBeNull();
  });

  it('answers a legacy concurrent retry inside grace with the current token', async () => {
    const issued = await createSession('user-1');
    const current = issueRefreshToken(issued.sessionId, 1);
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha(current),
        tokenGeneration: 1,
        previousTokenHash: sha('legacy-old'),
        replayTokenUntil: new Date(Date.now() + 10_000),
      })
    );
    await expect(rotateSession('legacy-old', undefined, 30_000)).resolves.toEqual({
      outcome: 'replayed',
      userId: 'user-1',
      sessionId: issued.sessionId,
      refreshToken: current,
      expiresAt: storedSession().expiresAt,
    });
  });

  it('revokes when the stored hash no longer matches the presented generation', async () => {
    const issued = await createSession('user-1');
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha('issued-before-a-key-rotation'),
      })
    );
    await expect(
      rotateSession(issueRefreshToken(issued.sessionId, 0), undefined, 30_000)
    ).resolves.toMatchObject({
      outcome: 'reused',
    });
    expect(audit.recordSecurityEvent).toHaveBeenCalled();
  });

  it('does not let a failing ops alert delay the rejection', async () => {
    const issued = await createSession('user-1');
    outbox.alertOps.mockRejectedValueOnce(new Error('webhook down'));
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha('current'),
        tokenGeneration: 1,
        previousTokenHash: sha(issued.refreshToken),
        replayTokenUntil: new Date(Date.now() - 1_000),
      })
    );
    await expect(rotateSession(issued.refreshToken, undefined, 30_000)).resolves.toMatchObject({
      outcome: 'reused',
    });
    await Promise.resolve();
    await Promise.resolve();
  });

  it('revokes one, all, others and one owned session', async () => {
    await expect(revokeSessionById('s1')).resolves.toEqual({ userId: 'user-1', sessionId: SID });
    await expect(revokeSessionByRefresh(issueRefreshToken(SID, 3))).resolves.toEqual({
      userId: 'user-1',
      sessionId: SID,
    });
    await expect(revokeSessionByRefresh('legacy-token')).resolves.toEqual({
      userId: 'user-1',
      sessionId: SID,
    });
    await revokeAllSessions('u1');
    await expect(revokeOtherSessions('u1', 'keep')).resolves.toBe(1);
    await expect(revokeOtherSessions('u1', undefined)).resolves.toBe(1);
    await expect(revokeUserSession('u1', 's1')).resolves.toBe(true);
    prismaMocks.sessionUpdateMany.mockResolvedValueOnce({ count: 0 });
    await expect(revokeUserSession('u1', 'other')).resolves.toBe(false);

    expect(prismaMocks.sessionUpdateMany.mock.calls[1][0].where).toEqual({
      id: SID,
      revokedAt: null,
    });
    expect(prismaMocks.sessionUpdateMany.mock.calls[2][0].where.OR[0].tokenHash).toMatch(
      /^[a-f0-9]{64}$/
    );
    expect(prismaMocks.sessionUpdateMany.mock.calls[4][0].where.id).toEqual({ not: 'keep' });
    expect(prismaMocks.sessionUpdateMany.mock.calls[5][0].where.id).toBeUndefined();
    expect(prismaMocks.sessionUpdateMany.mock.calls[6][0].where).toMatchObject({
      id: 's1',
      userId: 'u1',
    });
    expect(prismaMocks.sessionFindFirst).toHaveBeenCalledWith({
      where: { id: 's1' },
      select: { id: true, userId: true },
    });

    // Unknown credentials still hit the idempotent update but report no owner.
    prismaMocks.sessionFindFirst.mockResolvedValueOnce(null);
    await expect(revokeSessionById('missing')).resolves.toBeNull();
    prismaMocks.sessionFindFirst.mockResolvedValueOnce(null);
    await expect(revokeSessionByRefresh('missing-token')).resolves.toBeNull();
  });

  it('closes the revoked session socket when a retired token is replayed', async () => {
    const issued = await createSession('user-1');
    socketMock.disconnectSessionSockets.mockClear();
    prismaMocks.sessionFindFirst.mockResolvedValue(
      storedSession({
        id: issued.sessionId,
        tokenHash: sha('current'),
        tokenGeneration: 1,
        previousTokenHash: sha(issued.refreshToken),
        replayTokenUntil: new Date(Date.now() - 1_000),
      })
    );

    await expect(rotateSession(issued.refreshToken, undefined, 30_000)).resolves.toMatchObject({
      outcome: 'reused',
    });
    expect(socketMock.disconnectSessionSockets).toHaveBeenCalledWith(socketMock.io, 'user-1', {
      onlySessionId: issued.sessionId,
    });

    // Reuse with no Socket.IO server attached skips the socket teardown.
    socketMock.disconnectSessionSockets.mockClear();
    socketMock.io = null;
    try {
      await expect(rotateSession(issued.refreshToken, undefined, 30_000)).resolves.toMatchObject({
        outcome: 'reused',
      });
      expect(socketMock.disconnectSessionSockets).not.toHaveBeenCalled();
    } finally {
      socketMock.io = { name: 'io' };
    }
  });

  it('lists active sessions and flags the caller', async () => {
    const rows = await listSessions('u1', 'session-1');
    expect(rows).toEqual([
      expect.objectContaining({ id: 'session-1', current: true }),
      expect.objectContaining({ id: 'session-2', current: false }),
    ]);
    const where = prismaMocks.sessionFindMany.mock.calls[0][0].where;
    expect(where.revokedAt).toBeNull();
    expect(where.expiresAt.gt).toBeInstanceOf(Date);
  });
});

describe('devices', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    prismaMocks.deviceFindUnique.mockResolvedValue(null);
    prismaMocks.deviceCreate.mockResolvedValue({
      id: 'device-1',
      createdAt: new Date('2026-12-06T11:00:00Z'),
    });
    prismaMocks.deviceUpdate.mockResolvedValue({});
    prismaMocks.deviceDeleteMany.mockResolvedValue({ count: 3 });
    outbox.enqueueEmail.mockResolvedValue({ id: 'mail-1' });
    templates.newDeviceEmail.mockReturnValue({ subject: 'New device', text: 'body' });
    audit.recordSecurityEvent.mockResolvedValue(undefined);
    outbox.alertOps.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('hashes device identity per user and never stores raw input', () => {
    const first = deviceHashFor('u1', 'device-1234', 'UA');
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(deviceHashFor('u2', 'device-1234', 'UA')).not.toBe(first);
    expect(deviceHashFor('u1', 'bad id', 'UA')).toBe(deviceHashFor('u1', undefined, 'UA'));
    expect(deviceHashFor('u1', undefined, 'A'.repeat(500))).toBe(
      deviceHashFor('u1', undefined, 'A'.repeat(200))
    );
    expect(deviceHashFromRequest('u1', request({ 'x-device-id': 'device-1234' }))).toBe(
      deviceHashFor('u1', 'device-1234', undefined)
    );
  });

  it('records a first device, alerts and audits it', async () => {
    const result = await touchKnownDevice(
      { id: 'u1', email: 'a@example.test', locale: 'sv' },
      request({ 'user-agent': 'Firefox' }),
      { alertOnNew: true }
    );
    expect(result).toEqual({ isNew: true, deviceId: 'device-1' });
    expect(outbox.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'a@example.test',
        kind: 'security_new_device',
        dedupeKey: 'security-new-device:device-1:1796554800000',
      })
    );
    expect(audit.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'NEW_DEVICE', ip: '203.0.113.9' })
    );
  });

  it('writes the new-device alert and audit through the login transaction', async () => {
    const tx = {
      knownDevice: {
        findUnique: prismaMocks.deviceFindUnique,
        create: prismaMocks.deviceCreate,
        update: prismaMocks.deviceUpdate,
      },
    } as unknown as Prisma.TransactionClient;
    await touchKnownDevice(
      { id: 'u1', email: 'a@example.test', locale: 'sv' },
      request({ 'user-agent': 'Firefox' }),
      { alertOnNew: true, tx }
    );
    expect(outbox.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'security_new_device' }),
      { client: tx }
    );
    expect(audit.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'NEW_DEVICE', ip: '203.0.113.9' }),
      tx
    );
  });

  it('updates a fresh known device without alerting', async () => {
    prismaMocks.deviceFindUnique.mockResolvedValue({
      id: 'device-1',
      lastSeenAt: new Date(Date.now() - 1000),
    });
    const result = await touchKnownDevice(
      { id: 'u1', email: 'a@example.test' },
      request(),
      { alertOnNew: true }
    );
    expect(result).toEqual({ isNew: false, deviceId: 'device-1' });
    expect(outbox.enqueueEmail).not.toHaveBeenCalled();
  });

  it('re-alerts after the one-year window', async () => {
    prismaMocks.deviceFindUnique.mockResolvedValue({
      id: 'device-1',
      lastSeenAt: new Date(Date.now() - KNOWN_DEVICE_TTL_MS - 1),
    });
    const result = await touchKnownDevice(
      { id: 'u1', email: 'a@example.test' },
      request(),
      { alertOnNew: true }
    );
    expect(result.isNew).toBe(true);
    expect(outbox.enqueueEmail).toHaveBeenCalled();
  });

  it('does not alert on a stale device when alerts are disabled', async () => {
    prismaMocks.deviceFindUnique.mockResolvedValue({
      id: 'device-1',
      lastSeenAt: new Date(Date.now() - KNOWN_DEVICE_TTL_MS - 1),
    });
    await touchKnownDevice({ id: 'u1', email: null }, request(), { alertOnNew: false });
    expect(outbox.enqueueEmail).not.toHaveBeenCalled();
  });

  it('records a new device without alerting when alerts are disabled', async () => {
    const result = await touchKnownDevice(
      { id: 'u1', email: 'a@example.test', locale: 'sv' },
      request({ 'user-agent': 'Firefox' }),
      { alertOnNew: false }
    );

    expect(result).toEqual({ isNew: true, deviceId: 'device-1' });
    expect(outbox.enqueueEmail).not.toHaveBeenCalled();
    expect(audit.recordSecurityEvent).not.toHaveBeenCalled();
  });

  it('skips both the email and its audit when the member has no address', async () => {
    await touchKnownDevice({ id: 'u1', email: null }, request(), { alertOnNew: true });
    expect(outbox.enqueueEmail).not.toHaveBeenCalled();
    expect(audit.recordSecurityEvent).not.toHaveBeenCalled();
  });

  it('survives a concurrent insert instead of reporting a new device', async () => {
    prismaMocks.deviceCreate.mockRejectedValue({ code: 'P2002' });
    prismaMocks.deviceFindUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'device-1',
      lastSeenAt: new Date(),
    });
    const result = await touchKnownDevice({ id: 'u1', email: null }, request(), {
      alertOnNew: true,
    });
    expect(result).toEqual({ isNew: false, deviceId: 'device-1' });
    expect(prismaMocks.deviceUpdate).toHaveBeenCalled();

    prismaMocks.deviceCreate.mockRejectedValue({ code: 'P2002' });
    prismaMocks.deviceFindUnique.mockResolvedValue(null);
    await expect(
      touchKnownDevice({ id: 'u1', email: null }, request(), { alertOnNew: true })
    ).resolves.toEqual({ isNew: false, deviceId: null });
  });

  it('rethrows a non-conflict insert failure', async () => {
    prismaMocks.deviceCreate.mockRejectedValue(new Error('db down'));
    await expect(
      touchKnownDevice({ id: 'u1', email: null }, request(), { alertOnNew: true })
    ).rejects.toThrow('db down');
  });

  it('does not fail the login when the alert email cannot be queued', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    outbox.enqueueEmail.mockRejectedValue(new Error('provider down'));
    await expect(
      touchKnownDevice({ id: 'u1', email: 'a@example.test' }, request(), { alertOnNew: true })
    ).resolves.toEqual({ isNew: true, deviceId: 'device-1' });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('prunes devices outside the window', async () => {
    const now = Date.UTC(2026, 11, 6);
    await expect(pruneKnownDevices(now)).resolves.toBe(3);
    expect(prismaMocks.deviceDeleteMany.mock.calls[0][0].where.lastSeenAt.lt.getTime()).toBe(
      now - KNOWN_DEVICE_TTL_MS
    );
  });
});
