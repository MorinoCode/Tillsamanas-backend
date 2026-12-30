import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, resetPrisma } from '../controllers/support/prisma';

const { sendNotificationMock } = vi.hoisted(() => ({
  sendNotificationMock: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({ prisma: prismaMock }));
vi.mock('web-push', () => ({ default: { sendNotification: sendNotificationMock } }));
vi.mock('../../src/modules/chat/chat.gateway', () => ({
  getSocketIO: () => null,
  disconnectSessionSockets: vi.fn(),
}));
vi.mock('../../src/services/devices', () => ({
  touchKnownDevice: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/services/sessions', () => ({
  createSession: vi.fn().mockResolvedValue({
    sessionId: 'sess-1',
    refreshToken: 'refresh-tok-1234567890',
    expiresAt: new Date('2027-01-01T00:00:00.000Z'),
  }),
  revokeAllSessions: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/services/userLocks', () => ({
  lockLiveUser: vi.fn().mockResolvedValue(true),
}));

import { config } from '../../src/config';
import { sanitizeInput } from '../../src/middlewares/sanitizeInput';
import { getAllowedAppleClientIds } from '../../src/modules/auth/auth.apple';
import { verifyGoogleIdToken } from '../../src/modules/auth/auth.google';
import { clearJwksCache, oauthHandler } from '../../src/modules/auth/auth.oauth';
import { registerSchema } from '../../src/modules/auth/auth.shared';
import { createDueEventReminders } from '../../src/services/emailOutbox';
import { rsvpEmail, weeklyDigestEmail } from '../../src/services/emailTemplates/events';
import { eventFeedIcs } from '../../src/services/ics';
import {
  detectImageMime,
  getUploadRootDir,
  MAX_UPLOAD_BYTES,
  processImageToWebp,
  saveUploadedImage,
} from '../../src/services/imageUpload';
import { notifyEventAttendees } from '../../src/services/notifications';
import { getMissingProfileFields } from '../../src/services/profileCompleteness';
import { sendPushToUser } from '../../src/services/pushNotifications';
import { createWeeklyDigests } from '../../src/services/weeklyDigest';

function makeRes() {
  const res: any = { statusCode: 200, body: null, headers: {} as Record<string, string> };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  res.setHeader = (name: string, value: string) => {
    res.headers[name.toLowerCase()] = value;
  };
  res.cookie = vi.fn();
  return res;
}

describe('Core, auth, and service coverage branches', () => {
  const origPublicWebUrl = config.publicWebUrl;
  const origPublicApiUrl = config.publicApiUrl;
  const origAuthRefreshCookie = config.authRefreshCookie;

  beforeEach(() => {
    resetPrisma();
    vi.clearAllMocks();
    clearJwksCache();
    config.publicWebUrl = origPublicWebUrl;
    config.publicApiUrl = origPublicApiUrl;
    config.authRefreshCookie = origAuthRefreshCookie;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    config.publicWebUrl = origPublicWebUrl;
    config.publicApiUrl = origPublicApiUrl;
    config.authRefreshCookie = origAuthRefreshCookie;
  });

  it('sanitizeInput handles Buffer/Date values, forbidden keys in query/params, and missing query/params', () => {
    const next = vi.fn();
    const now = new Date('2026-06-01T12:00:00.000Z');
    const buf = Buffer.from('raw-bytes');
    const req: any = {
      body: { date: now, bin: buf, text: 'hi\u0000' },
      query: { constructor: 'bad', prototype: 'bad', q: 'ok\u202E' },
      params: { __proto__: 'bad', prototype: 'bad', id: 'p1\u0007' },
    };
    sanitizeInput(req, {} as any, next);
    expect(req.body.date).toBe(now);
    expect(req.body.bin).toBe(buf);
    expect(req.body.text).toBe('hi');
    expect(Object.prototype.hasOwnProperty.call(req.query, 'constructor')).toBe(false);
    expect(req.query.q).toBe('ok');
    expect(Object.prototype.hasOwnProperty.call(req.params, 'prototype')).toBe(false);
    expect(req.params.id).toBe('p1');
    expect(next).toHaveBeenCalledTimes(1);

    const reqMissing: any = { body: 'plain' };
    sanitizeInput(reqMissing, {} as any, next);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('auth.apple reads fallback APPLE_CLIENT_ID when APPLE_CLIENT_IDS is empty', () => {
    vi.stubEnv('APPLE_CLIENT_IDS', '');
    vi.stubEnv('APPLE_CLIENT_ID', 'com.example.apple');
    expect(getAllowedAppleClientIds()).toEqual(['com.example.apple']);
  });

  it('auth.google omits non-https or missing picture claims', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'g-kid-1' };
    const nonce = 'n'.repeat(32);
    const nonceHash = crypto.createHash('sha256').update(nonce).digest('hex');
    const token = jwt.sign(
      {
        sub: 'g-sub-1',
        email: 'user@gmail.com',
        email_verified: true,
        name: 'A',
        picture: 'http://insecure.example/pic.png',
        nonce: nonceHash,
      },
      privateKey,
      {
        algorithm: 'RS256',
        keyid: 'g-kid-1',
        issuer: 'https://accounts.google.com',
        audience: 'google-client-1',
        expiresIn: '5m',
      }
    );
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ keys: [jwk] }),
    }) as unknown as typeof fetch;

    const identity = await verifyGoogleIdToken(token, ['google-client-1'], { nonce, fetchImpl });
    expect(identity).toEqual({
      sub: 'g-sub-1',
      email: 'user@gmail.com',
      emailVerified: true,
      canLinkByEmail: true,
      name: '',
      picture: undefined,
    });
  });

  it('auth.oauth covers unverified email link, null account name, and cookie mode response', async () => {
    config.authRefreshCookie = true;
    const existingUser = {
      id: 'u-oauth-1',
      email: 'other@example.com',
      name: null,
      age: 30,
      city: 'Stockholm',
      bio: '',
      interests: 'music',
      languages: 'en',
      avatarUrl: '/a.png',
      photos: '[]',
      isVerified: true,
      googleId: 'g-sub-existing',
      appleId: null,
      password: null,
      locale: 'en',
      deletedAt: null,
      suspendedAt: null,
      suspendedUntil: null,
      onboardingCompletedAt: new Date(),
      guidelinesVersion: '1',
      guidelinesAcceptedAt: new Date(),
      emailNotifications: true,
      eventReminders: true,
      weeklyDigest: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    prismaMock.user.findUnique.mockResolvedValue(existingUser);
    prismaMock.user.update.mockResolvedValueOnce({ ...existingUser, name: 'Sara' });

    const handler = oauthHandler({
      idField: 'googleId',
      code: 'GOOGLE',
      label: 'Google',
      clientIds: () => ['cid-1'],
      identify: async () => ({
        sub: 'g-sub-existing',
        email: 'different@example.com',
        emailVerified: false,
        canLinkByEmail: false,
        name: 'Sara',
      }),
    });

    const res = makeRes();
    const next = vi.fn();
    await handler(
      {
        body: { idToken: 'x'.repeat(25), nonce: 'n'.repeat(32) },
        headers: {},
        get: () => undefined,
        ip: '127.0.0.1',
      } as any,
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body.data.refreshToken).toBeUndefined();
    expect(prismaMock.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ googleId: 'g-sub-existing', name: 'Sara' }),
      })
    );
  });

  it('auth.shared validates avatarUrl refine branches', () => {
    const base = {
      email: 'test@example.com',
      password: 'password123',
      acceptGuidelines: true as const,
    };
    expect(registerSchema.safeParse({ ...base, avatarUrl: '/uploads/avatar/a.webp' }).success).toBe(true);
    expect(registerSchema.safeParse({ ...base, avatarUrl: 'https://cdn.example.com/a.webp' }).success).toBe(true);
    expect(registerSchema.safeParse({ ...base, avatarUrl: '//evil.example.com/a.webp' }).success).toBe(false);
    expect(registerSchema.safeParse({ ...base, avatarUrl: 'javascript:alert(1)' }).success).toBe(false);
  });

  it('emailOutbox.createDueEventReminders handles createMany returning count 0', async () => {
    prismaMock.event.findMany.mockResolvedValue([
      {
        id: 'ev-1',
        title: 'Fika',
        startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        hostId: 'host-1',
        venue: 'Cafe',
        privateVenue: null,
        privateVenueHistory: null,
        city: 'Stockholm',
        attendees: [
          {
            user: {
              id: 'u-1',
              email: 'u1@example.com',
              locale: 'en',
              emailNotifications: true,
              eventReminders: true,
              deletedAt: null,
            },
          },
        ],
      },
    ]);
    prismaMock.block.findMany.mockResolvedValue([]);
    prismaMock.emailOutbox.createMany.mockResolvedValue({ count: 0 });

    const count = await createDueEventReminders(new Date());
    expect(count).toBe(1);
  });

  it('ics.eventFeedIcs covers null endsAt, publicPage false, and cancelledAt', () => {
    const ics = eventFeedIcs(
      [
        {
          id: 'ev-ics-1',
          title: 'Cancelled Meet',
          description: 'Desc',
          startsAt: new Date('2026-07-01T10:00:00.000Z'),
          endsAt: null,
          venue: 'Venue',
          city: 'Stockholm',
          publicPage: false,
          cancelledAt: new Date('2026-06-30T10:00:00.000Z'),
        },
      ],
      'My Feed',
      'en'
    );
    expect(ics).toContain('STATUS:CANCELLED');
    expect(ics).toContain('URL:https://web.example.test/en/events');
    expect(ics).toContain('DTEND:20260701T110000Z');
  });

  it('imageUpload covers short buffer, default upload dir, validation errors, and invalid publicApiUrl fallback', async () => {
    expect(detectImageMime(Buffer.alloc(4))).toBeNull();

    vi.stubEnv('UPLOAD_DIR', '');
    expect(getUploadRootDir()).toBe(path.resolve(path.join(process.cwd(), 'uploads')));

    await expect(processImageToWebp(Buffer.alloc(0), 'avatar')).rejects.toThrow('Empty image payload.');
    await expect(processImageToWebp(Buffer.alloc(MAX_UPLOAD_BYTES + 1), 'avatar')).rejects.toThrow(
      'Image exceeds the 5 MB limit.'
    );
    await expect(processImageToWebp(Buffer.alloc(16, 0x00), 'avatar')).rejects.toThrow(
      'Unsupported image format'
    );

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kibaki-img-'));
    vi.stubEnv('UPLOAD_DIR', tmpDir);
    config.publicApiUrl = 'not-a-valid-url/api/v1/';
    try {
      const png = await sharp({
        create: { width: 8, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
      })
        .png()
        .toBuffer();
      const saved = await saveUploadedImage(png, 'avatar');
      expect(saved.url).toMatch(/^not-a-valid-url\/uploads\/avatar\/.+\.webp$/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('notifications.notifyEventAttendees logs error when post-queue hidden check fails', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    prismaMock.event.findUnique.mockResolvedValue({ hiddenAt: null });
    prismaMock.eventAttendee.findMany.mockResolvedValue([
      {
        user: {
          id: 'u-2',
          email: 'u2@example.com',
          locale: 'en',
          emailNotifications: true,
          deletedAt: null,
        },
      },
    ]);
    prismaMock.notification.create.mockResolvedValue({
      id: 'n-1',
      type: 'EVENT_CANCELLED',
      data: '{}',
      createdAt: new Date(),
    });
    prismaMock.emailOutbox.createMany.mockResolvedValue({ count: 1 });
    prismaMock.event.count.mockRejectedValue(new Error('count failed'));

    await notifyEventAttendees(
      {
        id: 'ev-n1',
        title: 'Dinner',
        startsAt: new Date('2026-08-01T18:00:00.000Z'),
        venue: 'Place',
        city: 'Stockholm',
        hostId: 'host-1',
        updatedAt: new Date('2026-07-01T12:00:00.000Z'),
      },
      'EVENT_CANCELLED',
      [],
      'Rain'
    );

    expect(errSpy).toHaveBeenCalledWith(
      '[notifications] could not verify hidden event state:',
      'count failed'
    );
  });

  it('profileCompleteness handles null/undefined interests', () => {
    expect(
      getMissingProfileFields({ name: 'Sara', age: 25, city: 'Stockholm', interests: null })
    ).toEqual(['interests']);
  });

  it('pushNotifications covers non-https subject fallback and non-404/410 failure logging (with and without statusCode)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('VAPID_PUBLIC_KEY', 'pub-key');
    vi.stubEnv('VAPID_PRIVATE_KEY', 'priv-key');
    config.publicWebUrl = 'http://localhost:3000';

    prismaMock.pushSubscription.findMany.mockResolvedValue([
      { id: 's1', endpoint: 'https://fcm.googleapis.com/fcm/send/1', p256dh: 'k1', auth: 'a1' },
      { id: 's2', endpoint: 'https://fcm.googleapis.com/fcm/send/2', p256dh: 'k2', auth: 'a2' },
    ]);
    sendNotificationMock
      .mockRejectedValueOnce(Object.assign(new Error('server error'), { statusCode: 500 }))
      .mockRejectedValueOnce(new Error('network timeout'));

    const result = await sendPushToUser('u-push', { title: 'Hi', body: 'Body' });
    expect(result).toEqual({ attempted: 2, delivered: 0 });
    expect(sendNotificationMock.mock.calls[0][2].vapidDetails.subject).toBe(
      'mailto:safety@tillsamanas.se'
    );
    expect(errSpy).toHaveBeenCalledWith('[push] delivery failed (500)');
    expect(errSpy).toHaveBeenCalledWith('[push] delivery failed (network timeout)');
  });

  it('weeklyDigest covers pagination (afterId + empty second batch), fallback locale, missing persianTitle, and 0 queued', async () => {
    // Thursday 12:00 Stockholm time (2026-07-02 is Thursday)
    const thursday = new Date('2026-07-02T10:00:00.000Z');
    prismaMock.event.findMany.mockResolvedValue([
      {
        id: 'ev-d1',
        title: 'Coffee Meetup',
        persianTitle: null,
        category: 'FIKA',
        startsAt: new Date('2026-07-05T14:00:00.000Z'),
        city: 'Stockholm',
        venue: 'Cafe',
        publicArea: 'Södermalm',
        privateVenue: null,
        privateVenueHistory: null,
        hostId: 'host-99',
        spotsLeft: null,
        _count: { attendees: 0 },
      },
    ]);

    const batch500 = Array.from({ length: 500 }, (_, i) => ({
      id: `m-${String(i).padStart(4, '0')}`,
      email: `m${i}@example.com`,
      locale: i === 0 ? 'invalid-locale' : 'en',
      city: 'Stockholm',
      interests: 'coffee',
    }));
    prismaMock.user.findMany.mockResolvedValueOnce(batch500).mockResolvedValueOnce([]);
    prismaMock.block.findMany.mockResolvedValue([]);
    prismaMock.eventAttendee.findMany.mockResolvedValue([]);
    prismaMock.emailOutbox.createMany.mockResolvedValue({ count: 0 });

    const queued = await createWeeklyDigests(thursday);
    expect(queued).toBe(0);
    expect(prismaMock.user.findMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.user.findMany.mock.calls[1][0].where).toMatchObject({
      id: { gt: 'm-0499' },
    });
  });

  it('emailTemplates/events covers all rsvpEmail and weeklyDigestEmail language variants', () => {
    for (const lang of ['fa', 'sv', 'en'] as const) {
      for (const kind of ['requested', 'approved', 'rejected', 'promoted'] as const) {
        const res = rsvpEmail(lang, kind, {
          title: 'Fika',
          name: 'Sara',
          when: 'Tomorrow 18:00',
          reason: 'Sorry full',
          url: 'https://web.example.test/events/1',
        });
        expect(res.subject.length).toBeGreaterThan(0);
        expect(res.text).toContain('Sorry full');
      }
      const digest = weeklyDigestEmail(lang, {
        city: 'Stockholm',
        events: [{ title: 'Fika', when: 'Fri 18:00', url: 'https://web.example.test/e/1' }],
        allUrl: 'https://web.example.test/events',
      });
      expect(digest.subject).toContain('Stockholm');
    }
  });
});
