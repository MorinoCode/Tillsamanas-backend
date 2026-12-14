import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app, bcryptMock, config, ioMock } from './support/context';
import { prismaMock } from './support/prisma';
import { authHeader } from './support/http';
import { NOW, MOD_SECRET, user, future, person, mod, modSession, report, appeal } from './support/fixtures';
import { moderatorToken, authAs, authAsReauthenticated, asMod, completeMfa, moderatorFlow, reauthModerator, startChallenge } from './support/moderator';
import { totpCode } from '../../src/services/moderatorMfa';

describe('moderation authentication and sessions', () => {
  it('runs the full password → MFA → session → me flow with a real TOTP', async () => {
    const challengeToken = await startChallenge();
    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValue({
      id: 'ch1', moderatorId: 'm1', attempts: 0, usedAt: null, expiresAt: future(),
    });
    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod());
    prismaMock.moderator.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.moderatorMfaChallenge.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.moderatorSession.findFirst.mockResolvedValue(null);
    prismaMock.moderatorSession.create.mockResolvedValue({
      id: 's1', idleExpiresAt: future(), absoluteExpiresAt: future(480),
    });
    prismaMock.moderator.update.mockResolvedValue({});
    prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });

    const mfa = await request(app)
      .post('/api/v1/moderation/auth/mfa')
      .set('Host', 'console.example.test')
      .set('Origin', 'https://console.example.test')
      .set('x-requested-with', 'fetch')
      .send({ challengeToken, code: totpCode(MOD_SECRET) });
    expect(mfa.status).toBe(200);
    expect(mfa.headers['cache-control']).toBe('no-store');
    expect(mfa.body.data.token).toBeUndefined();
    const setCookie = mfa.headers['set-cookie'] as unknown as string[];
    expect(setCookie[0]).toContain('tills_moderator=');
    expect(setCookie[0]).toContain('HttpOnly');
    expect(setCookie[0]).toContain('SameSite=Strict');
    expect(setCookie[0]).toContain('Path=/api/v1/moderation');
    const consoleCookie = setCookie[0].split(';')[0];

    authAs();
    const me = await request(app)
      .get('/api/v1/moderation/me')
      .set('Cookie', consoleCookie);
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({ id: 'm1', email: 'mod@example.test' });
    expect(me.body.data.session.id).toBe('s1');
    expect(prismaMock.moderatorSession.create).toHaveBeenCalled();
    expect(prismaMock.moderator.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { lastLoginAt: expect.any(Date) },
    }));
    expect(prismaMock.moderatorAuthEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ event: 'LOGIN_SUCCEEDED' }),
    }));
  });

  it('accepts the console cookie but requires a same-origin fetch marker for mutations', async () => {
    authAs();
    const cookie = `tills_moderator=${moderatorToken()}`;

    const blocked = await request(app)
      .post('/api/v1/moderation/auth/logout')
      .set('Cookie', cookie);
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('CSRF_REJECTED');

    const wrongOrigin = await request(app)
      .post('/api/v1/moderation/auth/logout')
      .set('Cookie', cookie)
      .set('Host', 'console.example.test')
      .set('Origin', 'https://evil.example.test')
      .set('x-requested-with', 'fetch');
    expect(wrongOrigin.status).toBe(403);

    const cleared = await request(app)
      .post('/api/v1/moderation/auth/logout')
      .set('Cookie', cookie)
      .set('Host', 'console.example.test')
      .set('Origin', 'https://console.example.test')
      .set('x-requested-with', 'fetch');
    expect(cleared.status).toBe(200);
    const setCookie = cleared.headers['set-cookie'] as unknown as string[];
    expect(setCookie[0]).toContain('tills_moderator=;');
    expect(setCookie[0]).toContain('Path=/api/v1/moderation');
  });

  it('carries one login token through reauth, queue listing and report resolution', async () => {
    const { mfa, bearer, reauth } = await moderatorFlow(async (token) => {
      prismaMock.moderatorSession.findUnique.mockResolvedValue(modSession({ id: 's1' }));
      prismaMock.moderator.findUnique.mockReset();
      prismaMock.moderator.findUnique.mockResolvedValue(mod());
      const blocked = await request(app)
        .post('/api/v1/moderation/reports/r1/resolve')
        .set(authHeader(`Bearer ${token}`));
      expect(blocked.status).toBe(403);
      expect(blocked.body.code).toBe('REAUTH_REQUIRED');
    });
    expect(mfa.status).toBe(200);
    expect(reauth.status).toBe(200);
    const reauthenticatedAt = new Date(reauth.body.data.reauthenticatedAt);

    prismaMock.moderatorSession.findUnique.mockResolvedValue(
      modSession({ reauthenticatedAt })
    );
    prismaMock.report.findMany.mockResolvedValue([
      { id: 'r1', reporterId: 'u1', targetType: 'MESSAGE', targetId: 'msg1', status: 'PENDING', createdAt: NOW },
    ]);
    const queue = await request(app)
      .get('/api/v1/moderation/reports')
      .set(authHeader(`Bearer ${bearer}`));
    expect(queue.status).toBe(200);
    expect(queue.body.data[0].id).toBe('r1');

    prismaMock.report.findUnique.mockResolvedValue({
      id: 'r1', reporterId: 'u1', targetType: 'MESSAGE', targetId: 'msg1',
      status: 'PENDING', readAt: null,
    });
    prismaMock.report.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.moderationAction.create.mockResolvedValue({ id: 'act1' });
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u1', email: 'u1@example.test' }));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'REPORT_RESOLVED', data: '{}', createdAt: NOW });
    const resolved = await request(app)
      .post('/api/v1/moderation/reports/r1/resolve')
      .set(authHeader(`Bearer ${bearer}`))
      .send({ note: 'reviewed' });
    expect(resolved.status).toBe(200);
    expect(prismaMock.report.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'r1', status: 'PENDING' },
    }));
    expect(prismaMock.moderationAction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'REPORT_RESOLVED', targetId: 'r1' }),
    }));
    expect(prismaMock.notification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: 'REPORT_RESOLVED', userId: 'u1' }),
    }));
  });

  it('rejects unknown, disabled and bad-password moderators without an oracle', async () => {
    prismaMock.moderator.findUnique.mockResolvedValueOnce(null);
    prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
    expect((await request(app).post('/api/v1/moderation/auth/login').send({ email: 'none@example.test', password: 'pass' })).status).toBe(401);

    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod({ isActive: false }));
    expect((await request(app).post('/api/v1/moderation/auth/login').send({ email: 'mod@example.test', password: 'pass' })).status).toBe(401);

    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod());
    expect((await request(app).post('/api/v1/moderation/auth/login').send({ email: 'mod@example.test', password: 'wrong' })).status).toBe(401);

    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod({ mfaEnabled: false }));
    const enrolled = await request(app).post('/api/v1/moderation/auth/login').send({ email: 'mod@example.test', password: 'pass' });
    expect(enrolled.status).toBe(403);
    expect(enrolled.body.code).toBe('MFA_ENROLLMENT_REQUIRED');
  });

  it('validates the login body and rejects an expired challenge token', async () => {
    expect((await request(app).post('/api/v1/moderation/auth/login').send({ email: 'invalid' })).status).toBe(400);
    const res = await request(app)
      .post('/api/v1/moderation/auth/mfa')
      .send({ challengeToken: 'x'.repeat(30), code: '123456' });
    expect(res.status).toBe(401);
  });

  it('audits an unusable challenge and rejects unavailable accounts', async () => {
    const challengeToken = await startChallenge();
    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValueOnce(null);
    prismaMock.moderator.findUnique.mockResolvedValueOnce({ id: 'm1', email: 'mod@example.test' });
    prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
    const unusable = await request(app)
      .post('/api/v1/moderation/auth/mfa')
      .send({ challengeToken, code: '123456' });
    expect(unusable.status).toBe(401);
    expect(unusable.body.code).toBe('MFA_CHALLENGE_INVALID');

    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValueOnce({
      id: 'ch1', moderatorId: 'm1', attempts: 0, usedAt: null, expiresAt: future(),
    });
    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod({ isActive: false }));
    expect((await request(app).post('/api/v1/moderation/auth/mfa').send({ challengeToken, code: '123456' })).status).toBe(401);
  });

  it('rejects a bad code, a replayed consume and accepts a recovery code', async () => {
    const challengeToken = await startChallenge();
    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValue({
      id: 'ch1', moderatorId: 'm1', attempts: 0, usedAt: null, expiresAt: future(),
    });
    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod());
    prismaMock.moderatorMfaChallenge.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
    const bad = await request(app)
      .post('/api/v1/moderation/auth/mfa')
      .send({ challengeToken, code: '000000' });
    expect(bad.status).toBe(401);
    expect(bad.body.code).toBe('MFA_INVALID');

    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod({ totpSecretEnc: null }));
    prismaMock.moderator.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.moderatorMfaChallenge.updateMany.mockResolvedValueOnce({ count: 0 });
    const replayed = await request(app)
      .post('/api/v1/moderation/auth/mfa')
      .send({ challengeToken, code: 'AAAA-BBBB' });
    expect(replayed.status).toBe(401);
    expect(replayed.body.code).toBe('MFA_CHALLENGE_INVALID');

    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod({ totpSecretEnc: null }));
    prismaMock.moderator.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.moderatorMfaChallenge.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.moderatorSession.findFirst.mockResolvedValue({ id: 's0' });
    prismaMock.moderatorSession.create.mockResolvedValue({ id: 's2', idleExpiresAt: future(), absoluteExpiresAt: future(480) });
    prismaMock.moderator.update.mockResolvedValue({});
    const recovery = await request(app)
      .post('/api/v1/moderation/auth/mfa')
      .send({ challengeToken, code: 'AAAA-BBBB' });
    expect(recovery.status).toBe(200);
    expect(recovery.body.data.token).toEqual(expect.any(String));
  });

  it('re-authenticates with a fresh password and second factor', async () => {
    authAs();
    const ok = await reauthModerator(moderatorToken());
    expect(ok.status).toBe(200);
    expect(ok.body.data.reauthenticatedAt).toEqual(expect.any(String));

    authAs();
    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod());
    const bad = await request(app)
      .post('/api/v1/moderation/auth/reauth')
      .set(authHeader(`Bearer ${moderatorToken()}`))
      .send({ password: 'wrong', code: totpCode(MOD_SECRET) });
    expect(bad.status).toBe(401);

    authAs();
    prismaMock.moderator.findUnique
      .mockResolvedValueOnce(mod())
      .mockResolvedValueOnce(mod({ isActive: false }));
    const unavailable = await request(app)
      .post('/api/v1/moderation/auth/reauth')
      .set(authHeader(`Bearer ${moderatorToken()}`))
      .send({ password: 'pass', code: totpCode(MOD_SECRET) });
    expect(unavailable.status).toBe(401);
  });

  it('lists sessions, revokes one and revokes the others', async () => {
    authAs();
    prismaMock.moderatorSession.findMany.mockResolvedValue([
      { id: 's1', ip: '127.0.0.1', revokedAt: null },
      { id: 's2', ip: '127.0.0.1', revokedAt: null },
    ]);
    const listed = await request(app).get('/api/v1/moderation/auth/sessions').set(authHeader(`Bearer ${moderatorToken()}`));
    expect(listed.status).toBe(200);
    expect(listed.body.data[0].current).toBe(true);

    prismaMock.moderatorSession.updateMany.mockResolvedValueOnce({ count: 1 });
    const revoked = await request(app).post('/api/v1/moderation/auth/sessions/s2/revoke').set(authHeader(`Bearer ${moderatorToken()}`));
    expect(revoked.status).toBe(200);

    prismaMock.moderatorSession.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const missing = await request(app).post('/api/v1/moderation/auth/sessions/nope/revoke').set(authHeader(`Bearer ${moderatorToken()}`));
    expect(missing.status).toBe(404);

    prismaMock.moderatorSession.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 2 });
    const others = await request(app).post('/api/v1/moderation/auth/sessions/revoke-others').set(authHeader(`Bearer ${moderatorToken()}`));
    expect(others.body.data.revoked).toBe(2);
  });

  it('logs out and rejects missing or invalid moderator tokens', async () => {
    authAs();
    prismaMock.moderatorSession.updateMany.mockResolvedValueOnce({ count: 1 });
    const out = await request(app).post('/api/v1/moderation/auth/logout').set(authHeader(`Bearer ${moderatorToken()}`));
    expect(out.status).toBe(200);

    expect((await request(app).get('/api/v1/moderation/me')).status).toBe(401);
    expect((await request(app).get('/api/v1/moderation/me').set(authHeader('Bearer garbage'))).status).toBe(401);
  });

  it('fails closed when the address is outside the moderation allowlist', async () => {
    const previous = config.moderationIpAllowlist;
    config.moderationIpAllowlist = ['10.0.0.1'];
    try {
      const res = await request(app).get('/api/v1/moderation/console');
      expect(res.status).toBe(403);
    } finally {
      config.moderationIpAllowlist = previous;
    }
  });

  it('serves the hardened console shell without a token', async () => {
    const html = await request(app).get('/api/v1/moderation/console');
    expect(html.status).toBe(200);
    expect(html.headers['x-frame-options']).toBe('DENY');
    expect(html.headers['x-robots-tag']).toContain('noindex');
    expect(html.text).toContain('<html lang="en" dir="ltr">');
    expect(html.text).toContain('data-locale="en" data-dir="ltr"');
    expect(html.text).toContain('>Newest</button>');
    const css = await request(app).get('/api/v1/moderation/console.css');
    expect(css.status).toBe(200);
    expect(css.headers['content-type']).toContain('text/css');
    const js = await request(app).get('/api/v1/moderation/console.js');
    expect(js.status).toBe(200);
    expect(js.headers['content-type']).toContain('javascript');
  });

  it('negotiates the console copy from ?lang and Accept-Language', async () => {
    const fa = await request(app).get('/api/v1/moderation/console?lang=fa');
    expect(fa.status).toBe(200);
    expect(fa.headers.vary).toContain('Accept-Language');
    expect(fa.headers.vary).toContain('Cookie');
    expect(fa.text).toContain('<html lang="fa" dir="rtl">');
    expect(fa.text).toContain('data-locale="fa" data-dir="rtl"');
    expect(fa.text).toContain('<title>کنسول مدیریت</title>');
    expect(fa.text).toContain('lang="fa" dir="rtl"');
    expect(fa.text).toContain('درخواست‌های زیادی فرستاده شد.');
    expect(fa.text).toContain('>جدیدترین</button>');
    expect(fa.text).toContain('>تلاش دوباره</button>');
    const cookie = String(fa.headers['set-cookie']);
    expect(cookie).toContain('tills_console_lang=fa');
    expect(cookie).toContain('Path=/api/v1/moderation');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toMatch(/Max-Age=\d+/);

    const saved = await request(app)
      .get('/api/v1/moderation/console')
      .set('Cookie', 'tills_console_lang=fa')
      .set('Accept-Language', 'en-US,en;q=0.9');
    expect(saved.text).toContain('<html lang="fa" dir="rtl">');
    expect(saved.text).toContain('data-locale="fa" data-dir="rtl"');
    expect(String(saved.headers['set-cookie'] ?? '')).not.toContain('tills_console_lang');

    const sv = await request(app)
      .get('/api/v1/moderation/console')
      .set('Accept-Language', 'sv-SE,sv;q=0.9,en;q=0.8');
    expect(sv.status).toBe(200);
    expect(sv.text).toContain('<html lang="sv" dir="ltr">');
    expect(sv.text).toContain('data-locale="sv" data-dir="ltr"');
    expect(sv.text).toContain('Det finns inga rader i den här vyn.');
    expect(sv.text).toContain('>Senaste</button>');

    const fallback = await request(app)
      .get('/api/v1/moderation/console?lang=de')
      .set('Accept-Language', 'de-DE,fr;q=0.7');
    expect(fallback.text).toContain('data-locale="en" data-dir="ltr"');

    const repeated = await request(app).get('/api/v1/moderation/console?lang=fa&lang=sv');
    expect(repeated.text).toContain('data-locale="fa" data-dir="rtl"');
  });
});

