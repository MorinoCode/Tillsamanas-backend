import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findModerator: vi.fn(),
  compare: vi.fn(),
  createChallenge: vi.fn(),
  generateChallenge: vi.fn(),
  recordAuth: vi.fn(),
  alertSecurity: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    moderator: { findUnique: mocks.findModerator, updateMany: vi.fn() },
    moderatorSession: { findFirst: vi.fn() },
  },
}));
vi.mock('bcryptjs', () => ({ default: { compare: mocks.compare } }));
vi.mock('../../src/utils/moderatorJwt', () => ({
  MFA_CHALLENGE_TTL_SECONDS: 300,
  generateModeratorChallenge: mocks.generateChallenge,
  generateModeratorToken: vi.fn(),
  verifyModeratorChallenge: vi.fn(),
}));
vi.mock('../../src/services/moderatorSessions', () => ({
  createModeratorSession: vi.fn(),
  listModeratorSessions: vi.fn(),
  markSessionReauthenticated: vi.fn(),
  revokeModeratorSession: vi.fn(),
  revokeOtherModeratorSessions: vi.fn(),
}));
vi.mock('../../src/services/moderatorAudit', () => ({
  listModeratorAuthEvents: vi.fn(),
  recordModeratorAuthEvent: mocks.recordAuth,
}));
vi.mock('../../src/services/moderatorMfa', () => ({
  decryptTotpSecret: vi.fn(),
  matchesRecoveryCode: vi.fn(),
  verifyTotp: vi.fn(),
}));
vi.mock('../../src/services/moderatorMfaChallenges', () => ({
  consumeModeratorMfaChallenge: vi.fn(),
  createModeratorMfaChallenge: mocks.createChallenge,
  findUsableModeratorMfaChallenge: vi.fn(),
  recordModeratorMfaChallengeFailure: vi.fn(),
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
  mfaEnabled: true,
  totpSecretEnc: 'encrypted-secret',
};

beforeEach(() => {
  mocks.findModerator.mockResolvedValue(moderator);
  mocks.compare.mockResolvedValue(true);
  mocks.createChallenge.mockResolvedValue('challenge-1');
  mocks.generateChallenge.mockReturnValue('signed-challenge-token');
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
      request({ email: 'NOBODY@Example.test', password: 'secret' }),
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

  it('refuses a password-only login when MFA is not enrolled', async () => {
    mocks.findModerator.mockResolvedValue({
      ...moderator,
      mfaEnabled: false,
      totpSecretEnc: null,
    });
    const res = response();
    await ModerationController.login(
      request({ email: 'mod@example.test', password: 'secret' }),
      res as any,
      vi.fn()
    );
    expect(mocks.recordAuth).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'LOGIN_FAILED', reason: 'mfa_not_enrolled' })
    );
    expect(mocks.alertSecurity).toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'MFA_ENROLLMENT_REQUIRED' });
    expect(mocks.createChallenge).not.toHaveBeenCalled();
  });

  it('issues a short-lived MFA challenge instead of a moderator token', async () => {
    const res = response();
    await ModerationController.login(
      request({ email: 'MOD@Example.test', password: 'secret' }),
      res as any,
      vi.fn()
    );

    expect(mocks.findModerator).toHaveBeenCalledWith({
      where: { email: 'mod@example.test' },
    });
    expect(mocks.createChallenge).toHaveBeenCalledWith('m1');
    expect(mocks.generateChallenge).toHaveBeenCalledWith('m1', 'challenge-1');
    expect(mocks.recordAuth).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'MFA_CHALLENGE_ISSUED', reason: 'password_verified' })
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body).toEqual({
      success: true,
      data: {
        mfaRequired: true,
        challengeToken: 'signed-challenge-token',
        expiresInSeconds: 300,
      },
    });
    expect(res.body.data).not.toHaveProperty('token');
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
