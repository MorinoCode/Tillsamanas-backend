import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, config } from './support/context';
import { prismaMock } from './support/prisma';
import {
  NOW,
  conversation,
  message,
  registrationBody,
  user,
} from './support/fixtures';
import { authHeader, loginAs } from './support/http';
import { preferencesToken, unsubscribeToken } from './support/tokens';
import { COMMUNITY_GUIDELINES_VERSION } from '../../src/services/guidelines';

function expectInternalServerError(res: { status: number; body: unknown }): void {
  expect(res.status).toBe(500);
  expect(res.body).toEqual({ success: false, message: 'Internal server error' });
}

describe('auth side-effect and error paths', () => {
  it('still registers when verification mail or device recording fails', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.user.create.mockResolvedValue(
      user({ id: 'u9', email: 'new@example.test' })
    );
    prismaMock.emailOutbox.createMany.mockRejectedValue(new Error('mail down'));

    const mailDown = await request(app)
      .post('/api/v1/auth/register')
      .send(registrationBody());
    expect(mailDown.status).toBe(201);
    expect(mailDown.body.data.emailVerificationSent).toBe(false);

    prismaMock.emailOutbox.createMany.mockResolvedValue({ count: 1 });
    prismaMock.knownDevice.findUnique.mockRejectedValue(new Error('device down'));
    const deviceDown = await request(app)
      .post('/api/v1/auth/register')
      .send(registrationBody());
    expect(deviceDown.status).toBe(201);
  });

  it('surfaces an unexpected registration failure instead of swallowing it', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.user.create.mockRejectedValue({ code: 'P2001' });
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send(registrationBody());
    expectInternalServerError(res);
  });

  it('skips reset and verification mail when the account has no address', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user({ email: null }));
    await expect(
      request(app)
        .post('/api/v1/auth/forgot-password')
        .send({ email: 'u1@example.test' })
    ).resolves.toMatchObject({ status: 200 });

    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ email: null, isVerified: false })
    );
    const resend = await request(app)
      .post('/api/v1/auth/resend-verification')
      .set(authHeader(token))
      .send({});
    expect(resend.status).toBe(200);
    expect(resend.body.sent).toBe(false);
  });

  it('logs in when the device record cannot be written', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    prismaMock.knownDevice.findUnique.mockRejectedValue(new Error('device down'));
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });
    expect(res.status).toBe(200);
  });

  it('does not fail password reset when its email cannot be queued', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'u1', email: 'u1@example.test', deletedAt: null }]);
    prismaMock.emailOutbox.createMany.mockRejectedValue(new Error('mail down'));
    const res = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'u1@example.test' });
    expect(res.status).toBe(200);
  });

  it('routes guidelines, verification and confirmation database failures', async () => {
    const token = loginAs();
    prismaMock.user.update.mockRejectedValue(new Error('db down'));

    const guidelines = await request(app)
      .post('/api/v1/auth/accept-guidelines')
      .set(authHeader(token))
      .send({ version: COMMUNITY_GUIDELINES_VERSION });
    expectInternalServerError(guidelines);

    prismaMock.authToken.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.authToken.findUnique.mockResolvedValue({ userId: 'u1' });
    prismaMock.user.findUnique.mockResolvedValueOnce(user());
    const verified = await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ token: 'x'.repeat(20) });
    expectInternalServerError(verified);

    prismaMock.emailChangeRequest.findFirst.mockRejectedValue(new Error('db down'));
    const confirm = await request(app)
      .post('/api/v1/auth/confirm-email-change')
      .send({ token: 'x'.repeat(20) });
    expectInternalServerError(confirm);
  });

  it('routes resend lookup and logout revocation failures', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockRejectedValue(new Error('db down'));
    const resend = await request(app)
      .post('/api/v1/auth/resend-verification')
      .set(authHeader(token))
      .send({});
    expectInternalServerError(resend);

    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.session.updateMany.mockRejectedValue(new Error('db down'));
    const logout = await request(app)
      .post('/api/v1/auth/logout')
      .send({ refreshToken: 'r'.repeat(20) });
    expectInternalServerError(logout);

    const logoutAll = await request(app)
      .post('/api/v1/auth/logout-all')
      .set(authHeader(token));
    expectInternalServerError(logoutAll);
  });
});