describe('moderation queues and enforcement', () => {
  it('maps every moderation query failure to the standard error envelope', async () => {
    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod());
    bcryptMock.compare.mockRejectedValueOnce(new Error('login down'));
    expect((await request(app)
      .post('/api/v1/moderation/auth/login')
      .send({ email: 'mod@example.test', password: 'pass' })).status).toBe(500);

    authAsReauthenticated();

    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod()).mockRejectedValueOnce(new Error('reauth down'));
    expect((await asMod(request(app)
      .post('/api/v1/moderation/auth/reauth')
      .send({ password: 'pass', code: totpCode(MOD_SECRET) }))).status).toBe(500);

    prismaMock.moderatorSession.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error('logout down'));
    expect((await asMod(request(app).post('/api/v1/moderation/auth/logout'))).status).toBe(500);

    prismaMock.moderatorSession.findMany.mockRejectedValueOnce(new Error('sessions down'));
    expect((await asMod(request(app).get('/api/v1/moderation/auth/sessions'))).status).toBe(500);

    prismaMock.moderatorSession.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error('revoke down'));
    expect((await asMod(request(app).post('/api/v1/moderation/auth/sessions/s2/revoke'))).status).toBe(500);

    prismaMock.moderatorSession.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error('revoke all down'));
    expect((await asMod(request(app).post('/api/v1/moderation/auth/sessions/revoke-others'))).status).toBe(500);

    prismaMock.report.findMany.mockRejectedValueOnce(new Error('reports down'));
    expect((await asMod(request(app).get('/api/v1/moderation/reports'))).status).toBe(500);

    prismaMock.report.findUnique.mockRejectedValueOnce(new Error('report down'));
    expect((await asMod(request(app).get('/api/v1/moderation/reports/r1'))).status).toBe(500);

    prismaMock.report.findUnique.mockRejectedValueOnce(new Error('evidence down'));
    expect((await asMod(request(app).get('/api/v1/moderation/reports/r1/evidence'))).status).toBe(500);

    prismaMock.report.findUnique.mockRejectedValueOnce(new Error('read down'));
    expect((await asMod(request(app).post('/api/v1/moderation/reports/r1/read'))).status).toBe(500);

    prismaMock.hostReviewRequest.findMany.mockRejectedValueOnce(new Error('host reviews down'));
    expect((await asMod(request(app).get('/api/v1/moderation/host-reviews'))).status).toBe(500);

    prismaMock.hostReviewRequest.findUnique.mockRejectedValueOnce(new Error('host review down'));
    expect((await asMod(request(app).post('/api/v1/moderation/host-reviews/h1/approve'))).status).toBe(500);

    prismaMock.message.findUnique.mockRejectedValueOnce(new Error('hide message down'));
    expect((await asMod(request(app).post('/api/v1/moderation/messages/msg1/hide'))).status).toBe(500);

    prismaMock.message.findUnique.mockRejectedValueOnce(new Error('restore message down'));
    expect((await asMod(request(app).post('/api/v1/moderation/messages/msg1/restore'))).status).toBe(500);

    prismaMock.event.findUnique.mockRejectedValueOnce(new Error('hide event down'));
    expect((await asMod(request(app).post('/api/v1/moderation/events/e1/hide'))).status).toBe(500);

    prismaMock.event.findUnique.mockRejectedValueOnce(new Error('restore event down'));
    expect((await asMod(request(app).post('/api/v1/moderation/events/e1/restore'))).status).toBe(500);

    prismaMock.user.findMany.mockRejectedValueOnce(new Error('member search down'));
    expect((await asMod(request(app).get('/api/v1/moderation/users?q=nima'))).status).toBe(500);

    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('suspend down'));
    expect((await asMod(request(app)
      .post('/api/v1/moderation/users/u2/suspend')
      .send({ days: 7, reason: 'abuse' }))).status).toBe(500);

    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('unsuspend down'));
    expect((await asMod(request(app).post('/api/v1/moderation/users/u2/unsuspend'))).status).toBe(500);

    prismaMock.moderationAppeal.findMany.mockRejectedValueOnce(new Error('appeals down'));
    expect((await asMod(request(app).get('/api/v1/moderation/appeals'))).status).toBe(500);

    prismaMock.moderationAppeal.findUnique.mockRejectedValueOnce(new Error('appeal down'));
    expect((await asMod(request(app).get('/api/v1/moderation/appeals/ap1'))).status).toBe(500);

    prismaMock.moderationAppeal.findUnique.mockRejectedValueOnce(new Error('decision down'));
    expect((await asMod(request(app).post('/api/v1/moderation/appeals/ap1/accept'))).status).toBe(500);

    prismaMock.moderatorAuthEvent.findMany.mockRejectedValueOnce(new Error('auth events down'));
    expect((await asMod(request(app).get('/api/v1/moderation/auth-events'))).status).toBe(500);

    prismaMock.moderationAction.findMany.mockRejectedValueOnce(new Error('actions down'));
    expect((await asMod(request(app).get('/api/v1/moderation/actions'))).status).toBe(500);

    prismaMock.report.count.mockRejectedValueOnce(new Error('stats down'));
    expect((await asMod(request(app).get('/api/v1/moderation/stats'))).status).toBe(500);
  });

  it('logs a malformed TOTP ciphertext and maps an MFA lookup failure', async () => {
    const challengeToken = await startChallenge();
    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValue({
      id: 'ch1',
      moderatorId: 'm1',
      attempts: 0,
      usedAt: null,
      expiresAt: future(),
    });
    prismaMock.moderator.findUnique.mockResolvedValueOnce(mod({ totpSecretEnc: 'not-a-ciphertext' }));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mfa = await request(app)
      .post('/api/v1/moderation/auth/mfa')
      .send({ challengeToken, code: '123456' });
    expect(mfa.status).toBe(401);

    prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValueOnce({
      id: 'ch1', moderatorId: 'm1', attempts: 0, usedAt: null, expiresAt: future(),
    });
    prismaMock.moderator.findUnique.mockRejectedValueOnce(new Error('mfa down'));
    const failed = await request(app)
      .post('/api/v1/moderation/auth/mfa')
      .send({ challengeToken, code: '123456' });
    expect(failed.status).toBe(500);
    expect(consoleError).toHaveBeenCalledWith(
      '[moderation] TOTP verification failed:',
      'Invalid TOTP secret ciphertext'
    );
    consoleError.mockRestore();
  });

  it('rejects a malformed percent cursor', async () => {
    authAsReauthenticated();
    const cursor = await asMod(request(app).get('/api/v1/moderation/reports?cursor=%E0%A4%A'));
    expect(cursor.status).toBe(400);
  });

  it('logs post-commit visibility, notice and host-review effect failures', async () => {
    authAsReauthenticated();
    prismaMock.report.findUnique.mockResolvedValueOnce(report({ targetType: 'EVENT', targetId: 'e1' }));
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.event.findUnique
      .mockResolvedValueOnce({ id: 'e1', hiddenAt: null })
      .mockResolvedValueOnce({ hiddenAt: null, invites: [] });
    prismaMock.event.update.mockResolvedValue({});
    prismaMock.notification.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.chatConversation.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.user.findUnique.mockResolvedValueOnce(person('u1', 'Reporter'));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'REPORT_RESOLVED', data: '{}', createdAt: NOW });
    ioMock.emit.mockImplementationOnce(() => {
      throw new Error('socket down');
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const resolved = await asMod(request(app)
            .post('/api/v1/moderation/reports/r1/resolve')
      .send({ hideTarget: true }));
    expect(resolved.status).toBe(200);
    expect(consoleError).toHaveBeenCalledWith(
      '[moderation] post-resolution visibility effect failed:',
      'socket down'
    );

    prismaMock.report.findUnique.mockResolvedValueOnce(report());
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('notice down'));
    const notice = await asMod(request(app).post('/api/v1/moderation/reports/r1/resolve'));
    expect(notice.status).toBe(200);
    expect(consoleError).toHaveBeenCalledWith(
      '[moderation] report outcome notice failed:',
      'notice down'
    );

    prismaMock.report.findUnique.mockResolvedValueOnce(report());
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('dismiss notice down'));
    const dismissed = await asMod(request(app).post('/api/v1/moderation/reports/r1/dismiss'));
    expect(dismissed.status).toBe(200);
    expect(consoleError).toHaveBeenCalledWith(
      '[moderation] report outcome notice failed:',
      'dismiss notice down'
    );

    prismaMock.hostReviewRequest.findUnique.mockResolvedValueOnce({
      id: 'h1', status: 'PENDING', userId: 'u2', user: person('u2', 'Guest'),
    });
    prismaMock.hostReviewRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.update.mockResolvedValue({});
    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('host notice down'));
    const reviewed = await asMod(request(app).post('/api/v1/moderation/host-reviews/h1/approve'));
    expect(reviewed.status).toBe(200);
    expect(consoleError).toHaveBeenCalledWith(
      '[moderation] host review notice failed:',
      'host notice down'
    );
    consoleError.mockRestore();
  });

  it('maps transaction failures for resolve and dismiss', async () => {
    authAsReauthenticated();
    prismaMock.report.findUnique.mockResolvedValue(report());
    prismaMock.$transaction.mockRejectedValueOnce(new Error('resolve tx down'));
    expect((await asMod(request(app).post('/api/v1/moderation/reports/r1/resolve'))).status).toBe(500);

    prismaMock.$transaction.mockRejectedValueOnce(new Error('dismiss tx down'));
    expect((await asMod(request(app).post('/api/v1/moderation/reports/r1/dismiss'))).status).toBe(500);
  });

  it('lists reports with keyset queues, cursors and filters', async () => {
    authAsReauthenticated();
    const invalid = await asMod(request(app).get('/api/v1/moderation/reports?cursor=not-a-cursor'));
    expect(invalid.status).toBe(400);

    prismaMock.report.findMany.mockResolvedValueOnce([
      report({ createdAt: NOW }), report({ id: 'r2', createdAt: NOW }),
    ]);
    const first = await asMod(request(app).get('/api/v1/moderation/reports?limit=1&queue=newest'));
    expect(first.status).toBe(200);
    expect(first.body.hasMore).toBe(true);
    expect(first.body.nextCursor).toEqual(expect.any(String));

    prismaMock.report.findMany.mockResolvedValue([report()]);
    const cursor = first.body.nextCursor as string;
    for (const queue of ['overdue', 'urgent', 'unread']) {
      const res = await asMod(request(app).get(`/api/v1/moderation/reports?status=ALL&queue=${queue}&cursor=${encodeURIComponent(cursor)}`));
      expect(res.status).toBe(200);
      expect(res.body.queue).toBe(queue);
    }
    expect(prismaMock.report.findMany).toHaveBeenCalled();
  });

  it('reads reports, audits evidence access and is idempotent on mark-read', async () => {
    authAsReauthenticated();
    prismaMock.report.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).get('/api/v1/moderation/reports/r1'))).status).toBe(404);
    prismaMock.report.findUnique.mockResolvedValueOnce(report());
    const detail = await asMod(request(app).get('/api/v1/moderation/reports/r1'));
    expect(detail.status).toBe(200);
    expect(detail.headers['cache-control']).toBe('private, no-store');

    prismaMock.report.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).get('/api/v1/moderation/reports/r1/evidence'))).status).toBe(404);
    prismaMock.report.findUnique.mockResolvedValueOnce(report({ evidence: { snapshotAt: '2026-12-01T00:00:00Z' } }));
    const evidence = await asMod(request(app).get('/api/v1/moderation/reports/r1/evidence'));
    expect(evidence.status).toBe(200);
    expect(evidence.body.data.snapshotAt).toBe('2026-12-01T00:00:00Z');

    prismaMock.report.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/reports/r1/read'))).status).toBe(404);
    prismaMock.report.findUnique.mockResolvedValueOnce(report());
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 1 });
    const read = await asMod(request(app).post('/api/v1/moderation/reports/r1/read'));
    expect(read.status).toBe(200);
    expect(read.body.data.readAt).toEqual(expect.any(String));

    prismaMock.report.findUnique.mockResolvedValueOnce(report({ readAt: NOW }));
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.report.findUnique.mockResolvedValueOnce({ readAt: NOW });
    const replay = await asMod(request(app).post('/api/v1/moderation/reports/r1/read'));
    expect(replay.status).toBe(200);
    expect(replay.body.data.readAt).toBe(NOW.toISOString());
  });

  it('guards and resolves reports, hiding a message and notifying the reporter', async () => {
    authAsReauthenticated();
    prismaMock.report.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/reports/r1/resolve'))).status).toBe(404);
    prismaMock.report.findUnique.mockResolvedValueOnce(report({ status: 'REVIEWED' }));
    expect((await asMod(request(app).post('/api/v1/moderation/reports/r1/resolve'))).status).toBe(409);

    prismaMock.report.findUnique.mockResolvedValueOnce(report());
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await asMod(request(app).post('/api/v1/moderation/reports/r1/resolve'))).status).toBe(409);

    prismaMock.report.findUnique.mockResolvedValueOnce(report());
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.message.findUnique.mockResolvedValueOnce({ id: 'msg1', hiddenAt: null, conversationId: 'c1' });
    prismaMock.message.update.mockResolvedValue({});
    prismaMock.user.findUnique.mockResolvedValueOnce(person('u1', 'Reporter'));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'REPORT_RESOLVED', data: '{}', createdAt: NOW });
    const resolved = await asMod(request(app)
      .post('/api/v1/moderation/reports/r1/resolve')
      .send({ hideTarget: true, note: 'spam' }));
    expect(resolved.status).toBe(200);
    expect(prismaMock.message.update).toHaveBeenCalled();
    expect(prismaMock.notification.create).toHaveBeenCalled();
  });

  it('resolves an event report and applies a profile suspension', async () => {
    authAsReauthenticated();
    prismaMock.report.findUnique.mockResolvedValueOnce(report({ targetType: 'EVENT', targetId: 'e1' }));
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.event.findUnique
      .mockResolvedValueOnce({ id: 'e1', hiddenAt: null })
      .mockResolvedValueOnce({ hiddenAt: null, invites: [{ id: 'i1', senderId: 'u2' }] });
    prismaMock.event.update.mockResolvedValue({});
    prismaMock.notification.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.chatConversation.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.message.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.user.findUnique.mockResolvedValueOnce(person('u1', 'Reporter'));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'REPORT_RESOLVED', data: '{}', createdAt: NOW });
    const eventResolved = await asMod(request(app)
      .post('/api/v1/moderation/reports/r1/resolve')
      .send({ hideTarget: true, note: 'unsafe' }));
    expect(eventResolved.status).toBe(200);
    expect(prismaMock.event.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ hiddenAt: expect.any(Date) }),
    }));
    expect(prismaMock.notification.deleteMany).toHaveBeenCalled();
    const eventUpdates = prismaMock.event.update.mock.calls.length;

    prismaMock.report.findUnique.mockResolvedValueOnce(report({ targetType: 'PROFILE', targetUserId: 'u2' }));
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.findUnique
      .mockResolvedValueOnce(person('u2', 'Member Two'))
      .mockResolvedValueOnce(person('u1', 'Reporter'));
    prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.update.mockResolvedValue({});
    prismaMock.notification.create.mockResolvedValue({ id: 'n2', type: 'REPORT_RESOLVED', data: '{}', createdAt: NOW });
    const suspended = await asMod(request(app)
      .post('/api/v1/moderation/reports/r1/resolve')
      .send({ hideTarget: true, suspensionDays: 3, suspensionReason: 'abuse' }));
    expect(suspended.status).toBe(200);
    expect(prismaMock.user.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ suspendedUntil: expect.any(Date) }),
    }));
    expect(prismaMock.event.update.mock.calls.length).toBe(eventUpdates);
  });

  it('dismisses reports and handles missing, decided and raced rows', async () => {
    authAsReauthenticated();
    prismaMock.report.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/reports/r1/dismiss'))).status).toBe(404);
    prismaMock.report.findUnique.mockResolvedValueOnce(report({ status: 'REVIEWED' }));
    expect((await asMod(request(app).post('/api/v1/moderation/reports/r1/dismiss'))).status).toBe(409);
    prismaMock.report.findUnique.mockResolvedValueOnce(report());
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await asMod(request(app).post('/api/v1/moderation/reports/r1/dismiss'))).status).toBe(409);

    prismaMock.report.findUnique.mockResolvedValueOnce(report());
    prismaMock.report.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.findUnique.mockResolvedValueOnce(person('u1', 'Reporter'));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'REPORT_DISMISSED', data: '{}', createdAt: NOW });
    const ok = await asMod(request(app).post('/api/v1/moderation/reports/r1/dismiss').send({ note: 'no issue' }));
    expect(ok.status).toBe(200);
    expect(prismaMock.moderationAction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'REPORT_DISMISSED', targetId: 'r1' }),
    }));
  });

  it('lists and decides host reviews for approval and rejection', async () => {
    authAsReauthenticated();
    prismaMock.hostReviewRequest.findMany.mockResolvedValue([{ id: 'h1', status: 'PENDING' }]);
    const listed = await asMod(request(app).get('/api/v1/moderation/host-reviews?status=ALL'));
    expect(listed.status).toBe(200);
    expect(listed.body.count).toBe(1);

    prismaMock.hostReviewRequest.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/host-reviews/h1/approve'))).status).toBe(404);
    prismaMock.hostReviewRequest.findUnique.mockResolvedValueOnce({ id: 'h1', status: 'APPROVED', userId: 'u2', user: person('u2', 'Guest') });
    expect((await asMod(request(app).post('/api/v1/moderation/host-reviews/h1/approve'))).status).toBe(409);

    prismaMock.hostReviewRequest.findUnique.mockResolvedValueOnce({ id: 'h1', status: 'PENDING', userId: 'u2', user: person('u2', 'Guest') });
    prismaMock.hostReviewRequest.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await asMod(request(app).post('/api/v1/moderation/host-reviews/h1/approve'))).status).toBe(409);

    prismaMock.hostReviewRequest.findUnique.mockResolvedValueOnce({ id: 'h1', status: 'PENDING', userId: 'u2', user: person('u2', 'Guest') });
    prismaMock.hostReviewRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.update.mockResolvedValue({});
    prismaMock.user.findUnique.mockResolvedValueOnce(person('u2', 'Guest'));
    prismaMock.notification.create.mockResolvedValue({ id: 'n1', type: 'HOST_REVIEW_APPROVED', data: '{}', createdAt: NOW });
    const approved = await asMod(request(app).post('/api/v1/moderation/host-reviews/h1/approve'));
    expect(approved.status).toBe(200);
    expect(approved.body.approved).toBe(true);
    expect(prismaMock.hostReviewRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'h1', status: 'PENDING' },
      data: expect.objectContaining({ status: 'APPROVED' }),
    }));
    expect(prismaMock.moderationAction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'HOST_REVIEW_APPROVED', targetId: 'h1' }),
    }));
    expect(prismaMock.notification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: 'HOST_REVIEW_APPROVED', userId: 'u2' }),
    }));

    prismaMock.hostReviewRequest.findUnique.mockResolvedValueOnce({ id: 'h2', status: 'PENDING', userId: 'u3', user: person('u3', 'Guest 3') });
    prismaMock.hostReviewRequest.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.findUnique.mockResolvedValueOnce(person('u3', 'Guest 3'));
    prismaMock.notification.create.mockResolvedValue({ id: 'n2', type: 'HOST_REVIEW_REJECTED', data: '{}', createdAt: NOW });
    const rejected = await asMod(request(app).post('/api/v1/moderation/host-reviews/h2/reject'));
    expect(rejected.status).toBe(200);
    expect(rejected.body.approved).toBe(false);
  });

  it('hides and restores messages and events, auditing both', async () => {
    authAsReauthenticated();
    prismaMock.message.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/messages/msg1/hide'))).status).toBe(404);
    prismaMock.message.findUnique.mockResolvedValueOnce({ id: 'msg1', hiddenAt: null, conversationId: 'c1' });
    prismaMock.message.update.mockResolvedValue({});
    const hidden = await asMod(request(app).post('/api/v1/moderation/messages/msg1/hide').send({ reason: 'spam' }));
    expect(hidden.status).toBe(200);

    prismaMock.message.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/messages/msg1/restore'))).status).toBe(404);
    prismaMock.message.findUnique.mockResolvedValueOnce({ id: 'msg1', hiddenAt: NOW, conversationId: 'c1' });
    prismaMock.message.update.mockResolvedValue({});
    expect((await asMod(request(app).post('/api/v1/moderation/messages/msg1/restore'))).status).toBe(200);

    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/events/e1/hide'))).status).toBe(404);
    prismaMock.event.findUnique
      .mockResolvedValueOnce({ id: 'e1', hiddenAt: null })
      .mockResolvedValueOnce({ hiddenAt: null, invites: [] });
    prismaMock.event.update.mockResolvedValue({});
    prismaMock.notification.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.chatConversation.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 0 });
    expect((await asMod(request(app).post('/api/v1/moderation/events/e1/hide').send({ reason: 'unsafe' }))).status).toBe(200);

    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/events/e1/restore'))).status).toBe(404);
    prismaMock.event.findUnique.mockResolvedValueOnce({ id: 'e1', title: 'Fika', privateVenue: null, privateVenueHistory: [], hiddenAt: NOW });
    prismaMock.event.update.mockResolvedValue({});
    prismaMock.chatConversation.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.moderationAction.create.mockResolvedValue({ id: 'act1' });
    expect((await asMod(request(app).post('/api/v1/moderation/events/e1/restore'))).status).toBe(200);
  });

  it('searches members read-only with bounded fields and keyset paging', async () => {
    // A search is not a mutation: a normal session, not a stepped-up one, is enough.
    authAs();
    // The real Prisma select returns only these fields; the fake boundary must
    // model that projection instead of leaking the richer user fixture.
    const summary = (overrides: Record<string, any> = {}) => {
      const row = user(overrides);
      return {
        id: row.id, name: row.name, email: row.email, city: row.city,
        isVerified: row.isVerified, isDemo: row.isDemo, deletedAt: row.deletedAt,
        suspendedAt: row.suspendedAt, suspendedUntil: row.suspendedUntil, createdAt: row.createdAt,
      };
    };
    prismaMock.user.findMany.mockResolvedValueOnce([
      summary({ id: 'u2', name: 'Nima Target', email: 'nima@example.test', city: 'Malmö' }),
      summary({ id: 'u3', name: 'Nima Two', email: 'nima2@example.test' }),
    ]);
    const first = await asMod(request(app).get('/api/v1/moderation/users?q=Nima&limit=1'));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ success: true, count: 1, hasMore: true });
    expect(first.body.data[0]).toMatchObject({
      id: 'u2', name: 'Nima Target', email: 'nima@example.test', city: 'Malmö',
    });
    expect(first.body.data[0].password).toBeUndefined();
    expect(first.body.data[0].photos).toBeUndefined();
    expect(first.body.data[0].bio).toBeUndefined();
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const firstCall = prismaMock.user.findMany.mock.calls[0][0];
    expect(firstCall.take).toBe(2);
    expect(firstCall.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(firstCall.select).toEqual(expect.objectContaining({
      id: true, name: true, email: true, city: true, isVerified: true,
      isDemo: true, deletedAt: true, suspendedAt: true, suspendedUntil: true, createdAt: true,
    }));
    expect(firstCall.select.password).toBeUndefined();
    expect(firstCall.select.photos).toBeUndefined();
    expect(prismaMock.moderationAction.create).not.toHaveBeenCalled();
    expect(prismaMock.user.update).not.toHaveBeenCalled();

    const cursor = encodeURIComponent(first.body.nextCursor as string);
    prismaMock.user.findMany.mockResolvedValueOnce([
      summary({ id: 'u3', name: 'Nima Two', email: 'nima2@example.test' }),
    ]);
    const second = await asMod(request(app).get(`/api/v1/moderation/users?q=Nima&limit=1&cursor=${cursor}`));
    expect(second.status).toBe(200);
    expect(second.body.hasMore).toBe(false);
    expect(second.body.nextCursor).toBeNull();
    const secondCall = prismaMock.user.findMany.mock.calls[1][0];
    expect(secondCall.where.AND[1].OR[0]).toEqual({ createdAt: { lt: expect.any(Date) } });

    prismaMock.user.findMany.mockResolvedValueOnce([]);
    const empty = await asMod(request(app).get('/api/v1/moderation/users?q=NoSuchMember'));
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ count: 0, hasMore: false, nextCursor: null, data: [] });
  });

  it('rejects invalid member searches and requires a moderator session', async () => {
    authAs();
    expect((await request(app).get('/api/v1/moderation/users?q=Nima')).status).toBe(401);
    expect((await asMod(request(app).get('/api/v1/moderation/users?q=a'))).status).toBe(400);
    expect((await asMod(request(app).get('/api/v1/moderation/users?q=Nima&limit=0'))).status).toBe(400);
    expect((await asMod(request(app).get('/api/v1/moderation/users?q=Nima&cursor=not-a-cursor'))).status).toBe(400);
    expect(prismaMock.user.findMany).not.toHaveBeenCalled();
  });

  it('suspends and unsuspends members with the notice side effects', async () => {
    authAsReauthenticated();
    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/users/u2/suspend').send({ days: 7, reason: 'abuse' }))).status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValue({ ...person('u2', 'Member Two'), locale: 'en' });
    prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.update.mockResolvedValue({});
    const suspended = await asMod(request(app).post('/api/v1/moderation/users/u2/suspend').send({ days: 7, reason: 'abuse' }));
    expect(suspended.status).toBe(200);
    expect(suspended.body.data.id).toBe('u2');

    prismaMock.user.findUnique.mockReset();
    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/users/u2/unsuspend'))).status).toBe(404);
    prismaMock.user.findUnique.mockResolvedValueOnce(person('u2', 'Member Two'));
    prismaMock.user.update.mockResolvedValue({});
    expect((await asMod(request(app).post('/api/v1/moderation/users/u2/unsuspend'))).status).toBe(200);
  });

  it('serves moderation actions, stats and auth events', async () => {
    authAsReauthenticated();
    prismaMock.moderationAction.findMany.mockResolvedValue([{ id: 'act1', action: 'REPORT_RESOLVED' }]);
    const actions = await asMod(request(app).get('/api/v1/moderation/actions'));
    expect(actions.status).toBe(200);

    prismaMock.report.count.mockResolvedValue(3);
    prismaMock.report.findFirst.mockResolvedValue({ createdAt: NOW });
    prismaMock.hostReviewRequest.count.mockResolvedValue(1);
    prismaMock.moderationAppeal.count.mockResolvedValue(2);
    const stats = await asMod(request(app).get('/api/v1/moderation/stats'));
    expect(stats.status).toBe(200);
    expect(stats.body.data).toMatchObject({
      pendingReports: 3, pendingHostReviews: 1, pendingAppeals: 2,
    });
    expect(stats.body.data.oldestPendingReportAt).toBe(NOW.toISOString());

    prismaMock.moderatorAuthEvent.findMany.mockResolvedValue([{ id: 'a1', event: 'LOGIN_SUCCEEDED' }]);
    const events = await asMod(request(app).get('/api/v1/moderation/auth-events?limit=500'));
    expect(events.status).toBe(200);
    expect(prismaMock.moderatorAuthEvent.findMany.mock.calls[0][0].take).toBe(200);
  });

  it('lists and reads appeals with keyset pagination', async () => {
    authAsReauthenticated();
    expect((await asMod(request(app).get('/api/v1/moderation/appeals?cursor=broken'))).status).toBe(400);

    prismaMock.moderationAppeal.findMany.mockResolvedValueOnce([appeal(), appeal({ id: 'ap2' })]);
    const first = await asMod(request(app).get('/api/v1/moderation/appeals?limit=1'));
    expect(first.status).toBe(200);
    expect(first.body.hasMore).toBe(true);
    expect(first.body.nextCursor).toEqual(expect.any(String));

    prismaMock.moderationAppeal.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).get('/api/v1/moderation/appeals/ap1'))).status).toBe(404);
    prismaMock.moderationAppeal.findUnique.mockResolvedValueOnce(appeal());
    const one = await asMod(request(app).get('/api/v1/moderation/appeals/ap1'));
    expect(one.status).toBe(200);
    expect(one.headers['cache-control']).toBe('private, no-store');
  });

  it('decides appeals and maps not-found, conflict, stale and success', async () => {
    authAsReauthenticated();
    prismaMock.moderationAppeal.findUnique.mockResolvedValueOnce(null);
    expect((await asMod(request(app).post('/api/v1/moderation/appeals/ap1/accept'))).status).toBe(404);
    prismaMock.moderationAppeal.findUnique.mockResolvedValueOnce(appeal({ status: 'REJECTED' }));
    expect((await asMod(request(app).post('/api/v1/moderation/appeals/ap1/accept'))).status).toBe(409);

    prismaMock.moderationAppeal.findUnique.mockResolvedValueOnce(appeal());
    prismaMock.user.findUnique.mockResolvedValueOnce({ suspendedAt: null, deletedAt: null });
    const stale = await asMod(request(app).post('/api/v1/moderation/appeals/ap1/accept'));
    expect(stale.status).toBe(409);
    expect(stale.body.message).toMatch(/suspension changed/);

    prismaMock.moderationAppeal.findUnique.mockResolvedValueOnce(appeal());
    prismaMock.user.findUnique.mockResolvedValueOnce({ suspendedAt: NOW, deletedAt: null });
    prismaMock.moderationAppeal.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await asMod(request(app).post('/api/v1/moderation/appeals/ap1/accept'))).status).toBe(409);

    prismaMock.moderationAppeal.findUnique.mockResolvedValueOnce(appeal());
    prismaMock.user.findUnique.mockResolvedValueOnce({ suspendedAt: NOW, deletedAt: null });
    prismaMock.moderationAppeal.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.updateMany.mockResolvedValueOnce({ count: 1 });
    const accepted = await asMod(request(app).post('/api/v1/moderation/appeals/ap1/accept').send({ note: 'ok' }));
    expect(accepted.status).toBe(200);
    expect(accepted.body.accepted).toBe(true);

    prismaMock.moderationAppeal.findUnique.mockResolvedValueOnce(appeal({ id: 'ap2' }));
    prismaMock.moderationAppeal.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.user.updateMany.mockResolvedValueOnce({ count: 0 });
    const rejected = await asMod(request(app).post('/api/v1/moderation/appeals/ap2/reject').send({ note: 'no' }));
    expect(rejected.status).toBe(200);
    expect(rejected.body.accepted).toBe(false);
  });
});
