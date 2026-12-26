import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { app, config } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, registrationBody, session, user } from './support/fixtures';
import { authHeader, loginAs } from './support/http';
import { refreshTokensMatch } from '../../src/services/refreshCookie';
import { authCounters } from '../../src/services/authMetrics';

const ORIGIN = config.corsOrigin[0];
const previousFlag = config.authRefreshCookie;

beforeAll(() => {
  config.authRefreshCookie = true;
});

afterAll(() => {
  config.authRefreshCookie = previousFlag;
});

function cookies(res: request.Response): string[] {
  const raw = res.headers['set-cookie'] as unknown;
  if (Array.isArray(raw)) return raw;
  return typeof raw === 'string' ? [raw] : [];
}

function refreshCookie(res: request.Response): { header: string; line: string } {
  const line = cookies(res).find((value) => value.startsWith('tills_refresh='));
  expect(line, 'response did not set tills_refresh').toBeTruthy();
  return { header: line!.split(';')[0], line: line! };
}

async function login(): Promise<request.Response> {
  prismaMock.user.findFirst.mockResolvedValue(user());
  return request(app)
    .post('/api/v1/auth/login')
    .set('Origin', ORIGIN)
    .send({ email: 'u1@example.test', password: 'correct' });
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function tokenOf(res: request.Response): string {
  return refreshCookie(res).header.slice('tills_refresh='.length);
}

function sessionIdOf(token: string): string {
  return token.startsWith('t1.') ? token.split('.')[1] : 's1';
}

function sessionFor(token: string, overrides: Record<string, unknown> = {}) {
  return session({
    id: sessionIdOf(token),
    userId: 'u1',
    tokenHash: sha(token),
    tokenGeneration: 0,
    previousTokenHash: null,
    replayTokenUntil: null,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ...overrides,
  });
}

describe('cookie refresh session', () => {
  it('advertises the exact cookie transport and attributes it enforces', async () => {
    const capability = await request(app)
      .get('/api/v1/auth/capabilities')
      .set('Origin', ORIGIN);
    expect(capability.status).toBe(200);
    expect(capability.headers['cache-control']).toBe('no-store');
    expect(capability.body.data).toMatchObject({
      refreshTransport: 'cookie',
      cookie: {
        name: 'tills_refresh',
        path: '/api/v1/auth',
        sameSite: 'Strict',
        secure: true,
        httpOnly: true,
      },
      cors: { credentials: true, requestOriginAllowed: true },
    });

    const foreign = await request(app)
      .get('/api/v1/auth/capabilities')
      .set('Origin', 'https://evil.example.test');
    expect(foreign.body.data.cors.requestOriginAllowed).toBe(false);
  });

  it('does not advertise a CORS-listed origin whose site is cross-site with the API', async () => {
    const previous = config.corsOrigin;
    config.corsOrigin = [...previous, 'https://cross.tillsamanas.se'];
    try {
      const res = await request(app)
        .get('/api/v1/auth/capabilities')
        .set('Origin', 'https://cross.tillsamanas.se');
      expect(res.status).toBe(200);
      expect(res.body.data.cors.requestOriginAllowed).toBe(false);
    } finally {
      config.corsOrigin = previous;
    }
  });

  it('sets an HttpOnly Secure Strict cookie and omits the refresh token from login/register', async () => {
    const loggedIn = await login();
    expect(loggedIn.status).toBe(200);
    expect(loggedIn.body.data.refreshToken).toBeUndefined();
    expect(loggedIn.headers['access-control-allow-credentials']).toBe('true');
    const loginCookie = refreshCookie(loggedIn);
    expect(loginCookie.line).toMatch(/;\s*Path=\/api\/v1\/auth/i);
    expect(loginCookie.line).toMatch(/;\s*HttpOnly/i);
    expect(loginCookie.line).toMatch(/;\s*Secure/i);
    expect(loginCookie.line).toMatch(/;\s*SameSite=Strict/i);
    expect(loginCookie.line).not.toMatch(/;\s*Domain=/i);

    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.user.create.mockResolvedValue(user({ id: 'u9', email: 'new@example.test' }));
    const registered = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ORIGIN)
      .send(registrationBody());
    expect(registered.status).toBe(201);
    expect(registered.body.data.refreshToken).toBeUndefined();
    refreshCookie(registered);
  });

  it('rotates from the cookie alone and never returns the rotated token', async () => {
    const before = authCounters();
    const loggedIn = await login();
    const oldCookie = refreshCookie(loggedIn).header;
    prismaMock.session.findFirst.mockResolvedValue(sessionFor(tokenOf(loggedIn)));
    prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUnique.mockResolvedValue(user());

    const refreshed = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', oldCookie)
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.data.token).toBeTruthy();
    expect(refreshed.body.data.refreshToken).toBeUndefined();
    const nextCookie = refreshCookie(refreshed).header;
    expect(nextCookie).not.toBe(oldCookie);
    expect(authCounters()).toMatchObject({
      refreshRotated: before.refreshRotated + 1,
      refreshRejected: before.refreshRejected,
    });
  });

  it('clears the cookie and rejects refresh after the idle or absolute cap', async () => {
    for (const overrides of [
      { idleExpiresAt: new Date(Date.now() - 1_000) },
      { absoluteExpiresAt: new Date(Date.now() - 1_000) },
    ]) {
      const loggedIn = await login();
      const cookie = refreshCookie(loggedIn).header;
      prismaMock.session.findFirst.mockResolvedValue(
        sessionFor(tokenOf(loggedIn), overrides)
      );
      prismaMock.session.updateMany.mockClear();

      const capped = await request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', cookie)
        .set('Origin', ORIGIN)
        .set('X-Requested-With', 'fetch')
        .send({});
      expect(capped.status).toBe(401);
      expect(capped.body.message).toBe('Session expired. Sign in again.');
      expect(String(capped.headers['set-cookie'])).toContain('tills_refresh=;');
      expect(prismaMock.session.updateMany).not.toHaveBeenCalled();
    }
  });

  it('rejects cookie/body mismatch and cross-site cookie requests before rotating', async () => {
    const before = authCounters();
    const loggedIn = await login();
    const cookie = refreshCookie(loggedIn).header;
    prismaMock.session.updateMany.mockClear();

    const mismatch = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({ refreshToken: '0'.repeat(96) });
    expect(mismatch.status).toBe(401);
    expect(mismatch.body.code).toBe('REFRESH_TOKEN_MISMATCH');
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled();

    const missingOrigin = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(missingOrigin.status).toBe(403);
    expect(missingOrigin.body.code).toBe('CSRF_REJECTED');
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled();

    const missingMarker = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .send({});
    expect(missingMarker.status).toBe(403);
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled();

    const foreignOrigin = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example')
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(foreignOrigin.status).toBe(403);
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled();
    expect(authCounters()).toMatchObject({
      unauthorized: before.unauthorized + 1,
      csrfRejected: before.csrfRejected + 3,
      tokenMismatch: before.tokenMismatch + 1,
      refreshRejected: before.refreshRejected + 4,
    });
  });

  it('returns the winner token to a concurrent tab inside the grace window', async () => {
    const loggedIn = await login();
    const oldCookie = refreshCookie(loggedIn).header;
    const oldToken = tokenOf(loggedIn);
    prismaMock.session.findFirst.mockResolvedValue(sessionFor(oldToken));
    prismaMock.session.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.findUnique.mockResolvedValue(user());

    const first = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', oldCookie)
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(first.status).toBe(200);
    const winnerToken = tokenOf(first);
    expect(winnerToken).not.toBe(oldToken);
    const written = prismaMock.session.updateMany.mock.calls[0][0].data;

    // The losing tab re-reads the same old cookie after the winner committed.
    // The service recomputes the current token from the session id and
    // generation, so it must equal the winner's Set-Cookie exactly.
    expect(written.tokenGeneration).toBe(1);
    prismaMock.session.findFirst.mockResolvedValue(
      sessionFor(oldToken, {
        tokenHash: sha(winnerToken),
        tokenGeneration: 1,
        previousTokenHash: sha(oldToken),
        replayTokenUntil: written.replayTokenUntil,
      })
    );
    prismaMock.session.updateMany.mockClear();

    const second = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', oldCookie)
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(second.status).toBe(200);
    expect(second.body.data.refreshToken).toBeUndefined();
    // Identical Set-Cookie: whichever response arrives last, the jar holds the
    // current token. A second rotation would be able to leave a stale value.
    expect(refreshCookie(second).header).toBe(`tills_refresh=${winnerToken}`);
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.securityEvent.create).not.toHaveBeenCalled();
  });

  it('revokes the family and audits a replay after the grace window', async () => {
    const before = authCounters();
    const loggedIn = await login();
    const cookie = refreshCookie(loggedIn).header;
    const oldToken = tokenOf(loggedIn);
    prismaMock.session.findFirst.mockResolvedValue(
      sessionFor(oldToken, {
        tokenHash: sha('newer-token'),
        tokenGeneration: 2,
        previousTokenHash: sha(oldToken),
        replayTokenUntil: new Date(Date.now() - 1_000),
      })
    );

    const replay = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(replay.status).toBe(401);
    expect(refreshCookie(replay).line).toMatch(/Expires=Thu, 01 Jan 1970/i);
    expect(prismaMock.session.updateMany).toHaveBeenCalledWith({
      where: { id: sessionIdOf(oldToken), revokedAt: null },
      data: expect.objectContaining({ revokedAt: expect.any(Date) }),
    });
    expect(prismaMock.securityEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'u1',
        sessionId: sessionIdOf(oldToken),
        event: 'REFRESH_REUSE_DETECTED',
      }),
    });
    expect(authCounters()).toMatchObject({
      reuseDetected: before.reuseDetected + 1,
      refreshReuse: before.refreshReuse + 1,
      unauthorized: before.unauthorized + 1,
      refreshRejected: before.refreshRejected,
    });
  });

  it('keeps the native body path available when the flag is on but no cookie is sent', async () => {
    prismaMock.session.findFirst.mockResolvedValue(
      sessionFor('x'.repeat(96), { userId: 'u1' })
    );
    prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUnique.mockResolvedValue(user());

    const res = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: 'x'.repeat(96) });
    expect(res.status).toBe(200);
    expect(res.body.data.refreshToken).toBeTruthy();
    expect(cookies(res)).toHaveLength(0);
  });

  it('clears the cookie when the rotated session owner is gone', async () => {
    const loggedIn = await login();
    const cookie = refreshCookie(loggedIn).header;
    prismaMock.session.findFirst.mockResolvedValue(sessionFor(tokenOf(loggedIn)));
    prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(res.status).toBe(401);
    expect(refreshCookie(res).line).toMatch(/Expires=Thu, 01 Jan 1970/i);
  });

  it('rejects a cookie-mode refresh with no credential and ignores unrelated cookies', async () => {
    const missing = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(missing.status).toBe(401);

    const unrelated = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'other=1')
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(unrelated.status).toBe(401);
  });

  it('rejects a cookie refresh without a session or with a malformed cookie', async () => {
    const noSession = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'other=1; tills_refresh=%E0%A4%A')
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(noSession.status).toBe(401);

    const noEquals = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'broken; tills_refresh=abc')
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(noEquals.status).toBe(401);
  });

  it('accepts the cookie for logout, rejects mismatch/cross-site, and clears the cookie', async () => {
    const before = authCounters();
    const loggedIn = await login();
    const cookie = refreshCookie(loggedIn).header;

    const mismatched = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({ refreshToken: '0'.repeat(96) });
    expect(mismatched.status).toBe(401);
    expect(mismatched.body.code).toBe('REFRESH_TOKEN_MISMATCH');

    const crossSite = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .send({});
    expect(crossSite.status).toBe(403);

    const loggedOut = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .set('X-Requested-With', 'fetch')
      .send({});
    expect(loggedOut.status).toBe(200);
    expect(refreshCookie(loggedOut).line).toMatch(/Expires=Thu, 01 Jan 1970/i);
    expect(prismaMock.session.updateMany).toHaveBeenCalled();
    expect(authCounters()).toMatchObject({
      unauthorized: before.unauthorized + 1,
      tokenMismatch: before.tokenMismatch + 1,
      csrfRejected: before.csrfRejected + 1,
    });
  });

  it('clears the cookie on logout-all and password reset', async () => {
    const token = loginAs();
    const all = await request(app)
      .post('/api/v1/auth/logout-all')
      .set(authHeader(token))
      .set('Origin', ORIGIN);
    expect(all.status).toBe(200);
    expect(refreshCookie(all).line).toMatch(/Expires=Thu, 01 Jan 1970/i);

    prismaMock.authToken.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.authToken.findUnique.mockResolvedValue({ userId: 'u1' });
    prismaMock.user.findUnique.mockResolvedValueOnce(user());
    const reset = await request(app)
      .post('/api/v1/auth/reset-password')
      .set('Origin', ORIGIN)
      .send({ token: 'x'.repeat(20), password: 'new-password' });
    expect(reset.status).toBe(200);
    expect(refreshCookie(reset).line).toMatch(/Expires=Thu, 01 Jan 1970/i);
  });

  it('compares refresh tokens without leaking a prefix match', () => {
    expect(refreshTokensMatch('', 'x')).toBe(false);
    expect(refreshTokensMatch('a', '')).toBe(false);
    expect(refreshTokensMatch('a', 'b')).toBe(false);
    expect(refreshTokensMatch('same', 'same')).toBe(true);
  });
});
