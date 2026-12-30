import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, bcryptMock, config, ioMock } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, user, registrationBody } from './support/fixtures';
import { authHeader, loginAs } from './support/http';
import { createHash } from 'node:crypto';
import { COMMUNITY_GUIDELINES_VERSION } from '../../src/services/guidelines';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { verifyToken } from '../../src/utils/jwt';
import { invokeController } from './support/invoke';
import { authCounters } from '../../src/services/authMetrics';

describe('auth', () => {
  it('advertises body refresh when cookie mode is off', async () => {
    expect(config.authRefreshCookie).toBe(false);
    const res = await request(app)
      .get('/api/v1/auth/capabilities')
      .set('Origin', config.corsOrigin[0]);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toEqual({
      refreshTransport: 'body',
      cookie: null,
      cors: {
        credentials: false,
        requestOriginAllowed: true,
        allowedOrigins: config.corsOrigin,
      },
    });
  });

  it('rejects invalid registration bodies, unknown cities, duplicate and raced accounts', async () => {
    const invalid = await request(app).post('/api/v1/auth/register').send({ email: 'bad' });
    expect(invalid.status).toBe(400);

    const badCity = await request(app)
      .post('/api/v1/auth/register')
      .send({ ...registrationBody(), city: 'Atlantis' });
    expect(badCity.status).toBe(400);

    prismaMock.user.findFirst.mockResolvedValue({ id: 'u1' });
    const duplicate = await request(app).post('/api/v1/auth/register').send(registrationBody());
    expect(duplicate.status).toBe(409);

    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.user.create.mockRejectedValue({ code: 'P2002' });
    const raced = await request(app).post('/api/v1/auth/register').send(registrationBody());
    expect(raced.status).toBe(409);
  });

  it('registers, creates a session and queues verification', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.user.create.mockResolvedValue(
      user({ id: 'u9', email: 'new@example.test', name: 'New Member', city: 'Stockholm' })
    );
    const res = await request(app)
      .post('/api/v1/auth/register')
      .set('user-agent', 'Test Browser')
      .send(registrationBody());
    expect(res.status).toBe(201);
    expect(res.body.data.token).toBeTruthy();
    expect(res.body.data.refreshToken).toBeTruthy();
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.body.data.user.email).toBe('new@example.test');
    expect(prismaMock.session.create).toHaveBeenCalled();
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ kind: 'auth_verify' })] })
    );
  });

  it('registers with email and password alone and leaves name and age for onboarding', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.user.create.mockResolvedValue(user({ name: '', age: null, city: '', interests: '' }));
    const { name: _name, age: _age, ...body } = registrationBody() as Record<string, unknown>;
    const res = await request(app).post('/api/v1/auth/register').send(body);
    expect(res.status).toBe(201);
    expect(prismaMock.user.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ name: '', age: null }),
    });

    const minor = await request(app)
      .post('/api/v1/auth/register')
      .send({ ...body, age: 15 });
    expect(minor.status).toBe(400);
  });

  it('records or rejects a guidelines version', async () => {
    const token = loginAs();
    const anonymous = await request(app)
      .post('/api/v1/auth/accept-guidelines')
      .send({ version: COMMUNITY_GUIDELINES_VERSION });
    expect(anonymous.status).toBe(401);

    const missing = await request(app)
      .post('/api/v1/auth/accept-guidelines')
      .set(authHeader(token))
      .send({});
    expect(missing.status).toBe(400);

    const stale = await request(app)
      .post('/api/v1/auth/accept-guidelines')
      .set(authHeader(token))
      .send({ version: 'old' });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      success: false,
      code: 'GUIDELINES_OUTDATED',
      currentVersion: COMMUNITY_GUIDELINES_VERSION,
    });

    prismaMock.user.update.mockResolvedValue(
      user({ guidelinesVersion: COMMUNITY_GUIDELINES_VERSION })
    );
    const ok = await request(app)
      .post('/api/v1/auth/accept-guidelines')
      .set(authHeader(token))
      .send({ version: COMMUNITY_GUIDELINES_VERSION });
    expect(ok.status).toBe(200);
    expect(ok.body.data.guidelinesVersion).toBe(COMMUNITY_GUIDELINES_VERSION);
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: {
        guidelinesVersion: COMMUNITY_GUIDELINES_VERSION,
        guidelinesAcceptedAt: expect.any(Date),
      },
    });
  });

  it('rejects bad, unknown, deleted, wrong-password and suspended logins', async () => {
    const bad = await request(app).post('/api/v1/auth/login').send({ email: 'bad' });
    expect(bad.status).toBe(400);
    const before = authCounters().unauthorized;

    prismaMock.user.findFirst.mockResolvedValueOnce(null);
    const unknown = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'none@example.test', password: 'secret' });
    expect(unknown.status).toBe(401);

    prismaMock.user.findFirst.mockResolvedValueOnce(user({ deletedAt: NOW }));
    const deleted = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'secret' });
    expect(deleted.status).toBe(401);

    prismaMock.user.findFirst.mockResolvedValueOnce(user({ password: 'hash:other' }));
    const wrong = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'secret' });
    expect(wrong.status).toBe(401);
    expect(authCounters().unauthorized).toBe(before + 3);

    prismaMock.user.findFirst.mockResolvedValueOnce(
      user({ suspendedAt: NOW, suspendedUntil: null })
    );
    const suspended = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });
    expect(suspended.status).toBe(403);
    expect(suspended.body.code).toBe('ACCOUNT_SUSPENDED');
  });

  it('logs in with a session and records the device', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'u1', deletedAt: null, password: 'hash:correct' }]);
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'U1@Example.test', password: 'correct' });
    expect(res.status).toBe(200);
    expect(res.body.data.token).toBeTruthy();
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.body.data.user.email).toBe('u1@example.test');
    expect(prismaMock.knownDevice.findUnique).toHaveBeenCalled();
  });

  it('drops an in-flight password login when the password hash changed before the lock', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'u1', deletedAt: null, password: 'hash:rotated' }]);
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });
    expect(res.status).toBe(401);
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });

  it('answers password-forgot identically for known and unknown addresses', async () => {
    const invalid = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'bad' });
    expect(invalid.status).toBe(400);

    prismaMock.user.findFirst.mockResolvedValueOnce(null);
    const unknown = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'none@example.test' });
    expect(unknown.status).toBe(200);

    prismaMock.user.findFirst.mockResolvedValueOnce(user());
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'u1', email: 'u1@example.test', deletedAt: null }]);
    const known = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'u1@example.test', lang: 'fa' });
    expect(known.status).toBe(200);
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ kind: 'auth_reset' })] })
    );
  });

  it('resets a password only with a live token', async () => {
    const invalid = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'too-short', password: 'long-enough' });
    expect(invalid.status).toBe(400);

    prismaMock.authToken.findUnique.mockResolvedValueOnce(null);
    const unknown = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'x'.repeat(20), password: 'long-enough' });
    expect(unknown.status).toBe(400);

    prismaMock.authToken.findUnique.mockResolvedValueOnce({ userId: 'u1' });
    prismaMock.user.findUnique.mockResolvedValueOnce(user());
    prismaMock.authToken.updateMany.mockResolvedValueOnce({ count: 0 });
    const expired = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'x'.repeat(20), password: 'long-enough' });
    expect(expired.status).toBe(400);

    prismaMock.authToken.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.authToken.findUnique.mockResolvedValue({ userId: 'u1' });
    prismaMock.user.findUnique.mockResolvedValueOnce(user());
    const ok = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'x'.repeat(20), password: 'long-enough' });
    expect(ok.status).toBe(200);
    expect(prismaMock.user.update).toHaveBeenCalled();
    expect(prismaMock.emailChangeRequest.deleteMany).toHaveBeenCalled();
  });

  it('verifies email only once', async () => {
    prismaMock.authToken.updateMany.mockResolvedValueOnce({ count: 0 });
    const invalid = await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ token: 'x'.repeat(20) });
    expect(invalid.status).toBe(400);

    prismaMock.authToken.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.findUnique.mockResolvedValueOnce(user());
    const ok = await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ token: 'x'.repeat(20) });
    expect(ok.status).toBe(200);
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { isVerified: true },
    });
  });

  it('resends verification only for an existing unverified member', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    const missing = await request(app)
      .post('/api/v1/auth/resend-verification')
      .set(authHeader(token))
      .send({});
    expect(missing.status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ isVerified: true, email: 'u1@example.test' })
    );
    const verified = await request(app)
      .post('/api/v1/auth/resend-verification')
      .set(authHeader(token))
      .send({});
    expect(verified.status).toBe(200);
    expect(verified.body.alreadyVerified).toBe(true);

    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ isVerified: false, email: 'u1@example.test' })
    );
    const sent = await request(app)
      .post('/api/v1/auth/resend-verification')
      .set(authHeader(token))
      .send({ lang: 'sv' });
    expect(sent.status).toBe(200);
    expect(sent.body.sent).toBe(true);
  });

  it('rotates a refresh token and rejects unknown, deleted or suspended owners', async () => {
    const invalid = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: 'short' });
    expect(invalid.status).toBe(400);

    prismaMock.session.findFirst.mockResolvedValueOnce(null);
    const unknown = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: 'x'.repeat(20) });
    expect(unknown.status).toBe(401);

    prismaMock.session.findFirst.mockResolvedValue({
      id: 's1',
      userId: 'u1',
      tokenHash: createHash('sha256').update('x'.repeat(20)).digest('hex'),
      tokenGeneration: 0,
      previousTokenHash: null,
      replayTokenUntil: null,
      revokedAt: null,
      lastUsedAt: new Date(),
      idleExpiresAt: new Date(Date.now() + 60 * 60_000),
      absoluteExpiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      expiresAt: new Date(Date.now() + 60_000),
    });
    prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    const gone = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: 'x'.repeat(20) });
    expect(gone.status).toBe(401);

    prismaMock.user.findUnique.mockResolvedValueOnce(user({ suspendedAt: NOW, suspendedUntil: null }));
    const suspended = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: 'x'.repeat(20) });
    expect(suspended.status).toBe(401);

    prismaMock.session.findFirst.mockResolvedValue({
      id: 's1',
      userId: 'u1',
      tokenHash: createHash('sha256').update('x'.repeat(20)).digest('hex'),
      tokenGeneration: 0,
      previousTokenHash: null,
      replayTokenUntil: null,
      revokedAt: null,
      lastUsedAt: new Date(),
      idleExpiresAt: new Date(Date.now() + 60 * 60_000),
      absoluteExpiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      expiresAt: new Date(Date.now() + 60_000),
    });
    prismaMock.user.findUnique.mockResolvedValueOnce(user());
    const ok = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: 'x'.repeat(20) });
    expect(ok.status).toBe(200);
    expect(ok.body.data.refreshToken).toBeTruthy();
  });

  it('logs out with either or both credentials', async () => {
    const token = loginAs();
    const res = await request(app)
      .post('/api/v1/auth/logout')
      .set(authHeader(token))
      .send({ refreshToken: 'r'.repeat(20) });
    expect(res.status).toBe(200);
    // Both credentials identify a session: the bearer revokes the access
    // session, the refresh token revokes the refresh family.
    expect(prismaMock.session.updateMany).toHaveBeenCalledTimes(2);
  });

  it('logs out from all devices', async () => {
    const token = loginAs();
    const res = await request(app)
      .post('/api/v1/auth/logout-all')
      .set(authHeader(token));
    expect(res.status).toBe(200);
    expect(prismaMock.session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1', revokedAt: null } })
    );
    expect(res.body.data).toEqual({ revoked: 1, current: true });
    expect(prismaMock.securityEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'u1',
        event: 'SESSIONS_REVOKED',
        metadata: { revoked: 1, scope: 'all' },
      }),
    });
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u1', {});
  });

  it('signs out all devices when no socket server is attached', async () => {
    const original = ioMock.io;
    (ioMock as { io: typeof ioMock.io | null }).io = null;
    try {
      const token = loginAs();
      const res = await request(app)
        .post('/api/v1/auth/logout-all')
        .set(authHeader(token));
      expect(res.status).toBe(200);
      expect(ioMock.disconnectSessionSockets).not.toHaveBeenCalled();
    } finally {
      (ioMock as { io: typeof ioMock.io }).io = original;
    }
  });

  it('rejects change-password validation, a missing user and a wrong current password', async () => {
    const token = loginAs();
    const same = await request(app)
      .post('/api/v1/auth/change-password')
      .set(authHeader(token))
      .send({ currentPassword: 'secret', newPassword: 'secret' });
    expect(same.status).toBe(400);

    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    const missing = await request(app)
      .post('/api/v1/auth/change-password')
      .set(authHeader(token))
      .send({ currentPassword: 'secret', newPassword: 'new-secret' });
    expect(missing.status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValueOnce(user({ password: 'hash:other' }));
    const wrong = await request(app)
      .post('/api/v1/auth/change-password')
      .set(authHeader(token))
      .send({ currentPassword: 'secret', newPassword: 'new-secret' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('INVALID_CURRENT_PASSWORD');
  });

  it('changes the password, revokes other sessions and audits the event', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user({ password: 'hash:correct' }));
    prismaMock.session.updateMany.mockResolvedValue({ count: 2 });
    const res = await request(app)
      .post('/api/v1/auth/change-password')
      .set(authHeader(token))
      .send({ currentPassword: 'correct', newPassword: 'new-secret' });
    expect(res.status).toBe(200);
    expect(res.body.data.revokedOtherSessions).toBe(2);
    expect(prismaMock.securityEvent.create).toHaveBeenCalled();
  });

  it('maps every confirm-email-change outcome to its response', async () => {
    const token = 'x'.repeat(20);
    const body = { token };
    const tokenHash = createHash('sha256').update(token).digest('hex');
    prismaMock.emailChangeRequest.findFirst.mockResolvedValueOnce(null);
    expect((await request(app).post('/api/v1/auth/confirm-email-change').send(body)).status).toBe(400);

    prismaMock.emailChangeRequest.findFirst.mockResolvedValueOnce({
      id: 'ec1', userId: 'u1', oldTokenHash: tokenHash, newTokenHash: 'other',
      oldConfirmedAt: null, newConfirmedAt: null,
    });
    prismaMock.emailChangeRequest.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await request(app).post('/api/v1/auth/confirm-email-change').send(body)).status).toBe(400);

    prismaMock.emailChangeRequest.findFirst.mockResolvedValueOnce({
      id: 'ec1', userId: 'u1', oldTokenHash: tokenHash, newTokenHash: 'other',
      oldConfirmedAt: NOW, newConfirmedAt: NOW,
    });
    prismaMock.emailChangeRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.emailChangeRequest.findUnique.mockResolvedValueOnce({
      id: 'ec1', oldConfirmedAt: NOW, newConfirmedAt: NOW, oldEmail: 'old@example.test', newEmail: 'new@example.test',
    });
    prismaMock.emailChangeRequest.deleteMany.mockResolvedValueOnce({ count: 0 });
    expect((await request(app).post('/api/v1/auth/confirm-email-change').send(body)).status).toBe(400);

    prismaMock.emailChangeRequest.findFirst.mockResolvedValueOnce({
      id: 'ec1', userId: 'u1', oldTokenHash: tokenHash, newTokenHash: 'other',
      oldConfirmedAt: null, newConfirmedAt: null,
    });
    prismaMock.emailChangeRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.emailChangeRequest.findUnique.mockResolvedValueOnce({
      id: 'ec1', oldConfirmedAt: NOW, newConfirmedAt: null, oldEmail: 'old@example.test', newEmail: 'new@example.test',
    });
    const pending = await request(app).post('/api/v1/auth/confirm-email-change').send(body);
    expect(pending.status).toBe(200);
    expect(pending.body.data.pending).toBe(true);

    prismaMock.emailChangeRequest.findFirst.mockResolvedValueOnce({
      id: 'ec1', userId: 'u1', oldTokenHash: tokenHash, newTokenHash: 'other',
      oldConfirmedAt: null, newConfirmedAt: null,
      user: { id: 'u1', locale: 'en' },
    });
    prismaMock.emailChangeRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.emailChangeRequest.findUnique.mockResolvedValueOnce({
      id: 'ec1', oldConfirmedAt: NOW, newConfirmedAt: NOW, oldEmail: 'old@example.test', newEmail: 'new@example.test',
    });
    prismaMock.emailChangeRequest.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.user.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.session.updateMany.mockResolvedValueOnce({ count: 3 });
    const changed = await request(app).post('/api/v1/auth/confirm-email-change').send(body);
    expect(changed.status).toBe(200);
    expect(changed.body.data).toEqual({ changed: true, sessionsRevoked: 3 });
    expect(prismaMock.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'u1', email: 'old@example.test' },
      data: { email: 'new@example.test', isVerified: true, calendarTokenVersion: { increment: 1 } },
    }));
  });

  it('registers without a city and with string interests and languages', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.user.create.mockResolvedValue(user({ city: '' }));
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({
        ...registrationBody(),
        city: undefined,
        interests: 'music,art',
        languages: 'FA,EN',
      });
    expect(res.status).toBe(201);
    expect(prismaMock.user.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        city: '',
        latitude: null,
        longitude: null,
        interests: 'music,art',
        languages: 'FA,EN',
      }),
    });
  });

  it('joins array interests and languages on registration', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.user.create.mockResolvedValue(user());
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ ...registrationBody(), interests: ['music', 'art'], languages: ['FA', 'EN'] });
    expect(res.status).toBe(201);
    expect(prismaMock.user.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ interests: 'music,art', languages: 'FA,EN' }),
    });
  });

  it('issues a session for a member without an email and rejects a password-less login', async () => {
    prismaMock.user.findFirst.mockResolvedValueOnce(user({ email: null }));
    const noEmail = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });
    expect(noEmail.status).toBe(200);
    expect(noEmail.body.data.token).toBeTruthy();
    expect(verifyToken(noEmail.body.data.token).email).toBeUndefined();

    prismaMock.user.findFirst.mockResolvedValueOnce(user({ password: null }));
    const noPassword = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'secret' });
    expect(noPassword.status).toBe(401);
    expect(bcryptMock.compare).toHaveBeenCalledWith('secret', '');
  });

  it('logs out without a session and ignores a non-string refresh token', async () => {
    const anonymous = await request(app).post('/api/v1/auth/logout').send({});
    expect(anonymous.status).toBe(200);
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled();

    const token = loginAs();
    const odd = await request(app)
      .post('/api/v1/auth/logout')
      .set(authHeader(token))
      .send({ refreshToken: 123 });
    expect(odd.status).toBe(200);
    // A non-string refresh token is ignored, but the valid bearer still
    // identifies the session that must be revoked.
    expect(prismaMock.session.updateMany).toHaveBeenCalledTimes(1);
  });

  it('revokes the current session when logout is invoked with one', async () => {
    // The route is public, so this defensive branch is only reachable by calling
    // the controller directly with the session an authenticated caller would carry.
    const { json } = await invokeController(AuthController.logout, {
      user: { id: 'u1', sessionId: 's1' },
      body: {},
    });
    expect(prismaMock.session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 's1', revokedAt: null } })
    );
    expect(json).toHaveBeenCalledWith({ success: true, message: 'Signed out' });
  });

  it('rejects a password-less account and revokes all sessions without a session id', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce(user({ password: null }));
    const noPassword = await request(app)
      .post('/api/v1/auth/change-password')
      .set(authHeader(token))
      .send({ currentPassword: 'secret', newPassword: 'new-secret' });
    expect(noPassword.status).toBe(400);
    expect(bcryptMock.compare).toHaveBeenCalledWith('secret', '');

    // requireAuth rejects a token without a session id, so the no-session branch
    // is exercised by invoking the controller with that authenticated shape.
    prismaMock.user.findUnique.mockResolvedValueOnce(user({ password: 'hash:correct' }));
    prismaMock.session.updateMany.mockResolvedValueOnce({ count: 2 });
    const { json } = await invokeController(AuthController.changePassword, {
      user: { id: 'u1' },
      body: { currentPassword: 'correct', newPassword: 'new-secret' },
      ip: '127.0.0.1',
      get: () => undefined,
    });
    expect(prismaMock.session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1', revokedAt: null } })
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ data: { revokedOtherSessions: 2 } })
    );
  });

  it('reports zero revoked sessions when the email-change revoke returns no count', async () => {
    const token = 'y'.repeat(20);
    const tokenHash = createHash('sha256').update(token).digest('hex');
    prismaMock.emailChangeRequest.findFirst.mockResolvedValueOnce({
      id: 'ec1',
      userId: 'u1',
      oldTokenHash: tokenHash,
      newTokenHash: 'other',
      oldConfirmedAt: null,
      newConfirmedAt: null,
      user: { id: 'u1', locale: 'en' },
    });
    prismaMock.emailChangeRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.emailChangeRequest.findUnique.mockResolvedValueOnce({
      id: 'ec1',
      oldConfirmedAt: NOW,
      newConfirmedAt: NOW,
      oldEmail: 'old@example.test',
      newEmail: 'new@example.test',
    });
    prismaMock.emailChangeRequest.deleteMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.session.updateMany.mockResolvedValueOnce({});

    const res = await request(app)
      .post('/api/v1/auth/confirm-email-change')
      .send({ token });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ changed: true, sessionsRevoked: 0 });
  });
});
