import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findModerator: vi.fn(),
  getClientIp: vi.fn(),
  ipAllowed: vi.fn(),
  verifyToken: vi.fn(),
  validateSession: vi.fn(),
  recentReauth: vi.fn(),
  markDrift: vi.fn(),
  recordAuthEvent: vi.fn(),
  alertSecurity: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({
  prisma: { moderator: { findUnique: mocks.findModerator } },
}));
vi.mock('../../src/services/moderatorNetwork', () => ({
  getModeratorClientIp: mocks.getClientIp,
  isModeratorIpAllowed: mocks.ipAllowed,
}));
vi.mock('../../src/utils/moderatorJwt', () => ({
  verifyModeratorToken: mocks.verifyToken,
}));
vi.mock('../../src/services/moderatorSessions', () => ({
  validateModeratorSession: mocks.validateSession,
  hasRecentReauth: mocks.recentReauth,
  markModeratorSessionDrift: mocks.markDrift,
}));
vi.mock('../../src/services/moderatorAudit', () => ({
  recordModeratorAuthEvent: mocks.recordAuthEvent,
}));
vi.mock('../../src/services/moderatorAlerts', () => ({
  alertModeratorSecurity: mocks.alertSecurity,
}));

import {
  moderatorLoginOriginGuard,
  moderatorNetworkGuard,
  requireModerator,
  requireRecentReauth,
  type ModeratorRequest,
} from '../../src/middlewares/moderatorAuth';
import type { ActiveModeratorSession } from '../../src/services/moderatorSessions';

function request(overrides: Record<string, any> = {}): ModeratorRequest {
  return {
    headers: { authorization: 'Bearer token', 'user-agent': 'Operator Browser' },
    socket: { remoteAddress: '203.0.113.9' },
    ip: '203.0.113.9',
    ...overrides,
  } as ModeratorRequest;
}

function response() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    cleared: false,
    clearCookie() {
      this.cleared = true;
      return this;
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

function activeSession(overrides: Partial<ActiveModeratorSession> = {}): ActiveModeratorSession {
  return {
    id: 's1',
    moderatorId: 'm1',
    reauthenticatedAt: null,
    idleExpiresAt: new Date(Date.now() + 60_000),
    absoluteExpiresAt: new Date(Date.now() + 3_600_000),
    drift: null,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.getClientIp.mockReturnValue('203.0.113.9');
  mocks.ipAllowed.mockReturnValue(true);
  mocks.verifyToken.mockReturnValue({ sessionId: 's1', moderatorId: 'm1' });
  mocks.validateSession.mockResolvedValue(activeSession());
  mocks.findModerator.mockResolvedValue({
    id: 'm1',
    email: 'mod@example.test',
    name: 'Operator',
    isActive: true,
  });
  mocks.recentReauth.mockReturnValue(true);
  mocks.recordAuthEvent.mockResolvedValue({ id: 'event-1' });
  mocks.alertSecurity.mockResolvedValue(undefined);
});

describe('moderatorNetworkGuard', () => {
  it('records the resolved client IP and continues when allowed', () => {
    const req = request();
    const res = response();
    const next = vi.fn();
    moderatorNetworkGuard(req, res as any, next);
    expect(req.moderationIp).toBe('203.0.113.9');
    expect(mocks.ipAllowed).toHaveBeenCalledWith('203.0.113.9');
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);

    // Login/MFA are before requireModerator: a foreign browser Origin is
    // rejected, while the same host and the no-Origin API path pass.
    const foreign = response();
    moderatorLoginOriginGuard(
      request({ headers: { origin: 'https://evil.example.test', host: 'console.example.test' } }),
      foreign as any,
      vi.fn()
    );
    expect(foreign.statusCode).toBe(403);
    expect(foreign.body.code).toBe('CSRF_REJECTED');
    const malformed = response();
    moderatorLoginOriginGuard(
      request({ headers: { origin: 'not-a-url', host: 'console.example.test' } }),
      malformed as any,
      vi.fn()
    );
    expect(malformed.statusCode).toBe(403);
    const same = vi.fn();
    moderatorLoginOriginGuard(
      request({ headers: { origin: 'https://console.example.test', host: 'console.example.test' } }),
      response() as any,
      same
    );
    expect(same).toHaveBeenCalledTimes(1);
    const noOrigin = vi.fn();
    moderatorLoginOriginGuard(
      request({ headers: { host: 'console.example.test' } }),
      response() as any,
      noOrigin
    );
    expect(noOrigin).toHaveBeenCalledTimes(1);
  });

  it('fails closed with 403 when the address is not allowlisted', () => {
    mocks.ipAllowed.mockReturnValue(false);
    const res = response();
    const next = vi.fn();
    moderatorNetworkGuard(request(), res as any, next);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ success: false, message: 'Moderation access denied' });
    expect(next).not.toHaveBeenCalled();
  });
});

