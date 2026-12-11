import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, config } from './support/context';
import { prismaMock } from './support/prisma';
import { signedWebhook } from './support/requests';
import { captureServerError } from '../../src/services/errorTracking';

describe('email webhooks', () => {
  it('is disabled without a configured secret and rejects a wrong secret', async () => {
    config.mail.webhookSecret = '';
    const disabled = await signedWebhook({ type: 'bounce', email: 'a@example.test' });
    expect(disabled.status).toBe(503);

    config.mail.webhookSecret = 'test-webhook-secret';
    const forbidden = await request(app)
      .post('/api/v1/webhooks/email')
      .set('x-webhook-secret', 'wrong')
      .send({ type: 'bounce', email: 'a@example.test' });
    expect(forbidden.status).toBe(401);
  });

  it('suppresses a bounce and appends the bounce event', async () => {
    prismaMock.emailSuppression.upsert.mockResolvedValue({});
    prismaMock.emailBounce.create.mockResolvedValue({});
    const res = await signedWebhook({ type: 'bounce', email: 'A@Example.test', reason: 'mailbox full' });
    expect(res.status).toBe(200);
    expect(prismaMock.emailSuppression.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: 'a@example.test' } })
    );
    expect(prismaMock.emailBounce.create).toHaveBeenCalled();
  });

  it('accepts provider shapes, ignores delivered mail and tolerates duplicates', async () => {
    prismaMock.emailSuppression.upsert.mockResolvedValue({});
    prismaMock.emailComplaint.create.mockRejectedValue({ code: 'P2002' });
    const postmark = await signedWebhook({
      RecordType: 'SpamComplaint',
      Email: 'B@Example.test',
      Description: 'spam',
      MessageID: 'evt-1',
    });
    expect(postmark.status).toBe(200);

    const resend = await signedWebhook({
      type: 'email.complained',
      data: { to: ['c@example.test'], bounce: { message: 'bad' } },
    });
    expect(resend.status).toBe(200);

    const delivered = await signedWebhook({ type: 'delivered', email: 'd@example.test' });
    expect(delivered.status).toBe(200);
  });

  it('returns 400 for garbage and 200 for an ignored known event without an address', async () => {
    const garbage = await signedWebhook({ nonsense: true });
    expect(garbage.status).toBe(400);
    const ignored = await signedWebhook({ type: 'opened' });
    expect(ignored.status).toBe(200);
  });

  it('treats a Postmark Bounce as a bounce and ignores one without an address', async () => {
    prismaMock.emailSuppression.upsert.mockResolvedValue({});
    prismaMock.emailBounce.create.mockResolvedValue({});
    const typed = await signedWebhook({
      RecordType: 'Bounce',
      Email: 'E@Example.test',
      Type: 'HardBounce',
      MessageID: 'evt-b',
    });
    expect(typed.status).toBe(200);
    expect(prismaMock.emailBounce.create).toHaveBeenCalledWith({
      data: { email: 'e@example.test', reason: 'HardBounce', providerEventId: 'evt-b' },
    });

    prismaMock.emailBounce.create.mockClear();
    prismaMock.emailSuppression.upsert.mockClear();
    const noAddress = await signedWebhook({ RecordType: 'Bounce' });
    expect(noAddress.status).toBe(200);
    expect(noAddress.body).toEqual({ success: true });
    expect(prismaMock.emailSuppression.upsert).not.toHaveBeenCalled();
    expect(prismaMock.emailBounce.create).not.toHaveBeenCalled();
  });

  it('accepts a Resend bounce that only carries data.email and a plain reason', async () => {
    prismaMock.emailSuppression.upsert.mockResolvedValue({});
    prismaMock.emailBounce.create.mockResolvedValue({});
    const res = await signedWebhook({
      type: 'email.bounced',
      data: { email: 'F@Example.test' },
      reason: 'mailbox disabled',
    });
    expect(res.status).toBe(200);
    expect(prismaMock.emailBounce.create).toHaveBeenCalledWith({
      data: { email: 'f@example.test', reason: 'mailbox disabled', providerEventId: null },
    });
  });

  it('falls back to the body address, event noun and event type for a bare complaint', async () => {
    prismaMock.emailSuppression.upsert.mockResolvedValue({});
    prismaMock.emailComplaint.create.mockResolvedValue({});
    const bare = await signedWebhook({ type: 'spam', email: 'G@Example.test' });
    expect(bare.status).toBe(200);
    expect(prismaMock.emailSuppression.upsert).toHaveBeenCalledWith({
      where: { email: 'g@example.test' },
      create: { email: 'g@example.test', type: 'complaint', reason: 'complaint' },
      update: { type: 'complaint', reason: 'complaint' },
    });
    expect(prismaMock.emailComplaint.create).toHaveBeenCalledWith({
      data: { email: 'g@example.test', reason: 'complaint', providerEventId: null },
    });

    const noAddress = await signedWebhook({ type: 'bounce' });
    expect(noAddress.status).toBe(200);
    expect(prismaMock.emailSuppression.upsert).toHaveBeenCalledTimes(1);
  });

  it('rejects a request without the secret header and returns 500 when the provider log fails', async () => {
    const missing = await request(app)
      .post('/api/v1/webhooks/email')
      .send({ type: 'bounce', email: 'a@example.test' });
    expect(missing.status).toBe(401);

    prismaMock.emailSuppression.upsert.mockResolvedValue({});
    prismaMock.emailBounce.create.mockRejectedValue({ code: 'P500' });
    const failed = await signedWebhook({ type: 'bounce', email: 'H@Example.test' });
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({
      success: false,
      message: 'Internal server error',
    });
    expect(captureServerError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'P500' }),
      expect.anything(),
      500
    );
    expect(prismaMock.emailBounce.create).toHaveBeenCalledWith({
      data: { email: 'h@example.test', reason: 'bounce', providerEventId: null },
    });
  });
});
