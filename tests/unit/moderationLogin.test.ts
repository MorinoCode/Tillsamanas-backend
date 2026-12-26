import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findModerator: vi.fn(),
  updateModerator: vi.fn(),
  findFirstSession: vi.fn(),
  transaction: vi.fn(),
  queryRaw: vi.fn(),
  compare: vi.fn(),
  createSession: vi.fn(),
  markReauth: vi.fn(),
  recordAuth: vi.fn(),
  alertSecurity: vi.fn(),
  generateToken: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    $transaction: mocks.transaction,
    $queryRaw: mocks.queryRaw,
    moderator: { findUnique: mocks.findModerator },
    moderatorSession: { findFirst: mocks.findFirstSession },
  },
}));
vi.mock('bcryptjs', () => ({ default: { compare: mocks.compare } }));
vi.mock('../../src/utils/moderatorJwt', () => ({
  generateModeratorToken: mocks.generateToken,
  verifyModeratorToken: vi.fn(),
}));
vi.mock('../../src/services/moderatorSessions', () => ({
  createModeratorSession: mocks.createSession,
  listModeratorSessions: vi.fn(),
  markSessionReauthenticated: mocks.markReauth,
  revokeModeratorSession: vi.fn(),
  revokeOtherModeratorSessions: vi.fn(),
}));
vi.mock('../../src/services/moderatorAudit', () => ({
  listModeratorAuthEvents: vi.fn(),
  recordModeratorAuthEvent: mocks.recordAuth,
}));
vi.mock('../../src/services/moderatorAlerts', () => ({
  alertModeratorSecurity: mocks.alertSecurity,
}));
vi.mock('../../src/services/moderation', () => ({
  emitMessageHidden: vi.fn(),
  finishEventHidden: vi.fn(),
  finishSuspension: vi.fn(),
  hideEvent: vi.fn(),
  hideEventInTransaction: vi.fn(),
  hideMessage: vi.fn(),
  hideMessageInTransaction: vi.fn(),
  recordModerationAction: vi.fn(),
  restoreEvent: vi.fn(),
  restoreMessage: vi.fn(),
  suspendUser: vi.fn(),
  suspendUserInTransaction: vi.fn(),
  unsuspendUser: vi.fn(),
}));
vi.mock('../../src/services/reportSla', () => ({
  overduePendingReportWhere: vi.fn(),
  unreadPendingReportWhere: vi.fn(),
  urgentPendingReportWhere: vi.fn(),
}));
vi.mock('../../src/services/moderationAppeals', () => ({ decideAppeal: vi.fn() }));
vi.mock('../../src/services/moderationNotices', () => ({
  notifyHostReviewOutcome: vi.fn(),
  notifyReportOutcome: vi.fn(),
}));

import { ModerationController } from '../../src/modules/moderation/moderation.controller';

function request(body: unknown, overrides: Record<string, any> = {}) {
  return {
    body,
    method: 'POST',
    headers: { 'user-agent': 'Operator Browser' },
    moderationIp: '203.0.113.9',
    ...overrides,
  } as any;
}

function response() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    headers: {} as Record<string, string>,
    cookie: vi.fn(),
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  return res;
}

const moderator = {
  id: 'm1',
  email: 'mod@example.test',
  name: 'Operator',
  passwordHash: 'stored-hash',
  isActive: true,
};

const moderatorSession = {
  id: 's1',
  idleExpiresAt: new Date('2026-12-06T13:00:00.000Z'),
  absoluteExpiresAt: new Date('2026-12-06T20:00:00.000Z'),
};

beforeEach(() => {
  mocks.findModerator.mockResolvedValue(moderator);
  mocks.updateModerator.mockResolvedValue({});
  mocks.findFirstSession.mockResolvedValue(null);
  mocks.transaction.mockImplementation(async (callback: unknown) =>
    typeof callback === 'function'
      ? callback({
          $queryRaw: mocks.queryRaw,
          moderator: { findUnique: mocks.findModerator, update: mocks.updateModerator },
          moderatorSession: { findFirst: mocks.findFirstSession },
        })
      : Promise.all(callback as Promise<unknown>[])
  );
  mocks.queryRaw.mockResolvedValue([{ id: 'm1' }]);
  mocks.compare.mockResolvedValue(true);
  mocks.createSession.mockResolvedValue(moderatorSession);
  mocks.generateToken.mockReturnValue('moderator-token');
  mocks.markReauth.mockResolvedValue(new Date('2026-12-06T12:01:00.000Z'));
  mocks.recordAuth.mockResolvedValue({ id: 'event-1' });
  mocks.alertSecurity.mockResolvedValue(undefined);
});