describe('requireModerator', () => {
  it('rejects a request whose resolved IP is not allowed', async () => {
    mocks.ipAllowed.mockReturnValue(false);
    mocks.getClientIp.mockReturnValue('198.51.100.9');
    const res = response();
    const next = vi.fn();
    await requireModerator(request({ moderationIp: undefined }), res as any, next);
    expect(res.statusCode).toBe(403);
    expect(mocks.verifyToken).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it.each([undefined, 'Basic abc', 'Bearer'])('rejects a missing or malformed authorization header', async (authorization) => {
    const res = response();
    await requireModerator(request({ headers: { authorization } }), res as any, vi.fn());
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ success: false, message: 'Moderator token required' });
  });

  it('accepts the console cookie on a safe read', async () => {
    const req = request({
      headers: { cookie: 'other=1; tills_moderator=cookie-token', 'user-agent': 'Operator' },
    });
    const res = response();
    const next = vi.fn();
    await requireModerator(req, res as any, next);

    expect(mocks.verifyToken).toHaveBeenCalledWith('cookie-token');
    expect(res.statusCode).toBe(200);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('keeps a malformed percent escape as an opaque cookie value', async () => {
    const req = request({
      method: 'GET',
      headers: { cookie: 'tills_moderator=%E0%A4%A', 'user-agent': 'Operator' },
    });
    await requireModerator(req, response() as any, vi.fn());
    expect(mocks.verifyToken).toHaveBeenCalledWith('%E0%A4%A');
  });

  it('rejects cookie headers with no matching moderator cookie', async () => {
    for (const cookie of ['broken', 'other=1']) {
      const res = response();
      await requireModerator(
        request({ method: 'GET', headers: { cookie, 'user-agent': 'Operator' } }),
        res as any,
        vi.fn()
      );
      expect(res.statusCode).toBe(401);
    }
    expect(mocks.verifyToken).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, string>]>([
    ['no origin or fetch marker', {}],
    ['no fetch marker', { host: 'console.example.test', origin: 'https://console.example.test' }],
    ['no host', { origin: 'https://console.example.test', 'x-requested-with': 'fetch' }],
    ['a foreign origin', { host: 'console.example.test', origin: 'https://evil.example.test', 'x-requested-with': 'fetch' }],
    ['an invalid origin', { host: 'console.example.test', origin: 'not-a-url', 'x-requested-with': 'fetch' }],
  ])('rejects a cookie mutation with %s', async (_label, extraHeaders) => {
    const res = response();
    await requireModerator(
      request({
        method: 'POST',
        headers: { cookie: 'tills_moderator=cookie-token', 'user-agent': 'Operator', ...extraHeaders },
      }),
      res as any,
      vi.fn()
    );
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('CSRF_REJECTED');
    expect(mocks.verifyToken).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, string>]>([
    ['a foreign origin', { host: 'console.example.test', origin: 'https://web.example.test' }],
    ['an invalid origin', { host: 'console.example.test', origin: 'not-a-url' }],
    ['an origin without a host', { origin: 'https://console.example.test' }],
    ['a cross-site fetch metadata', { host: 'console.example.test', origin: 'https://console.example.test', 'sec-fetch-site': 'same-site' }],
  ])('rejects a cookie read with %s', async (_label, extraHeaders) => {
    const res = response();
    await requireModerator(
      request({
        method: 'GET',
        headers: { cookie: 'tills_moderator=cookie-token', 'user-agent': 'Operator', ...extraHeaders },
      }),
      res as any,
      vi.fn()
    );
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('CSRF_REJECTED');
    expect(mocks.verifyToken).not.toHaveBeenCalled();
  });

  it('accepts a same-origin cookie read', async () => {
    const next = vi.fn();
    await requireModerator(
      request({
        method: 'GET',
        headers: {
          cookie: 'tills_moderator=cookie-token',
          host: 'console.example.test',
          origin: 'https://console.example.test',
          'sec-fetch-site': 'same-origin',
          'user-agent': 'Operator',
        },
      }),
      response() as any,
      next
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('accepts a same-origin cookie mutation with the fetch marker', async () => {
    const next = vi.fn();
    await requireModerator(
      request({
        method: 'POST',
        headers: {
          cookie: 'tills_moderator=cookie-token',
          host: 'console.example.test',
          origin: 'https://console.example.test',
          'x-requested-with': 'fetch',
          'user-agent': 'Operator',
        },
      }),
      response() as any,
      next
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('clears a cookie when its session or token is invalid', async () => {
    mocks.validateSession.mockResolvedValueOnce(null);
    const revoked = response();
    await requireModerator(
      request({ method: 'GET', headers: { cookie: 'tills_moderator=cookie-token', 'user-agent': 'Operator' } }),
      revoked as any,
      vi.fn()
    );
    expect(revoked.statusCode).toBe(401);
    expect(revoked.cleared).toBe(true);

    mocks.verifyToken.mockImplementationOnce(() => {
      throw new Error('bad token');
    });
    const invalid = response();
    await requireModerator(
      request({ method: 'GET', headers: { cookie: 'tills_moderator=cookie-token', 'user-agent': 'Operator' } }),
      invalid as any,
      vi.fn()
    );
    expect(invalid.statusCode).toBe(401);
    expect(invalid.cleared).toBe(true);
  });

  it('rejects an invalid or expired token without leaking the reason', async () => {
    mocks.verifyToken.mockImplementation(() => {
      throw new Error('jwt expired');
    });
    const res = response();
    await requireModerator(request(), res as any, vi.fn());
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({
      success: false,
      message: 'Invalid or expired moderator token',
    });
  });

  it('rejects a revoked or expired server-side session', async () => {
    mocks.validateSession.mockResolvedValue(null);
    const res = response();
    await requireModerator(request(), res as any, vi.fn());
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ code: 'SESSION_REVOKED' });
    expect(mocks.findModerator).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', null],
    ['disabled', { id: 'm1', email: 'mod@example.test', name: 'Operator', isActive: false }],
  ])('rejects a %s moderator account', async (_name, moderator) => {
    mocks.findModerator.mockResolvedValue(moderator);
    const res = response();
    await requireModerator(request(), res as any, vi.fn());
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ success: false, message: 'Moderator account is disabled' });
  });

  it('attaches the moderator and session, passing a bounded user agent to validation', async () => {
    const req = request({
      headers: { authorization: 'Bearer  token  ', 'user-agent': 'u'.repeat(400) },
      moderationIp: '203.0.113.9',
    });
    const res = response();
    const next = vi.fn();
    await requireModerator(req, res as any, next);

    expect(mocks.verifyToken).toHaveBeenCalledWith('token');
    expect(mocks.validateSession).toHaveBeenCalledWith(
      's1',
      'm1',
      '203.0.113.9',
      'u'.repeat(300)
    );
    expect(req.moderator).toEqual({ id: 'm1', email: 'mod@example.test', name: 'Operator' });
    expect(req.moderatorSession?.id).toBe('s1');
    expect(next).toHaveBeenCalledTimes(1);
    expect(mocks.recordAuthEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['session_ip_changed', { ip: true, userAgent: false }, 'ip'],
    ['session_device_changed', { ip: false, userAgent: true }, 'device'],
  ])('audits and alerts on %s', async (reason, drift, variant) => {
    mocks.validateSession.mockResolvedValue(activeSession({ drift }));
    const req = request();
    const next = vi.fn();
    await requireModerator(req, response() as any, next);

    expect(mocks.recordAuthEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        moderatorId: 'm1',
        event: 'NEW_IP',
        sessionId: 's1',
        reason,
      })
    );
    expect(mocks.markDrift).toHaveBeenCalledWith('s1', '203.0.113.9', 'Operator Browser');
    expect(mocks.alertSecurity).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'session_drift', moderatorId: 'm1', dedupeVariant: variant })
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('names combined IP and device drift and does not advance the fingerprint when audit fails', async () => {
    mocks.validateSession.mockResolvedValue(activeSession({ drift: { ip: true, userAgent: true } }));
    mocks.recordAuthEvent.mockResolvedValue(null);
    await requireModerator(request(), response() as any, vi.fn());
    expect(mocks.recordAuthEvent).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'session_ip_and_device_changed' })
    );
    expect(mocks.markDrift).not.toHaveBeenCalled();
    expect(mocks.alertSecurity).toHaveBeenCalled();
  });

  it('turns an unexpected dependency failure into a generic 401', async () => {
    mocks.validateSession.mockRejectedValue(new Error('database down'));
    const res = response();
    await requireModerator(request(), res as any, vi.fn());
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({
      success: false,
      message: 'Invalid or expired moderator token',
    });
  });
});

describe('requireRecentReauth', () => {
  it('requires a session and a recent reauthentication', () => {
    const noSession = response();
    const noNext = vi.fn();
    requireRecentReauth(request(), noSession as any, noNext);
    expect(noSession.statusCode).toBe(403);
    expect(noSession.body).toMatchObject({ code: 'REAUTH_REQUIRED' });
    expect(noNext).not.toHaveBeenCalled();

    mocks.recentReauth.mockReturnValue(false);
    const stale = response();
    requireRecentReauth(request({ moderatorSession: activeSession() }), stale as any, vi.fn());
    expect(stale.statusCode).toBe(403);
  });

  it('passes a recently reauthenticated session through', () => {
    const res = response();
    const next = vi.fn();
    requireRecentReauth(
      request({ moderatorSession: activeSession({ reauthenticatedAt: new Date() }) }),
      res as any,
      next
    );
    expect(res.statusCode).toBe(200);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
