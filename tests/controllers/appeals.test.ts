import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, future, user } from './support/fixtures';
import { appealToken } from './support/tokens';
import { AppealsController } from '../../src/modules/appeals/appeals.controller';

describe('appeals', () => {
  it('renders an invalid page for a missing token and a not-suspended page for a live member', async () => {
    const invalid = await request(app).get('/api/v1/appeals');
    expect(invalid.status).toBe(404);
    expect(invalid.type).toBe('text/html');

    prismaMock.user.findUnique.mockResolvedValue(
      user({ id: 'u1', suspendedAt: null, suspendedUntil: null })
    );
    const token = appealToken('u1');
    const live = await request(app).get(`/api/v1/appeals?token=${token}`);
    expect(live.status).toBe(409);
  });

  it('rejects a link bound to a previous address, missing address or suspension episode', async () => {
    const active = user({ suspendedAt: NOW, suspendedUntil: null });
    prismaMock.user.findUnique.mockResolvedValue(active);
    const oldEmail = await request(app).get(
      `/api/v1/appeals?token=${appealToken('u1', 'old@example.test', NOW)}`
    );
    expect(oldEmail.status).toBe(404);
    expect(oldEmail.type).toBe('text/html');

    const oldEpisode = await request(app).get(
      `/api/v1/appeals?token=${appealToken('u1', 'u1@example.test', new Date(NOW.getTime() - 60_000))}`
    );
    expect(oldEpisode.status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValue({ ...active, email: null });
    const noEmail = await request(app).get(`/api/v1/appeals?token=${appealToken('u1')}`);
    expect(noEmail.status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValue(active);
    const stale = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .send({
        token: appealToken('u1', 'old@example.test', NOW),
        message: 'A sufficiently long appeal message.',
      });
    expect(stale.status).toBe(404);
    expect(stale.body.code).toBe('INVALID');

    const staleEpisode = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .send({
        token: appealToken('u1', 'u1@example.test', new Date(NOW.getTime() - 60_000)),
        message: 'A sufficiently long appeal message.',
      });
    expect(staleEpisode.status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValue({ ...active, email: null });
    const noEmailSubmit = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .send({ token: appealToken('u1'), message: 'A sufficiently long appeal message.' });
    expect(noEmailSubmit.status).toBe(404);
    expect(prismaMock.moderationAppeal.create).not.toHaveBeenCalled();
  });

  it('falls back to English when the member or saved locale is not usable', async () => {
    const token = appealToken('u1');
    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    const missing = await request(app).get(`/api/v1/appeals?token=${token}`);
    expect(missing.status).toBe(404);
    expect(missing.type).toBe('text/html');

    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ suspendedAt: NOW, suspendedUntil: null, locale: 'de' as never })
    );
    const fallback = await request(app).get(`/api/v1/appeals?token=${token}`);
    expect(fallback.status).toBe(200);
    expect(fallback.text).toContain('<html lang="en" dir="ltr">');
  });

  it('passes a failure to Express when the response is already committed', async () => {
    const next = vi.fn();
    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('db down'));
    const res = {
      headersSent: true,
      setHeader: vi.fn(),
    };
    await AppealsController.submit(
      {
        body: { token: appealToken('u1'), message: 'A valid appeal message.' },
        query: {},
        accepts: () => 'json',
      } as never,
      res as never,
      next
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.setHeader).toHaveBeenCalled();
  });

  it('shows the localized retry page when a browser submission fails', async () => {
    const token = appealToken('u1');
    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('db down'));
    const res = await request(app)
      .post('/api/v1/appeals')
      .type('form')
      .send({ token, message: 'A valid appeal message.' });
    expect(res.status).toBe(500);
    expect(res.type).toBe('text/html');
    expect(res.text).toContain('role="alert"');
  });

  it('renders the form for an actively suspended member', async () => {
    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: null })
    );
    const token = appealToken('u1');
    const res = await request(app).get(`/api/v1/appeals?token=${token}&lang=sv`);
    expect(res.status).toBe(200);
    expect(res.type).toBe('text/html');
  });

  it('uses the account locale when an emailed link has no lang query', async () => {
    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: null, locale: 'sv' })
    );
    const token = appealToken('u1');
    const res = await request(app).get(`/api/v1/appeals?token=${token}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('<html lang="sv" dir="ltr">');
    expect(res.text).toContain('Begär omprövning av kontobegränsning');
  });

  it('validates message length in HTML and JSON and preserves the failed form', async () => {
    const token = appealToken('u1');
    const html = await request(app)
      .post('/api/v1/appeals')
      .type('form')
      .send({ token, message: 'short <b>' });
    expect(html.status).toBe(400);
    expect(html.type).toBe('text/html');
    expect(html.text).toContain('id="message-error"');
    expect(html.text).toContain('aria-invalid="true"');
    expect(html.text).toContain('aria-describedby="message-error"');
    expect(html.text).toContain('autofocus');
    expect(html.text).toContain('short &lt;b&gt;');

    const json = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .send({ token, message: 'short' });
    expect(json.status).toBe(400);
    expect(json.body.success).toBe(false);
    expect(json.body.code).toBe('INVALID_MESSAGE');
  });

  it('re-renders an invalid message with the full suspension context and without a token', async () => {
    const token = appealToken('u1');
    prismaMock.user.findUnique.mockResolvedValue(
      user({
        email: 'u1@example.test',
        suspendedAt: NOW,
        suspendedUntil: future(60),
        suspensionReason: 'spam',
      })
    );
    const withContext = await request(app)
      .post('/api/v1/appeals')
      .type('form')
      .send({ token, message: 'short' });
    expect(withContext.status).toBe(400);
    expect(withContext.type).toBe('text/html');
    expect(withContext.text).toContain('Member One');
    expect(withContext.text).toContain('spam');

    const noToken = await request(app)
      .post('/api/v1/appeals')
      .type('form')
      .send({ message: 'short' });
    expect(noToken.status).toBe(400);
    expect(noToken.type).toBe('text/html');
    expect(prismaMock.moderationAppeal.create).not.toHaveBeenCalled();
  });

  it('renders a durable pending appeal with its text and timestamp', async () => {
    const token = appealToken('u1');
    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: future(60), suspensionReason: 'spam' })
    );
    prismaMock.moderationAppeal.findFirst.mockResolvedValue({
      id: 'a1',
      message: 'Please review this <b>carefully</b>.',
      createdAt: NOW,
    });

    const res = await request(app).get(`/api/v1/appeals?token=${token}&lang=en`);
    expect(res.status).toBe(200);
    expect(res.type).toBe('text/html');
    expect(res.text).not.toContain('<form');
    expect(res.text).toContain('Your request is waiting for review');
    expect(res.text).toContain('Please review this &lt;b&gt;carefully&lt;/b&gt;.');
    expect(res.text).toContain(`datetime="${NOW.toISOString()}"`);
    expect(res.text).toContain('Restriction reason');
    expect(res.text).toContain('spam');
    expect(prismaMock.moderationAppeal.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'u1',
          status: 'PENDING',
          createdAt: { gte: NOW },
        }),
      })
    );
  });

  it('returns the existing pending request when a stale form is submitted again', async () => {
    const token = appealToken('u1');
    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: null, suspensionReason: 'spam' })
    );
    prismaMock.moderationAppeal.count.mockResolvedValue(1);
    prismaMock.moderationAppeal.findFirst.mockResolvedValue({
      id: 'a1',
      message: 'The first request is already stored.',
      createdAt: NOW,
    });

    const res = await request(app)
      .post('/api/v1/appeals')
      .type('form')
      .send({ token, message: 'A second request from a stale tab.' });

    expect(res.status).toBe(303);
    expect(res.headers.location).toContain('duplicate=1');
    const page = await request(app).get(res.headers.location);
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('<form');
    expect(page.text).toContain('You already have a request waiting for review');
    expect(page.text).toContain('The first request is already stored.');
    expect(page.text).toContain('role="alert"');
    expect(prismaMock.moderationAppeal.create).not.toHaveBeenCalled();
  });

  it('maps invalid, not-suspended and rate-limited submit results to JSON', async () => {
    const invalid = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .send({ token: 'bad', message: 'A sufficiently long appeal message.' });
    expect(invalid.status).toBe(404);

    const token = appealToken('u1');
    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: null, suspendedUntil: null })
    );
    const live = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .send({ token, message: 'A sufficiently long appeal message.' });
    expect(live.status).toBe(409);

    prismaMock.user.findUnique.mockResolvedValue(user({ suspendedAt: NOW, suspendedUntil: null }));
    prismaMock.moderationAppeal.count.mockResolvedValue(1);
    const limited = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .send({ token, message: 'A sufficiently long appeal message.' });
    expect(limited.status).toBe(429);
  });

  it('stores a valid appeal and renders the confirmation page', async () => {
    const token = appealToken('u1');
    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: null, suspensionReason: 'spam' })
    );
    prismaMock.moderationAppeal.count.mockResolvedValue(0);
    prismaMock.moderationAppeal.create.mockResolvedValue({ id: 'a1', createdAt: NOW });
    const res = await request(app)
      .post('/api/v1/appeals')
      .type('form')
      .send({ token, message: 'Please review this suspension carefully.', lang: 'fa' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toContain('/api/v1/appeals?token=');
    expect(res.headers.location).toContain('lang=fa');
    expect(prismaMock.moderationAppeal.create).toHaveBeenCalled();
  });

  it('renders the HTML error branch and returns JSON on success', async () => {
    const invalid = await request(app)
      .post('/api/v1/appeals')
      .type('form')
      .send({ token: 'bad', message: 'A sufficiently long appeal message.' });
    expect(invalid.status).toBe(404);
    expect(invalid.type).toBe('text/html');

    const token = appealToken('u1');
    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: null, suspensionReason: 'spam' })
    );
    prismaMock.moderationAppeal.count.mockResolvedValue(0);
    prismaMock.moderationAppeal.create.mockResolvedValue({ id: 'a2', createdAt: NOW });
    const json = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .send({ token, message: 'A sufficiently long appeal message.' });
    expect(json.status).toBe(201);
    expect(json.body.data).toMatchObject({ id: 'a2', status: 'PENDING' });
  });

  it('keeps a timed suspension appealable only until it expires', async () => {
    const token = appealToken('u1');
    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: future(60) })
    );
    const active = await request(app).get(`/api/v1/appeals?token=${token}`);
    expect(active.status).toBe(200);
    expect(active.type).toBe('text/html');
    expect(active.text).toContain('Member One');
    expect(active.text).toContain('name="token"');

    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: new Date(Date.now() - 60_000) })
    );
    const expired = await request(app).get(`/api/v1/appeals?token=${token}`);
    expect(expired.status).toBe(409);
    expect(expired.type).toBe('text/html');
    expect(expired.text).toContain('currently restricted');
  });

  it('uses the query token when the submitted form omits one', async () => {
    const token = appealToken('u1');
    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: null })
    );
    prismaMock.moderationAppeal.count.mockResolvedValue(0);
    prismaMock.moderationAppeal.create.mockResolvedValue({ id: 'a3', createdAt: NOW });
    const res = await request(app)
      .post(`/api/v1/appeals?token=${encodeURIComponent(token)}`)
      .type('form')
      .send({ message: 'Please review this suspension carefully.' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toContain(encodeURIComponent(token));
    expect(prismaMock.moderationAppeal.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'u1',
          message: 'Please review this suspension carefully.',
        }),
      })
    );
  });

  it('rejects a JSON submission with neither a token nor a message', async () => {
    const res = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .type('form')
      .send({});
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      success: false,
      code: 'INVALID_MESSAGE',
      message: 'Appeal message must be 10-2000 characters',
    });
    expect(prismaMock.moderationAppeal.create).not.toHaveBeenCalled();
  });

  it('returns 404 for a valid message without any token', async () => {
    const res = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .type('form')
      .send({ message: 'Please review this suspension carefully.' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      success: false,
      code: 'INVALID',
      message: 'Invalid or expired appeal link',
    });
    expect(prismaMock.moderationAppeal.create).not.toHaveBeenCalled();
  });

  it('maps store failures to a localized HTML retry page and JSON for API clients', async () => {
    const token = appealToken('u1');
    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('db down'));
    const html = await request(app)
      .get(`/api/v1/appeals?token=${token}&lang=sv`)
      .set('Accept', 'text/html');
    expect(html.status).toBe(500);
    expect(html.type).toBe('text/html');
    expect(html.text).toContain('<html lang="sv" dir="ltr">');
    expect(html.text).toContain('Begäran kunde inte skickas. Försök igen.');
    expect(html.text).toContain('role="alert"');
    expect(html.text).toContain('autofocus');
    expect(html.text).not.toContain('<form');

    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('db down'));
    const json = await request(app)
      .get(`/api/v1/appeals?token=${token}`)
      .set('Accept', 'application/json');
    expect(json.status).toBe(500);
    expect(json.type).toBe('application/json');

    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: null })
    );
    prismaMock.moderationAppeal.count.mockResolvedValue(0);
    prismaMock.moderationAppeal.create.mockRejectedValueOnce(new Error('db down'));
    const submit = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'text/html')
      .type('form')
      .send({ token, message: 'Please review this suspension carefully.', lang: 'fa' });
    expect(submit.status).toBe(500);
    expect(submit.text).toContain('<html lang="fa" dir="rtl">');
    expect(submit.text).toContain('درخواست ثبت نشد');
  });
});