describe('moderation login', () => {
  it('rejects an invalid body before touching the database', async () => {
    const res = response();
    const next = vi.fn();
    await ModerationController.login(request({ email: 'not-an-email', password: '' }), res as any, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(mocks.findModerator).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  it('uses one generic 401 for an unknown email and audits the real reason', async () => {
    mocks.findModerator.mockResolvedValue(null);
    const res = response();
    await ModerationController.login(
      request({ email: 'NOBODY@Example.test', password: 'secret' }, { headers: {}, moderationIp: undefined }),
      res as any,
      vi.fn()
    );

    expect(mocks.compare).not.toHaveBeenCalled();
    expect(mocks.recordAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        moderatorId: null,
        email: 'nobody@example.test',
        event: 'LOGIN_FAILED',
        reason: 'unknown_email',
        ip: null,
        userAgent: null,
      })
    );
    expect(mocks.alertSecurity).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ success: false, message: 'Invalid moderator credentials' });
  });

  it('does not reveal that a disabled account exists and does not alert', async () => {
    mocks.findModerator.mockResolvedValue({ ...moderator, isActive: false });
    const res = response();
    await ModerationController.login(
      request({ email: 'mod@example.test', password: 'secret' }),
      res as any,
      vi.fn()
    );
    expect(mocks.recordAuth).toHaveBeenCalledWith(
      expect.objectContaining({ moderatorId: 'm1', reason: 'disabled' })
    );
    expect(mocks.alertSecurity).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
  });

  it('alerts on a bad password while keeping the response generic', async () => {
    mocks.compare.mockResolvedValue(false);
    const res = response();
    await ModerationController.login(
      request({ email: 'mod@example.test', password: 'wrong' }),
      res as any,
      vi.fn()
    );
    expect(mocks.recordAuth).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'LOGIN_FAILED', reason: 'bad_password' })
    );
    expect(mocks.alertSecurity).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'failed_login', moderatorId: 'm1' })
    );
    expect(res.statusCode).toBe(401);
  });

  it('issues a session and bearer token directly after a correct password', async () => {
    const res = response();
    await ModerationController.login(
      request({ email: 'MOD@Example.test', password: 'secret' }),
      res as any,
      vi.fn()
    );

    expect(mocks.findModerator).toHaveBeenNthCalledWith(1, {
      where: { email: 'mod@example.test' },
    });
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    expect(mocks.findFirstSession).toHaveBeenCalledWith({
      where: { moderatorId: 'm1', ip: '203.0.113.9' },
      select: { id: true },
    });
    expect(mocks.createSession).toHaveBeenCalledWith(
      { moderatorId: 'm1', ip: '203.0.113.9', userAgent: 'Operator Browser' },
      expect.objectContaining({ $queryRaw: mocks.queryRaw })
    );
    expect(mocks.updateModerator).toHaveBeenCalledWith({
      where: { id: 'm1' },
      data: { lastLoginAt: expect.any(Date) },
    });
    expect(mocks.generateToken).toHaveBeenCalledWith('m1', 's1');
    expect(mocks.recordAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'LOGIN_SUCCEEDED',
        sessionId: 's1',
      })
    );
    expect(mocks.recordAuth).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'NEW_IP', sessionId: 's1' })
    );
    expect(mocks.alertSecurity).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'new_ip', moderatorId: 'm1' })
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.cookie).toHaveBeenCalledWith(
      'tills_moderator',
      'moderator-token',
      expect.objectContaining({ httpOnly: true, sameSite: 'strict', path: '/api/v1/moderation' })
    );
    expect(res.body).toEqual({
      success: true,
      data: {
        token: 'moderator-token',
        moderator: { id: 'm1', name: 'Operator', email: 'mod@example.test' },
        session: {
          id: 's1',
          idleExpiresAt: '2026-12-06T13:00:00.000Z',
          absoluteExpiresAt: '2026-12-06T20:00:00.000Z',
        },
      },
    });
  });

  it('omits the bearer token for the same-origin browser console and skips NEW_IP for a known address', async () => {
    mocks.findFirstSession.mockResolvedValue({ id: 'previous-session' });
    const res = response();
    await ModerationController.login(
      request(
        { email: 'mod@example.test', password: 'secret' },
        {
          headers: {
            host: 'console.example.test',
            origin: 'https://console.example.test',
            'x-requested-with': 'fetch',
            'user-agent': 'Operator Browser',
          },
        }
      ),
      res as any,
      vi.fn()
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.data).not.toHaveProperty('token');
    expect(res.body.data.session.id).toBe('s1');
    expect(res.cookie).toHaveBeenCalledTimes(1);
    expect(mocks.recordAuth).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'NEW_IP' })
    );
    expect(mocks.alertSecurity).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', null],
    ['disabled', { ...moderator, isActive: false }],
    ['with a rotated password hash', { ...moderator, passwordHash: 'rotated-hash' }],
  ])('rejects login when the locked credential re-read is %s', async (_label, latest) => {
    mocks.findModerator.mockResolvedValueOnce(moderator).mockResolvedValueOnce(latest);
    const res = response();
    await ModerationController.login(
      request({ email: 'mod@example.test', password: 'secret' }),
      res as any,
      vi.fn()
    );

    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.recordAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        moderatorId: 'm1',
        event: 'LOGIN_FAILED',
        reason: 'credential_changed',
      })
    );
    expect(mocks.alertSecurity).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'failed_login', moderatorId: 'm1' })
    );
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ success: false, message: 'Invalid moderator credentials' });
  });

  it('forwards an unexpected storage failure to the error handler', async () => {
    mocks.findModerator.mockRejectedValue(new Error('database down'));
    const res = response();
    const next = vi.fn();
    await ModerationController.login(
      request({ email: 'mod@example.test', password: 'secret' }),
      res as any,
      next
    );
    expect(next).toHaveBeenCalledWith(expect.any(Error));
    expect(res.statusCode).toBe(200);
  });
});