describe('chat failure paths', () => {
  it('routes conversation and message query failures', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findMany.mockRejectedValue(new Error('db down'));
    const list = await request(app)
      .get('/api/v1/chat/conversations')
      .set(authHeader(token));
    expectInternalServerError(list);

    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.message.findMany.mockRejectedValue(new Error('db down'));
    const messages = await request(app)
      .get('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token));
    expectInternalServerError(messages);
  });

  it('returns 404 when sending to an unknown conversation', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/v1/chat/conversations/missing/messages')
      .set(authHeader(token))
      .send({ text: 'hello' });
    expect(res.status).toBe(404);
  });

  it('handles a hidden and a missing retry after a uniqueness race', async () => {
    const token = loginAs();
    prismaMock.chatConversation.findUnique.mockResolvedValue(conversation());
    prismaMock.block.findFirst.mockResolvedValue(null);
    prismaMock.message.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(
        message({ id: 'm9', senderId: 'u1', hiddenAt: NOW, clientMessageId: 'client-1' })
      );
    prismaMock.message.create.mockRejectedValueOnce({ code: 'P2002' });

    const hidden = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hello', clientMessageId: 'client-1' });
    expect(hidden.status).toBe(410);

    prismaMock.message.findUnique.mockReset().mockResolvedValue(null);
    prismaMock.message.create.mockRejectedValueOnce({ code: 'P2002' });
    const missing = await request(app)
      .post('/api/v1/chat/conversations/c1/messages')
      .set(authHeader(token))
      .send({ text: 'hello', clientMessageId: 'client-1' });
    expectInternalServerError(missing);
  });
});

describe('email preference language and failure paths', () => {
  it('renders a localized invalid page without a token or with an unknown token', async () => {
    const missing = await request(app).get('/api/v1/email/preferences?lang=fa');
    expect(missing.status).toBe(404);
    expect(missing.text).toContain('این لینک معتبر نیست');

    const invalidUpdate = await request(app)
      .post('/api/v1/email/preferences')
      .send({ token: 'bad' });
    expect(invalidUpdate.status).toBe(404);

    const invalidUnsubscribe = await request(app)
      .post('/api/v1/email/unsubscribe')
      .send({ token: 'bad' });
    expect(invalidUnsubscribe.status).toBe(404);
  });

  it('routes lookup failures from every preference endpoint', async () => {
    prismaMock.user.findFirst.mockRejectedValue(new Error('db down'));

    const show = await request(app).get(
      `/api/v1/email/preferences?token=${preferencesToken()}`
    );
    expectInternalServerError(show);

    const update = await request(app)
      .post('/api/v1/email/preferences')
      .send({ token: preferencesToken() });
    expectInternalServerError(update);

    const showUnsub = await request(app).get(
      `/api/v1/email/unsubscribe?token=${unsubscribeToken()}`
    );
    expectInternalServerError(showUnsub);

    const unsub = await request(app)
      .post('/api/v1/email/unsubscribe')
      .send({ token: unsubscribeToken() });
    expectInternalServerError(unsub);
  });
});

describe('profile serialization edge cases', () => {
  it('treats missing and malformed photo JSON as an empty list', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ photos: null, languages: null, interests: null, _count: { eventRsvps: 2 } })
    );
    const missing = await request(app)
      .get('/api/v1/users/me')
      .set(authHeader(token));
    expect(missing.status).toBe(200);
    expect(missing.body.data.photos).toEqual([]);

    prismaMock.user.findUnique.mockResolvedValue(
      user({ photos: '{not json', languages: '', interests: '', _count: { eventRsvps: 0 } })
    );
    const malformed = await request(app)
      .get('/api/v1/users/me')
      .set(authHeader(token));
    expect(malformed.status).toBe(200);
    expect(malformed.body.data.photos).toEqual([]);
  });
});

describe('report alert failure', () => {
  it('rolls back the report when its alert cannot be queued', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u2' }));
    prismaMock.report.create.mockResolvedValue({ id: 'r1', status: 'PENDING', createdAt: NOW });
    prismaMock.emailOutbox.createMany.mockRejectedValue(new Error('queue down'));
    config.reportEmail = 'safety@example.test';

    const res = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'PROFILE', targetId: 'u2', reason: 'SPAM' });
    expect(res.status).toBe(500);
    expect(prismaMock.report.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ reporterId: 'u1' }) })
    );
  });
});
