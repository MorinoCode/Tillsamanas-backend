import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, bcryptMock, config, ioMock } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, user } from './support/fixtures';
import { authHeader, loginAs } from './support/http';

describe('account security', () => {
  it('lists sessions with the current one flagged', async () => {
    const token = loginAs();
    prismaMock.session.findMany.mockResolvedValue([
      { id: 's1', createdAt: NOW, lastUsedAt: NOW, userAgent: 'A' },
      { id: 's2', createdAt: NOW, lastUsedAt: NOW, userAgent: 'B' },
    ]);
    const res = await request(app).get('/api/v1/users/me/sessions').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data[0].current).toBe(true);
    expect(res.body.data[1].current).toBe(false);
  });

  it('revokes a session or returns 404 for an unknown/foreign id', async () => {
    const token = loginAs();
    prismaMock.session.updateMany.mockResolvedValueOnce({ count: 0 });
    const missing = await request(app)
      .delete('/api/v1/users/me/sessions/nope')
      .set(authHeader(token));
    expect(missing.status).toBe(404);
    expect(ioMock.disconnectSessionSockets).not.toHaveBeenCalled();

    prismaMock.session.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.securityEvent.create.mockResolvedValue({});
    const ok = await request(app)
      .delete('/api/v1/users/me/sessions/s2')
      .set(authHeader(token));
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ revoked: 1, current: false });
    expect(prismaMock.securityEvent.create).toHaveBeenCalled();
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u1', {
      onlySessionId: 's2',
    });
  });

  it('clears the refresh cookie and sockets when the current session is revoked', async () => {
    const original = config.authRefreshCookie;
    config.authRefreshCookie = true;
    const token = loginAs();
    prismaMock.session.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.securityEvent.create.mockResolvedValue({});
    try {
      const res = await request(app)
        .delete('/api/v1/users/me/sessions/s1')
        .set(authHeader(token));
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ revoked: 1, current: true });
      expect(String(res.headers['set-cookie'])).toContain('tills_refresh=;');
      expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u1', {
        onlySessionId: 's1',
      });
    } finally {
      config.authRefreshCookie = original;
    }
  });

  it('revokes all other sessions', async () => {
    const token = loginAs();
    prismaMock.session.updateMany.mockResolvedValue({ count: 4 });
    const res = await request(app)
      .post('/api/v1/users/me/sessions/revoke-others')
      .set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.revoked).toBe(4);
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u1', {
      keepSessionId: 's1',
    });
  });

  it('revokes other sessions when no socket server is attached', async () => {
    const token = loginAs();
    const original = ioMock.io;
    (ioMock as { io: typeof ioMock.io | null }).io = null;
    prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
    try {
      const single = await request(app)
        .delete('/api/v1/users/me/sessions/s2')
        .set(authHeader(token));
      expect(single.status).toBe(200);
      expect(ioMock.disconnectSessionSockets).not.toHaveBeenCalled();
      const res = await request(app)
        .post('/api/v1/users/me/sessions/revoke-others')
        .set(authHeader(token));
      expect(res.status).toBe(200);
      expect(res.body.data.revoked).toBe(1);
      expect(ioMock.disconnectSessionSockets).not.toHaveBeenCalled();
    } finally {
      (ioMock as { io: typeof ioMock.io }).io = original;
    }
  });

  it('validates, verifies the password and requests an email change', async () => {
    const token = loginAs();
    const invalid = await request(app)
      .post('/api/v1/users/me/email-change')
      .set(authHeader(token))
      .send({ newEmail: 'bad' });
    expect(invalid.status).toBe(400);

    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    expect((await request(app)
      .post('/api/v1/users/me/email-change')
      .set(authHeader(token))
      .send({ newEmail: 'new@example.test', currentPassword: 'correct' })).status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValue(
      user({ password: 'hash:correct', locale: 'sv' })
    );
    bcryptMock.compare.mockResolvedValueOnce(false);
    const wrong = await request(app)
      .post('/api/v1/users/me/email-change')
      .set(authHeader(token))
      .send({ newEmail: 'new@example.test', currentPassword: 'wrong' });
    expect(wrong.status).toBe(400);

    prismaMock.user.findUnique.mockResolvedValue(
      user({ password: 'hash:correct', locale: 'sv' })
    );
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.emailChangeRequest.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.emailChangeRequest.create.mockResolvedValue({ id: 'ec1' });
    const ok = await request(app)
      .post('/api/v1/users/me/email-change')
      .set(authHeader(token))
      .send({ newEmail: 'NEW@Example.test', currentPassword: 'correct' });
    expect(ok.status).toBe(200);
    expect(prismaMock.emailChangeRequest.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ newEmail: 'new@example.test', oldEmail: 'u1@example.test' }),
    }));
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalledTimes(2);
  });

  it('treats a legacy account with no password hash as a wrong password', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user({ password: null, locale: 'en' }));
    const res = await request(app)
      .post('/api/v1/users/me/email-change')
      .set(authHeader(token))
      .send({ newEmail: 'new@example.test', currentPassword: 'correct' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Current password is incorrect');
    expect(bcryptMock.compare).toHaveBeenCalledWith('correct', '');
  });

  it('uses the requested language and falls back to English for a bad account locale', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ password: 'hash:correct', locale: 'en' })
    );
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.emailChangeRequest.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.emailChangeRequest.create.mockResolvedValue({ id: 'ec1' });
    prismaMock.emailOutbox.createMany.mockResolvedValue({ count: 1 });

    const explicit = await request(app)
      .post('/api/v1/users/me/email-change')
      .set(authHeader(token))
      .send({ newEmail: 'sv@example.test', currentPassword: 'correct', lang: 'sv' });
    expect(explicit.status).toBe(200);
    expect(
      prismaMock.emailOutbox.createMany.mock.calls.at(-2)![0].data[0].text
    ).toContain('/sv/auth/email-change?token=');

    prismaMock.user.findUnique.mockResolvedValue(
      user({ password: 'hash:correct', locale: 'de' })
    );
    prismaMock.emailChangeRequest.create.mockResolvedValue({ id: 'ec2' });
    const fallback = await request(app)
      .post('/api/v1/users/me/email-change')
      .set(authHeader(token))
      .send({ newEmail: 'en@example.test', currentPassword: 'correct' });
    expect(fallback.status).toBe(200);
    expect(
      prismaMock.emailOutbox.createMany.mock.calls.at(-2)![0].data[0].text
    ).toContain('/en/auth/email-change?token=');
  });

  it('maps security store and email-change failures to 500', async () => {
    const token = loginAs();
    prismaMock.session.findMany.mockRejectedValueOnce(new Error('db down'));
    expect((await request(app).get('/api/v1/users/me/sessions').set(authHeader(token))).status).toBe(500);

    prismaMock.session.updateMany.mockRejectedValueOnce(new Error('db down'));
    expect((await request(app).delete('/api/v1/users/me/sessions/s2').set(authHeader(token))).status).toBe(500);

    prismaMock.session.updateMany.mockRejectedValueOnce(new Error('db down'));
    expect((await request(app).post('/api/v1/users/me/sessions/revoke-others').set(authHeader(token))).status).toBe(500);

    prismaMock.user.findUnique.mockResolvedValue(user({ password: 'hash:correct', locale: 'en' }));
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.emailChangeRequest.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.emailChangeRequest.create.mockRejectedValueOnce(new Error('db down'));
    expect((await request(app)
      .post('/api/v1/users/me/email-change')
      .set(authHeader(token))
      .send({ newEmail: 'new@example.test', currentPassword: 'correct' })).status).toBe(500);
  });
});