describe('moderation reauth', () => {
  it('marks the session reauthenticated after a fresh password confirmation', async () => {
    const res = response();
    const req = request(
      { password: 'secret' },
      { moderator: { id: 'm1' }, moderatorSession: { id: 's1' } }
    );
    await ModerationController.reauth(req, res as any, vi.fn());

    expect(mocks.compare).toHaveBeenCalledWith('secret', 'stored-hash');
    expect(mocks.markReauth).toHaveBeenCalledWith('s1');
    expect(mocks.recordAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        moderatorId: 'm1',
        event: 'REAUTH_SUCCEEDED',
        sessionId: 's1',
        reason: 'password',
      })
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body).toEqual({
      success: true,
      data: {
        reauthenticatedAt: '2026-12-06T12:01:00.000Z',
        validUntil: '2026-12-06T12:06:00.000Z',
      },
    });
  });

  it('audits and alerts a bad password without marking the session', async () => {
    mocks.compare.mockResolvedValue(false);
    const res = response();
    await ModerationController.reauth(
      request(
        { password: 'wrong' },
        {
          moderator: { id: 'm1' },
          moderatorSession: { id: 's1' },
          headers: {},
          moderationIp: undefined,
        }
      ),
      res as any,
      vi.fn()
    );

    expect(mocks.markReauth).not.toHaveBeenCalled();
    expect(mocks.recordAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'REAUTH_FAILED',
        reason: 'bad_password',
        ip: null,
        userAgent: null,
      })
    );
    expect(mocks.alertSecurity).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'failed_login', ip: null, userAgent: null })
    );
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ success: false, message: 'Re-authentication failed.' });
  });

  it.each([
    ['missing', null],
    ['disabled', { ...moderator, isActive: false }],
  ])('rejects reauthentication when the moderator is %s', async (_label, current) => {
    mocks.findModerator.mockResolvedValue(current);
    const res = response();
    await ModerationController.reauth(
      request(
        { password: 'secret' },
        { moderator: { id: 'm1' }, moderatorSession: { id: 's1' } }
      ),
      res as any,
      vi.fn()
    );
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ success: false, message: 'Moderator account unavailable' });
  });

  it('rejects an invalid body and forwards storage failures', async () => {
    const invalidNext = vi.fn();
    await ModerationController.reauth(
      request({ password: '' }, { moderator: { id: 'm1' }, moderatorSession: { id: 's1' } }),
      response() as any,
      invalidNext
    );
    expect(invalidNext).toHaveBeenCalledTimes(1);

    mocks.markReauth.mockRejectedValue(new Error('database down'));
    const next = vi.fn();
    await ModerationController.reauth(
      request({ password: 'secret' }, { moderator: { id: 'm1' }, moderatorSession: { id: 's1' } }),
      response() as any,
      next
    );
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});
