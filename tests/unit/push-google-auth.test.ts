import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockPushUpsert = vi.fn();
const mockPushDeleteMany = vi.fn();
const mockPushFindMany = vi.fn();

const { sendNotification } = vi.hoisted(() => ({ sendNotification: vi.fn() }));
vi.mock('web-push', () => ({ default: { sendNotification } }));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    pushSubscription: {
      upsert: (...args: unknown[]) => mockPushUpsert(...args),
      deleteMany: (...args: unknown[]) => mockPushDeleteMany(...args),
      findMany: (...args: unknown[]) => mockPushFindMany(...args),
    },
  },
}));

import { pushNotificationHandlers } from '../../src/modules/notifications/notifications.push';
import { isPushServiceEndpoint, sendPushToUser } from '../../src/services/pushNotifications';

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

describe('Phase 5 push notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('VAPID_PUBLIC_KEY', '');
    vi.stubEnv('VAPID_PRIVATE_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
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

  it('sends to browsers, drops dead subscriptions and never follows a foreign endpoint', async () => {
    const sub = (id: string, endpoint: string) => ({ id, endpoint, p256dh: 'k', auth: 'a' });
    mockPushFindMany.mockResolvedValue([
      sub('ok', 'https://fcm.googleapis.com/fcm/send/1'),
      sub('gone', 'https://updates.push.services.mozilla.com/wpush/2'),
      sub('evil', 'https://fcm.googleapis.com.evil.test/3'),
    ]);
    sendNotification.mockImplementation(async (target: { endpoint: string }) => {
      if (target.endpoint.endsWith('/2')) throw Object.assign(new Error('gone'), { statusCode: 410 });
    });
    const payload = { title: 'Tillsamanas', body: 'Sara wants to join', url: '/my-events?event=e1' };

    expect(await sendPushToUser('u-1', payload)).toEqual({ attempted: 0, delivered: 0 });
    vi.stubEnv('VAPID_PUBLIC_KEY', 'public');
    vi.stubEnv('VAPID_PRIVATE_KEY', 'private');
    expect(await sendPushToUser('u-1', payload)).toEqual({ attempted: 2, delivered: 1 });

    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(JSON.parse(sendNotification.mock.calls[0][1])).toEqual(payload);
    expect(mockPushDeleteMany).toHaveBeenCalledTimes(1);
    expect(mockPushDeleteMany).toHaveBeenCalledWith({ where: { id: 'gone' } });
  });

  it.each([
    ['https://web.push.apple.com/abc', true],
    ['https://wns2-par02p.notify.windows.com/w/?token=x', true],
    ['https://169.254.169.254/latest', false],
    ['https://user@fcm.googleapis.com/x', false],
    ['https://fcm.googleapis.com:8443/x', false],
    ['https://127.0.0.1;.push.apple.com/x', false],
    ['https://evil.example%2Epush.apple.com/x', false],
    ['http://fcm.googleapis.com/x', false],
    ['not a url', false],
  ])('allows only browser push services: %s', (endpoint, allowed) => {
    expect(isPushServiceEndpoint(endpoint)).toBe(allowed);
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
