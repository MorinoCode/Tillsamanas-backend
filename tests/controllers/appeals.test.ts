import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, future, user } from './support/fixtures';
import { appealToken } from './support/tokens';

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

  it('renders the form for an actively suspended member', async () => {
    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: null })
    );
    const token = appealToken('u1');
    const res = await request(app).get(`/api/v1/appeals?token=${token}&lang=sv`);
    expect(res.status).toBe(200);
    expect(res.type).toBe('text/html');
  });

  it('validates message length in HTML and JSON', async () => {
    const token = appealToken('u1');
    const html = await request(app)
      .post('/api/v1/appeals')
      .type('form')
      .send({ token, message: 'short' });
    expect(html.status).toBe(400);
    expect(html.type).toBe('text/html');

    const json = await request(app)
      .post('/api/v1/appeals')
      .set('Accept', 'application/json')
      .send({ token, message: 'short' });
    expect(json.status).toBe(400);
    expect(json.body.success).toBe(false);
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
      .send({ token, message: 'Please review this suspension carefully.' });
    expect(res.status).toBe(201);
    expect(res.type).toBe('text/html');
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
    expect(res.status).toBe(201);
    expect(res.type).toBe('text/html');
    expect(res.text).toContain('received');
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

  it('maps appeal page and submit store failures to 500', async () => {
    const token = appealToken('u1');
    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('db down'));
    expect((await request(app).get(`/api/v1/appeals?token=${token}`)).status).toBe(500);

    prismaMock.user.findUnique.mockResolvedValue(
      user({ suspendedAt: NOW, suspendedUntil: null })
    );
    prismaMock.moderationAppeal.count.mockResolvedValue(0);
    prismaMock.moderationAppeal.create.mockRejectedValueOnce(new Error('db down'));
    expect((await request(app)
      .post('/api/v1/appeals')
      .type('form')
      .send({ token, message: 'Please review this suspension carefully.' })).status).toBe(500);
  });
});
