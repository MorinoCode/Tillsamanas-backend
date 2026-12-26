import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockPushUpsert = vi.fn();
const mockPushDeleteMany = vi.fn();
const mockPushFindMany = vi.fn();
const mockUserFindFirst = vi.fn();
const mockUserCreate = vi.fn();

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    pushSubscription: {
      upsert: (...args: unknown[]) => mockPushUpsert(...args),
      deleteMany: (...args: unknown[]) => mockPushDeleteMany(...args),
      findMany: (...args: unknown[]) => mockPushFindMany(...args),
    },
    user: {
      findFirst: (...args: unknown[]) => mockUserFindFirst(...args),
      create: (...args: unknown[]) => mockUserCreate(...args),
      update: vi.fn(),
    },
  },
}));

import { verifyGoogleIdToken } from '../../src/modules/auth/auth.google';
import { pushNotificationHandlers } from '../../src/modules/notifications/notifications.push';
import { sendPushToUser } from '../../src/services/pushNotifications';

function makeRes() {
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  return res;
}

describe('Phase 5 push notifications & Google OAuth helpers', () => {
  const originalFcm = process.env.FCM_SERVER_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env.FCM_SERVER_KEY = originalFcm;
  });

  it('registers and removes a push subscription', async () => {
    mockPushUpsert.mockResolvedValue({});
    const res = makeRes();
    await pushNotificationHandlers.subscribe(
      {
        user: { id: 'u-1' },
        headers: { 'user-agent': 'Chrome' },
        body: {
          platform: 'web',
          endpoint: 'https://fcm.googleapis.com/fcm/send/abc1234567890',
          p256dh: 'key',
          auth: 'secret',
        },
      } as any,
      res,
      vi.fn()
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.data.subscribed).toBe(true);

    const unsubRes = makeRes();
    await pushNotificationHandlers.unsubscribe(
      {
        user: { id: 'u-1' },
        body: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc1234567890' },
      } as any,
      unsubRes,
      vi.fn()
    );
    expect(unsubRes.statusCode).toBe(200);
    expect(unsubRes.body.data.subscribed).toBe(false);
  });

  it('dispatches FCM push messages when FCM_SERVER_KEY is configured', async () => {
    process.env.FCM_SERVER_KEY = 'fcm-test-key';
    mockPushFindMany.mockResolvedValue([
      { id: 's1', platform: 'android', endpoint: 'fcm://dev1', fcmToken: 'tok-123' },
    ]);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    const result = await sendPushToUser(
      'u-1',
      { title: 'New invite', body: 'Sara invited you' },
      fetchMock as any
    );
    expect(result).toEqual({ attempted: 1, delivered: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('verifies Google ID tokens against expected client ID, issuer, and verified email', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        iss: 'https://accounts.google.com',
        aud: 'client-123.apps.googleusercontent.com',
        email_verified: 'true',
        sub: 'google-sub-1',
        email: 'Sara@Example.com',
        name: 'Sara',
        picture: 'https://lh3.googleusercontent.com/a/avatar',
      }),
    });
    const verified = await verifyGoogleIdToken(
      'a'.repeat(40),
      'client-123.apps.googleusercontent.com',
      fetchMock as any
    );
    expect(verified).toEqual({
      sub: 'google-sub-1',
      email: 'sara@example.com',
      name: 'Sara',
      picture: 'https://lh3.googleusercontent.com/a/avatar',
    });

    const wrongAud = await verifyGoogleIdToken('a'.repeat(40), 'other-client', fetchMock as any);
    expect(wrongAud).toBeNull();

    const wrongIssFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        iss: 'https://evil.example',
        aud: 'client-123.apps.googleusercontent.com',
        email_verified: 'true',
        sub: 'google-sub-1',
        email: 'sara@example.com',
      }),
    });
    expect(
      await verifyGoogleIdToken('a'.repeat(40), 'client-123.apps.googleusercontent.com', wrongIssFetch as any)
    ).toBeNull();
  });

  it('rejects private or non-https push endpoints', async () => {
    const res = makeRes();
    await pushNotificationHandlers.subscribe(
      {
        user: { id: 'u-1' },
        headers: {},
        body: {
          platform: 'web',
          endpoint: 'http://127.0.0.1:8080/push',
          p256dh: 'key',
          auth: 'secret',
        },
      } as any,
      res,
      vi.fn()
    );
    expect(res.statusCode).toBe(400);
  });
});
