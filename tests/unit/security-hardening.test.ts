import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { sanitizeInput, sanitizeString } from '../../src/middlewares/sanitizeInput';
import { loginSchema, registerSchema, resetSchema } from '../../src/modules/auth/auth.shared';
import { calendarFeedHandlers } from '../../src/modules/events/events.feeds';
import { pushNotificationHandlers } from '../../src/modules/notifications/notifications.push';
import { prisma } from '../../src/db/prisma';

describe('sanitizeInput middleware', () => {
  it('strips NUL bytes, unsafe C0 controls, and BiDi overrides while preserving newlines and tabs', () => {
    const raw = 'Salam\u0000\u0007\u202E\u2066\nLine 2\tOK\u007F';
    expect(sanitizeString(raw)).toBe('Salam\nLine 2\tOK');
  });

  it('sanitizes body and query strings, strips prototype pollution keys, and leaves secrets untouched', async () => {
    const app = express();
    app.use(express.json());
    app.use(sanitizeInput);
    app.post('/echo', (req, res) => {
      res.json({
        body: req.body,
        query: req.query,
        hasOwnProto: Object.prototype.hasOwnProperty.call(req.body, '__proto__'),
        hasOwnConstructor: Object.prototype.hasOwnProperty.call(req.body, 'constructor'),
        polluted: ({} as Record<string, unknown>).polluted ?? null,
      });
    });

    const payload =
      '{"name":"Ali\\u0000\\u202E","nested":{"bio":"Hi\\u0007\\nThere"},"password":"p\\u0000w!","__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}}}';

    const res = await request(app)
      .post('/echo?city=Stockholm%00%E2%80%AE')
      .set('Content-Type', 'application/json')
      .send(payload);

    expect(res.status).toBe(200);
    expect(res.body.body.name).toBe('Ali');
    expect(res.body.body.nested.bio).toBe('Hi\nThere');
    // Credentials are never mutated by input sanitization.
    expect(res.body.body.password).toBe('p\u0000w!');
    expect(res.body.query.city).toBe('Stockholm');
    expect(res.body.hasOwnProto).toBe(false);
    expect(res.body.hasOwnConstructor).toBe(false);
    expect(res.body.polluted).toBeNull();
  });

  it('does not corrupt raw Buffer bodies (used by binary image uploads)', () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    const req = { body: buf, query: {}, params: {} } as unknown as express.Request;
    const next = vi.fn();
    sanitizeInput(req, {} as express.Response, next);
    expect(req.body).toBe(buf);
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe('auth schema bounds hardening', () => {
  it('rejects oversized passwords to prevent bcrypt CPU exhaustion', () => {
    const hugePassword = 'a'.repeat(201);
    expect(
      registerSchema.safeParse({
        email: 'user@example.com',
        password: hugePassword,
        name: 'Sara',
        age: 28,
        acceptGuidelines: true,
      }).success
    ).toBe(false);

    expect(
      loginSchema.safeParse({
        email: 'user@example.com',
        password: hugePassword,
      }).success
    ).toBe(false);

    expect(
      resetSchema.safeParse({
        token: 'a'.repeat(32),
        password: hugePassword,
      }).success
    ).toBe(false);
  });

  it('rejects oversized email addresses and unbounded interests/languages arrays', () => {
    const longEmail = `${'a'.repeat(245)}@example.com`;
    expect(
      loginSchema.safeParse({
        email: longEmail,
        password: 'validPassword123',
      }).success
    ).toBe(false);

    expect(
      registerSchema.safeParse({
        email: 'sara@example.com',
        password: 'validPassword123',
        name: 'Sara',
        age: 28,
        acceptGuidelines: true,
        interests: Array.from({ length: 31 }, (_, i) => `interest-${i}`),
      }).success
    ).toBe(false);

    expect(
      registerSchema.safeParse({
        email: 'sara@example.com',
        password: 'validPassword123',
        name: 'Sara',
        age: 28,
        acceptGuidelines: true,
        languages: Array.from({ length: 11 }, () => 'sv'),
      }).success
    ).toBe(false);
  });
});

describe('calendar feed header encoding hardening', () => {
  it('emits ASCII-only Content-Disposition filenames for Swedish cities with diacritics', async () => {
    const spy = vi.spyOn(prisma.event, 'findMany').mockResolvedValue([] as never);
    const headers: Record<string, string> = {};
    const res = {
      set: vi.fn((map: Record<string, string>) => {
        Object.assign(headers, map);
      }),
      status: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
    } as unknown as express.Response;
    const req = { query: { city: 'Göteborg', lang: 'sv' } } as unknown as express.Request;
    const next = vi.fn();

    await calendarFeedHandlers.publicCalendarFeed(req, res, next);
    spy.mockRestore();

    expect(next).not.toHaveBeenCalled();
    expect(headers['Content-Disposition']).toBe('inline; filename="tillsamanas-goteborg.ics"');
    // Verify strictly printable ASCII so Node HTTP header validation never throws ERR_INVALID_CHAR.
    expect(/^[\x20-\x7E]+$/.test(headers['Content-Disposition']!)).toBe(true);
  });
});

describe('push endpoint SSRF hardening', () => {
  it('rejects IPv6 loopback/ULA, IP literals, credentials, and .localhost endpoints', async () => {
    const blockedUrls = [
      'https://[::1]/push',
      'https://[fe80::1]/push',
      'https://[fd00::1]/push',
      'https://127.0.0.1/push',
      'https://169.254.169.254/latest/meta-data',
      'https://user:pass@fcm.googleapis.com/fcm/send/abc',
      'https://sub.localhost/push',
      'http://fcm.googleapis.com/fcm/send/abc',
    ];

    for (const endpoint of blockedUrls) {
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
      } as unknown as express.Response;
      const req = {
        user: { id: 'u1' },
        headers: {},
        body: {
          platform: 'web',
          endpoint,
          p256dh: 'key',
          auth: 'auth-secret',
        },
      } as unknown as express.Request;
      await pushNotificationHandlers.subscribe(req as never, res, vi.fn());
      expect(res.status).toHaveBeenCalledWith(400);
    }
  });
});
