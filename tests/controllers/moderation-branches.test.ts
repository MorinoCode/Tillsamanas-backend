import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, MOD_SECRET, appeal, mod, person, report } from './support/fixtures';
import { asMod, authAs, authAsReauthenticated, startChallenge } from './support/moderator';
import { generateModeratorChallenge } from '../../src/utils/moderatorJwt';

const auditSpy = vi.hoisted(() => vi.fn());
const alertSpy = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/moderatorAudit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/moderatorAudit')>();
  return {
    ...actual,
    recordModeratorAuthEvent: (
      input: Parameters<typeof actual.recordModeratorAuthEvent>[0]
    ) => {
      auditSpy(input);
      return actual.recordModeratorAuthEvent(input);
    },
  };
});
vi.mock('../../src/services/moderatorAlerts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/moderatorAlerts')>();
  return {
    ...actual,
    alertModeratorSecurity: (
      input: Parameters<typeof actual.alertModeratorSecurity>[0]
    ) => {
      alertSpy(input);
      return actual.alertModeratorSecurity(input);
    },
  };
});
import { totpCode } from '../../src/services/moderatorMfa';
import { ModerationController } from '../../src/modules/moderation/moderation.controller';
import { invokeController as invoke } from './support/invoke';

/**
 * Branch cases for the moderation controller that the live safety suite does
 * not assert: failed-reauth audit reasons, TOTP claim loss, expired and
 * unknown challenge owners, report pagination/evidence, and direct audit
 * probes for requests that bypass the IP-supplying middleware.
 */
