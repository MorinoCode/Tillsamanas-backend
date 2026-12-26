import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, config } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { NOW, user, registrationBody } from '../controllers/support/fixtures';
import { authHeader, loginAs } from '../controllers/support/http';
import { COMMUNITY_GUIDELINES_VERSION } from '../../src/services/guidelines';

describe('auth lifecycle hardening', () => {
  it('change-password invalidates pending reset tokens and email-change requests under the user lock', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce(user({ password: 'hash:correct' }));

    const res = await request(app)
      .post('/api/v1/auth/change-password')
      .set(authHeader(token))
      .send({ currentPassword: 'correct', newPassword: 'new-secret' });

    expect(res.status).toBe(200);
    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining('pg_advisory_xact_lock')]),
      'u1'
    );
    expect(prismaMock.authToken.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', type: 'PASSWORD_RESET', usedAt: null },
      data: { usedAt: expect.any(Date) },
    });
    expect(prismaMock.emailChangeRequest.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
    expect(prismaMock.session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'u1', revokedAt: null, id: { not: 's1' } },
      })
    );
  });

  it('change-password does not write a hash onto an erased account', async () => {
    for (const rows of [[{ deletedAt: NOW }], []]) {
      const token = loginAs();
      prismaMock.user.findUnique.mockResolvedValueOnce(user({ password: 'hash:correct' }));
      prismaMock.$queryRaw
        .mockResolvedValueOnce([{ locked: true }])
        .mockResolvedValueOnce(rows);
      const res = await request(app)
        .post('/api/v1/auth/change-password')
        .set(authHeader(token))
        .send({ currentPassword: 'correct', newPassword: 'new-secret' });
      expect(res.status).toBe(404);
      expect(prismaMock.user.update).not.toHaveBeenCalled();
    }
  });

  it('change-password drops a stale request when a reset changed the password first', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce(user({ password: 'hash:correct' }));
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ deletedAt: null, password: 'hash:reset' }]);
    const res = await request(app)
      .post('/api/v1/auth/change-password')
      .set(authHeader(token))
      .send({ currentPassword: 'correct', newPassword: 'new-secret' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('PASSWORD_CHANGED');
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('reset-password rejects tokens for a deleted or vanished account and serializes active resets', async () => {
    for (const state of [null, user({ deletedAt: NOW })]) {
      prismaMock.authToken.findUnique.mockResolvedValueOnce({ userId: 'u1' });
      prismaMock.user.findUnique.mockResolvedValueOnce(state);
      const res = await request(app)
        .post('/api/v1/auth/reset-password')
        .send({ token: 'x'.repeat(20), password: 'new-secret' });
      expect(res.status).toBe(400);
    }
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.emailChangeRequest.deleteMany).not.toHaveBeenCalled();

    // A token consumed by a concurrent rotation or account change loses.
    prismaMock.authToken.findUnique.mockResolvedValueOnce({ userId: 'u1' });
    prismaMock.user.findUnique.mockResolvedValueOnce(user());
    prismaMock.authToken.updateMany.mockResolvedValueOnce({ count: 0 });
    const stale = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 's'.repeat(20), password: 'new-secret' });
    expect(stale.status).toBe(400);
    expect(prismaMock.user.update).not.toHaveBeenCalled();

    prismaMock.authToken.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.authToken.findUnique.mockResolvedValueOnce({ userId: 'u1' });
    prismaMock.user.findUnique.mockResolvedValueOnce(user());
    const ok = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'y'.repeat(20), password: 'new-secret' });
    expect(ok.status).toBe(200);
    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining('pg_advisory_xact_lock')]),
      'u1'
    );
    expect(prismaMock.emailChangeRequest.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
  });

  it('verify-email rejects a token when its account vanished or was erased', async () => {
    for (const state of [null, user({ deletedAt: NOW })]) {
      prismaMock.authToken.updateMany.mockResolvedValueOnce({ count: 1 });
      prismaMock.authToken.findUnique.mockResolvedValueOnce({ userId: 'u1' });
      prismaMock.user.findUnique.mockResolvedValueOnce(state);
      const res = await request(app)
        .post('/api/v1/auth/verify-email')
        .send({ token: 'x'.repeat(20) });
      expect(res.status).toBe(400);
    }
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('forgot-password mints nothing when the account is erased or changes email mid-flight', async () => {
    prismaMock.user.findFirst.mockResolvedValueOnce(user());
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'u1', email: 'u1@example.test', deletedAt: NOW }]);
    const erased = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'u1@example.test' });
    expect(erased.status).toBe(200);
    expect(prismaMock.user.findFirst).toHaveBeenCalledWith({
      where: { email: { equals: 'u1@example.test', mode: 'insensitive' }, deletedAt: null },
      select: { id: true, email: true },
    });

    prismaMock.user.findFirst.mockResolvedValueOnce(user());
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'u1', email: 'other@example.test', deletedAt: null }]);
    const changed = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'u1@example.test' });
    expect(changed.status).toBe(200);
    expect(prismaMock.authToken.create).not.toHaveBeenCalled();
    expect(prismaMock.emailOutbox.createMany).not.toHaveBeenCalled();
  });

  it('logout and logout-all revoke sessions without touching password reset tokens', async () => {
    const token = loginAs();
    prismaMock.session.findFirst.mockResolvedValue({ id: 's1', userId: 'u1' });
    const logout = await request(app)
      .post('/api/v1/auth/logout')
      .set(authHeader(token))
      .send({ refreshToken: 'r'.repeat(20) });
    expect(logout.status).toBe(200);
    expect(prismaMock.session.updateMany).toHaveBeenCalled();
    expect(prismaMock.authToken.updateMany).not.toHaveBeenCalled();

    prismaMock.session.updateMany.mockClear();
    const all = await request(app)
      .post('/api/v1/auth/logout-all')
      .set(authHeader(token));
    expect(all.status).toBe(200);
    expect(prismaMock.session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1', revokedAt: null } })
    );
    expect(prismaMock.authToken.updateMany).not.toHaveBeenCalled();
  });

  it('registration compares a supplied guidelines version with the current one', async () => {
    const stale = await request(app)
      .post('/api/v1/auth/register')
      .send({ ...registrationBody(), guidelinesVersion: '2020-01-01' });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      success: false,
      code: 'GUIDELINES_OUTDATED',
      currentVersion: COMMUNITY_GUIDELINES_VERSION,
    });
    expect(prismaMock.user.create).not.toHaveBeenCalled();

    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.user.create.mockResolvedValue(user());
    const current = await request(app)
      .post('/api/v1/auth/register')
      .send({ ...registrationBody(), guidelinesVersion: COMMUNITY_GUIDELINES_VERSION });
    expect(current.status).toBe(201);
  });

  it('rejects a cross-site Origin on cookie-setting auth routes and allows a configured one', async () => {
    for (const path of ['/api/v1/auth/register', '/api/v1/auth/login']) {
      const res = await request(app)
        .post(path)
        .set('Origin', 'https://evil.example')
        .send({});
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('CSRF_REJECTED');
    }

    prismaMock.user.findFirst.mockResolvedValue(user());
    const allowed = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', config.corsOrigin[0])
      .send({ email: 'u1@example.test', password: 'correct' });
    expect(allowed.status).toBe(200);
  });

  it('login drops the session when the account is erased mid-flight', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'u1', deletedAt: NOW }]);
    const loginDeleted = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });
    expect(loginDeleted.status).toBe(401);
    // Login must serialize on the same per-user advisory lock as erasure, not
    // a row lock that conflicts with the new-device SecurityEvent FK insert.
    const [lockStrings, lockKey] = prismaMock.$queryRaw.mock.calls[0];
    expect(lockStrings.join('?')).toContain('pg_advisory_xact_lock');
    expect(lockKey).toBe('u1');

    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([]);
    const loginGone = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });
    expect(loginGone.status).toBe(401);
    expect(prismaMock.session.create).not.toHaveBeenCalled();
    expect(prismaMock.knownDevice.findUnique).not.toHaveBeenCalled();
  });
});
