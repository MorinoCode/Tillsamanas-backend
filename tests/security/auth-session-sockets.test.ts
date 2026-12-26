import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { app, ioMock } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { user } from '../controllers/support/fixtures';
import { authHeader, loginAs } from '../controllers/support/http';
import { invokeController } from '../controllers/support/invoke';
import { AuthController } from '../../src/modules/auth/auth.controller';

function liveSession(raw: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 's1',
    userId: 'u1',
    tokenHash: createHash('sha256').update(raw).digest('hex'),
    tokenGeneration: 0,
    previousTokenHash: null,
    replayTokenUntil: null,
    revokedAt: null,
    lastUsedAt: new Date(),
    idleExpiresAt: new Date(Date.now() + 60 * 60_000),
    absoluteExpiresAt: new Date(Date.now() + 24 * 60 * 60_000),
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  };
}

describe('session revocation closes live sockets', () => {
  it('logs out bearer and refresh credentials and closes the session socket once', async () => {
    const token = loginAs();
    prismaMock.session.findFirst.mockResolvedValue({ id: 's1', userId: 'u1' });

    const res = await request(app)
      .post('/api/v1/auth/logout')
      .set(authHeader(token))
      .send({ refreshToken: 'r'.repeat(20) });

    expect(res.status).toBe(200);
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledTimes(1);
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u1', {
      onlySessionId: 's1',
    });
  });

  it('closes the session socket for a refresh-token-only logout', async () => {
    prismaMock.session.findFirst.mockResolvedValue({ id: 's9', userId: 'u7' });

    const res = await request(app)
      .post('/api/v1/auth/logout')
      .send({ refreshToken: 'r'.repeat(20) });

    expect(res.status).toBe(200);
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u7', {
      onlySessionId: 's9',
    });
  });

  it('falls back to the authenticated owner when the session row is already gone', async () => {
    prismaMock.session.findFirst.mockResolvedValue(null);

    const { json } = await invokeController(AuthController.logout, {
      user: { id: 'u1', sessionId: 's1' },
      body: {},
    });

    expect(json).toHaveBeenCalledWith({ success: true, message: 'Signed out' });
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u1', {
      onlySessionId: 's1',
    });
  });

  it('closes other session sockets when the password changes', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce(user({ password: 'hash:correct' }));

    const res = await request(app)
      .post('/api/v1/auth/change-password')
      .set(authHeader(token))
      .send({ currentPassword: 'correct', newPassword: 'new-secret' });

    expect(res.status).toBe(200);
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u1', {
      keepSessionId: 's1',
    });
  });

  it('closes every session socket after a password reset', async () => {
    prismaMock.authToken.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.authToken.findUnique.mockResolvedValue({ userId: 'u2' });
    prismaMock.user.findUnique.mockResolvedValueOnce(user({ id: 'u2' }));

    const res = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'x'.repeat(20), password: 'new-secret' });

    expect(res.status).toBe(200);
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u2', {});
  });

  it('closes the rotated session socket when a deleted owner cannot refresh', async () => {
    const raw = 'x'.repeat(20);
    prismaMock.session.findFirst.mockResolvedValue(liveSession(raw));
    prismaMock.user.findUnique.mockResolvedValueOnce(null);

    const res = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: raw });

    expect(res.status).toBe(401);
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u1', {
      onlySessionId: 's1',
    });
  });

  it('skips socket teardown when no socket server is attached', async () => {
    const original = ioMock.io;
    (ioMock as { io: typeof ioMock.io | null }).io = null;
    try {
      prismaMock.authToken.updateMany.mockResolvedValueOnce({ count: 1 });
      prismaMock.authToken.findUnique.mockResolvedValue({ userId: 'u2' });
      prismaMock.user.findUnique.mockResolvedValueOnce(user({ id: 'u2' }));
      const res = await request(app)
        .post('/api/v1/auth/reset-password')
        .send({ token: 'x'.repeat(20), password: 'new-secret' });
      expect(res.status).toBe(200);
      expect(ioMock.disconnectSessionSockets).not.toHaveBeenCalled();
    } finally {
      (ioMock as { io: typeof ioMock.io }).io = original;
    }
  });

  it('keeps password-reset and verification mail on a per-address cooldown', async () => {
    prismaMock.user.findFirst.mockResolvedValueOnce(user());
    prismaMock.authToken.findFirst.mockResolvedValueOnce({ id: 't1' });
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'u1', email: 'u1@example.test', deletedAt: null }]);
    const cooled = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'u1@example.test' });
    expect(cooled.status).toBe(200);
    expect(prismaMock.authToken.create).not.toHaveBeenCalled();
    expect(prismaMock.emailOutbox.createMany).not.toHaveBeenCalled();

    prismaMock.user.findFirst.mockResolvedValueOnce(user());
    prismaMock.authToken.findFirst.mockResolvedValueOnce(null);
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'u1', email: 'u1@example.test', deletedAt: null }]);
    const sentReset = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'u1@example.test' });
    expect(sentReset.status).toBe(200);
    expect(prismaMock.authToken.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ kind: 'auth_reset' })],
      })
    );

    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ isVerified: false, email: 'u1@example.test' })
    );
    prismaMock.authToken.findFirst.mockResolvedValueOnce({ id: 't2' });
    const cooledVerify = await request(app)
      .post('/api/v1/auth/resend-verification')
      .set(authHeader(token))
      .send({});
    expect(cooledVerify.status).toBe(200);
    expect(cooledVerify.body.sent).toBe(true);
    expect(prismaMock.authToken.create).toHaveBeenCalledTimes(1);

    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ isVerified: false, email: 'u1@example.test' })
    );
    prismaMock.authToken.findFirst.mockResolvedValueOnce(null);
    const sentVerify = await request(app)
      .post('/api/v1/auth/resend-verification')
      .set(authHeader(token))
      .send({});
    expect(sentVerify.status).toBe(200);
    expect(prismaMock.authToken.create).toHaveBeenCalledTimes(2);
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ kind: 'auth_verify' })],
      })
    );
  });

  it('serializes parallel reset requests so only one mail is queued', async () => {
    const rows: Array<{ id: string; createdAt: Date }> = [];
    let chain: Promise<unknown> = Promise.resolve();
    prismaMock.$transaction.mockImplementation((work: (tx: unknown) => Promise<unknown>) => {
      const run = chain.then(() => work(prismaMock));
      chain = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    });
    prismaMock.authToken.findFirst.mockImplementation(
      (args: { where?: { createdAt?: { gt?: Date } } }) => {
        const cutoff = args?.where?.createdAt?.gt?.getTime() ?? 0;
        return Promise.resolve(rows.find((row) => row.createdAt.getTime() > cutoff) ?? null);
      }
    );
    prismaMock.authToken.create.mockImplementation(() => {
      rows.push({ id: `t${rows.length + 1}`, createdAt: new Date() });
      return Promise.resolve({});
    });
    prismaMock.$queryRaw.mockImplementation((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join('?').includes('"User"')
          ? [{ id: 'u1', email: 'u1@example.test', deletedAt: null }]
          : [{ locked: true }]
      )
    );
    prismaMock.user.findFirst.mockResolvedValue(user());

    const [first, second] = await Promise.all([
      request(app).post('/api/v1/auth/forgot-password').send({ email: 'u1@example.test' }),
      request(app).post('/api/v1/auth/forgot-password').send({ email: 'u1@example.test' }),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(prismaMock.authToken.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalledTimes(1);
  });
});