describe('moderation branch behaviour', () => {
  it('audits a bad password during re-authentication', async () => {
    authAs();
    const res = await asMod(request(app).post('/api/v1/moderation/auth/reauth')).send({
      password: 'wrong',
      code: '000000',
    });

    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/Re-authentication failed/);
    expect(prismaMock.moderatorAuthEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ event: 'REAUTH_FAILED', reason: 'bad_password' }),
      })
    );
  });

  it('audits a bad second factor when the password is correct', async () => {
    authAs();
    prismaMock.moderator.findUnique.mockResolvedValue(mod());
    const res = await asMod(request(app).post('/api/v1/moderation/auth/reauth')).send({
      password: 'pass',
      code: '000000',
    });

    expect(res.status).toBe(401);
    expect(prismaMock.moderatorAuthEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ event: 'REAUTH_FAILED', reason: 'bad_code' }),
      })
    );
  });

  it('returns the existing read timestamp when another moderator already claimed it', async () => {
    authAs();
    prismaMock.report.findUnique
      .mockResolvedValueOnce({ id: 'r1', readAt: NOW })
      .mockResolvedValueOnce({ readAt: NOW });
    prismaMock.report.updateMany.mockResolvedValue({ count: 0 });

    const res = await asMod(request(app).post('/api/v1/moderation/reports/r1/read'));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ id: 'r1', readAt: NOW.toISOString() });
    expect(prismaMock.report.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'r1', readAt: null } })
    );
  });

  it('paginates appeals with ALL and follows the cursor back', async () => {
    authAs();
    prismaMock.moderationAppeal.findMany
      .mockResolvedValueOnce([
        appeal(),
        appeal({ id: 'ap2', createdAt: new Date('2026-12-05T12:00:00.000Z') }),
      ])
      .mockResolvedValueOnce([appeal({ id: 'ap3' })]);

    const first = await asMod(request(app).get('/api/v1/moderation/appeals?status=ALL&limit=1'));
    expect(first.status).toBe(200);
    expect(first.body.count).toBe(1);
    expect(first.body.hasMore).toBe(true);
    expect(typeof first.body.nextCursor).toBe('string');

    const cursor = encodeURIComponent(first.body.nextCursor);
    const second = await asMod(
      request(app).get(`/api/v1/moderation/appeals?status=ALL&limit=1&cursor=${cursor}`)
    );
    expect(second.status).toBe(200);
    expect(second.body.hasMore).toBe(false);
    expect(second.body.nextCursor).toBeNull();
    const where = prismaMock.moderationAppeal.findMany.mock.calls[1][0].where;
    expect(where.AND).toBeTruthy();
  });

  it('returns the evidence snapshot timestamp and audits the view', async () => {
    authAs();
    prismaMock.report.findUnique.mockResolvedValue({
      id: 'r1',
      evidence: { snapshotAt: '2026-12-06T12:00:00.000Z', messages: [{ id: 'm1' }] },
    });

    const res = await asMod(request(app).get('/api/v1/moderation/reports/r1/evidence'));

    expect(res.status).toBe(200);
    expect(res.body.data.snapshotAt).toBe('2026-12-06T12:00:00.000Z');
    expect(prismaMock.moderationAction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'EVIDENCE_VIEWED', targetId: 'r1' }),
      })
    );
  });

  it('reuses the current TOTP step on reauth and rejects an older code as replay', async () => {
    authAs();
    const code = totpCode(MOD_SECRET);
    const step = Math.floor(Date.now() / 30000);
    prismaMock.moderator.findUnique.mockResolvedValue(mod({ lastTotpStep: step }));
    const reused = await asMod(request(app).post('/api/v1/moderation/auth/reauth')).send({
      password: 'pass',
      code,
    });
    expect(reused.status).toBe(200);
    expect(prismaMock.moderator.updateMany).not.toHaveBeenCalled();

    prismaMock.moderator.findUnique.mockResolvedValue(mod({ lastTotpStep: step + 1 }));
    const replay = await asMod(request(app).post('/api/v1/moderation/auth/reauth')).send({
      password: 'pass',
      code,
    });
    expect(replay.status).toBe(401);
    expect(prismaMock.moderatorAuthEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ event: 'REAUTH_FAILED', reason: 'bad_code' }),
      })
    );
  });

  it('accepts a fresh recovery code and rejects one already consumed', async () => {
    authAs();
    prismaMock.moderatorSession.update.mockResolvedValue({});
    prismaMock.moderator.findUnique.mockResolvedValue(mod({ totpSecretEnc: null }));
    prismaMock.moderator.updateMany.mockResolvedValueOnce({ count: 0 });

    const consumed = await asMod(request(app).post('/api/v1/moderation/auth/reauth')).send({
      password: 'pass',
      code: 'AAAA-BBBB',
    });
    expect(consumed.status).toBe(401);
    expect(prismaMock.moderator.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ recoveryCodeHashes: { equals: expect.any(Array) } }),
      })
    );

    prismaMock.moderator.updateMany.mockResolvedValueOnce({ count: 1 });
    const ok = await asMod(request(app).post('/api/v1/moderation/auth/reauth')).send({
      password: 'pass',
      code: 'AAAA-BBBB',
    });
    expect(ok.status).toBe(200);
    expect(prismaMock.moderatorSession.update).toHaveBeenCalled();
  });

  it('returns a null session when /me runs without a moderator session row', async () => {
    const { json } = await invoke(ModerationController.me, {
      moderator: { id: 'm1', email: 'mod@example.test' },
    });
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ session: null, id: 'm1' }),
      })
    );
  });

  it('returns a null snapshot for missing evidence and for evidence without one', async () => {
    authAs();
    prismaMock.report.findUnique.mockResolvedValueOnce({ id: 'r1', evidence: null });
    const none = await asMod(request(app).get('/api/v1/moderation/reports/r1/evidence'));
    expect(none.status).toBe(200);
    expect(none.body.data).toEqual({ reportId: 'r1', evidence: null, snapshotAt: null });

    prismaMock.report.findUnique.mockResolvedValueOnce({
      id: 'r1',
      evidence: { messages: [{ id: 'm1' }] },
    });
    const noSnapshot = await asMod(request(app).get('/api/v1/moderation/reports/r1/evidence'));
    expect(noSnapshot.status).toBe(200);
    expect(noSnapshot.body.data.snapshotAt).toBeNull();
    expect(noSnapshot.body.data.evidence).toEqual({ messages: [{ id: 'm1' }] });

    prismaMock.report.findUnique.mockResolvedValueOnce({
      id: 'r1',
      evidence: { snapshotAt: undefined },
    });
    const undefinedSnapshot = await asMod(
      request(app).get('/api/v1/moderation/reports/r1/evidence')
    );
    expect(undefinedSnapshot.status).toBe(200);
    expect(undefinedSnapshot.body.data.snapshotAt).toBeNull();
  });

  it('falls back to the current time when a claimed report disappears from the transaction', async () => {
    authAs();
    prismaMock.report.findUnique
      .mockResolvedValueOnce({ id: 'r1', readAt: NOW })
      .mockResolvedValueOnce(null);
    prismaMock.report.updateMany.mockResolvedValue({ count: 0 });

    const before = Date.now();
    const res = await asMod(request(app).post('/api/v1/moderation/reports/r1/read'));
    expect(res.status).toBe(200);
    expect(res.body.data.readAt).not.toBe(NOW.toISOString());
    expect(Date.parse(res.body.data.readAt)).toBeGreaterThanOrEqual(before);
  });

  it('defaults a missing body to an empty object on every moderation write', async () => {
    authAsReauthenticated();
    prismaMock.report.findUnique.mockResolvedValue(null);

    const cases = [
      [ModerationController.resolveReport, { params: { id: 'r1' } }],
      [ModerationController.dismissReport, { params: { id: 'r1' } }],
      [ModerationController.hideMessage, { params: { id: 'm1' } }],
      [ModerationController.hideEvent, { params: { id: 'e1' } }],
      [ModerationController.decideAppeal, { params: { id: 'ap1', decision: 'accept' } }],
    ] as const;
    for (const [fn, extra] of cases) {
      const { status } = await invoke(fn, { moderator: { id: 'm1' }, body: undefined, ...extra });
      expect(status).toHaveBeenCalledWith(404);
    }
  });

  it('falls back after losing the TOTP claim and audits an expired challenge owner', async () => {
    const challengeToken = await startChallenge();
    const step = Math.floor(Date.now() / 30000);
    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValue({
      id: 'ch1', moderatorId: 'm1', attempts: 0, usedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });
    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod({ lastTotpStep: step - 1 }));
    prismaMock.moderator.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.moderatorMfaChallenge.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });

    const race = await request(app)
      .post('/api/v1/moderation/auth/mfa')
      .send({ challengeToken, code: totpCode(MOD_SECRET) });
    expect(race.status).toBe(401);
    expect(race.body.code).toBe('MFA_INVALID');
    expect(prismaMock.moderator.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lastTotpStep: step } })
    );

    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValue(null);
    prismaMock.moderator.findUnique.mockResolvedValue(mod());
    const expired = await request(app)
      .post('/api/v1/moderation/auth/mfa')
      .send({ challengeToken, code: '000000' });
    expect(expired.status).toBe(401);
    expect(expired.body.code).toBe('MFA_CHALLENGE_INVALID');
    expect(prismaMock.moderatorAuthEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ reason: 'challenge_invalid' }),
      })
    );
  });

  it('writes a null audit IP for login and MFA failures', async () => {
    authAs();
    const challengeToken = generateModeratorChallenge('m1', 'ch1');
    prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
    prismaMock.moderatorMfaChallenge.updateMany.mockResolvedValue({ count: 1 });

    const login = await invoke(ModerationController.login, {
      body: { email: 'mod@example.test', password: 'wrong' }, headers: {},
    });
    expect(login.status).toHaveBeenCalledWith(401);

    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValueOnce(null);
    prismaMock.moderator.findUnique.mockResolvedValue(mod());
    const owner = await invoke(ModerationController.mfa, {
      body: { challengeToken, code: '000000' }, headers: {},
    });
    expect(owner.status).toHaveBeenCalledWith(401);

    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValueOnce({
      id: 'ch1', moderatorId: 'm1', attempts: 0, usedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });
    prismaMock.moderator.findUnique.mockResolvedValue(mod());
    const badCode = await invoke(ModerationController.mfa, {
      body: { challengeToken, code: '000000' }, headers: {},
    });
    expect(badCode.status).toHaveBeenCalledWith(401);

    const audits = auditSpy.mock.calls;
    const auditCount = audits.length;
    expect(auditCount).toBe(3);
    for (const [call] of audits) expect(call.ip).toBeNull();

    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValueOnce(null);
    prismaMock.moderator.findUnique.mockResolvedValueOnce(null);
    const unknownOwner = await invoke(ModerationController.mfa, {
      body: { challengeToken, code: '000000' }, headers: {},
    });
    expect(unknownOwner.status).toHaveBeenCalledWith(401);
    expect(unknownOwner.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'MFA_CHALLENGE_INVALID' })
    );
    expect(auditSpy.mock.calls.length).toBe(auditCount);
  });

  it('writes a null audit IP for both reauth outcomes', async () => {
    authAs();
    const moderator = { id: 'm1', email: 'mod@example.test', name: 'Moderator' };
    const moderatorSession = { id: 's1' };
    prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
    prismaMock.moderatorSession.update.mockResolvedValue({});

    const failed = await invoke(ModerationController.reauth, {
      body: { password: 'wrong', code: '000000' },
      moderator, moderatorSession, headers: {},
    });
    expect(failed.status).toHaveBeenCalledWith(401);

    prismaMock.moderator.updateMany.mockResolvedValue({ count: 1 });
    const succeeded = await invoke(ModerationController.reauth, {
      body: { password: 'pass', code: totpCode(MOD_SECRET) },
      moderator, moderatorSession, headers: {},
    });
    expect(succeeded.status).toHaveBeenCalledWith(200);

    const audits = auditSpy.mock.calls;
    expect(audits.length).toBe(2);
    for (const [call] of audits) expect(call.ip).toBeNull();
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0][0].ip).toBeNull();
  });

  it('writes a null audit IP for session revocation', async () => {
    authAs();
    const moderator = { id: 'm1', email: 'mod@example.test', name: 'Moderator' };
    const moderatorSession = { id: 's1' };
    prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
    prismaMock.moderatorSession.updateMany.mockResolvedValue({ count: 1 });

    expect((await invoke(ModerationController.logout, {
      moderator, moderatorSession, headers: {},
    })).status).toHaveBeenCalledWith(200);
    expect((await invoke(ModerationController.revokeSession, {
      moderator, params: { id: 's2' }, headers: {},
    })).status).toHaveBeenCalledWith(200);
    expect((await invoke(ModerationController.revokeOtherSessions, {
      moderator, moderatorSession, headers: {},
    })).status).toHaveBeenCalledWith(200);

    const audits = auditSpy.mock.calls;
    expect(audits.length).toBe(3);
    for (const [call] of audits) expect(call.ip).toBeNull();
  });

  it('resolves an event report whose event disappeared without a hidden id', async () => {
    authAsReauthenticated();
    prismaMock.report.findUnique.mockResolvedValue(report({ targetType: 'EVENT', targetId: 'e1' }));
    prismaMock.report.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.event.findUnique
      .mockResolvedValueOnce({ id: 'e1', hiddenAt: null })
      .mockResolvedValueOnce(null);
    prismaMock.user.findUnique.mockResolvedValue(person('u1', 'Reporter'));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', createdAt: NOW });

    const res = await asMod(
      request(app).post('/api/v1/moderation/reports/r1/resolve')
    ).send({ hideTarget: true });
    expect(res.status).toBe(200);
    expect(prismaMock.event.update).not.toHaveBeenCalled();
    expect(prismaMock.moderationAction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'REPORT_RESOLVED' }),
      })
    );
  });

  it('suspends for seven days by default and clamps a bad auth-events limit', async () => {
    authAsReauthenticated();
    prismaMock.report.findUnique.mockResolvedValue(report({ targetType: 'MESSAGE', targetId: 'msg1' }));
    prismaMock.report.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUnique
      .mockResolvedValueOnce(person('u2', 'Member Two'))
      .mockResolvedValueOnce(person('u1', 'Reporter'));
    prismaMock.user.update.mockResolvedValue({});
    prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', createdAt: NOW });

    const suspended = await asMod(
      request(app).post('/api/v1/moderation/reports/r1/resolve')
    ).send({ suspendUserId: 'u2' });
    expect(suspended.status).toBe(200);
    const update = prismaMock.user.update.mock.calls[0][0];
    const days = (update.data.suspendedUntil.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7.01);

    prismaMock.moderatorAuthEvent.findMany.mockResolvedValue([]);
    expect((await asMod(request(app).get('/api/v1/moderation/auth-events'))).status).toBe(200);
    expect(prismaMock.moderatorAuthEvent.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ take: 100 })
    );
    expect(
      (await asMod(request(app).get('/api/v1/moderation/auth-events?limit=abc'))).status
    ).toBe(200);
    expect(prismaMock.moderatorAuthEvent.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ take: 100 })
    );
  });

  it('reports no oldest pending report when the queue is empty', async () => {
    authAs();
    prismaMock.report.findFirst.mockResolvedValue(null);
    const res = await asMod(request(app).get('/api/v1/moderation/stats'));
    expect(res.status).toBe(200);
    expect(res.body.data.oldestPendingReportAt).toBeNull();
  });
});
