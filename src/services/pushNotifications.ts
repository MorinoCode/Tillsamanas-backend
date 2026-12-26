import { prisma } from '../db/prisma';

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
}

export function getVapidPublicKey(): string | null {
  const key = process.env.VAPID_PUBLIC_KEY?.trim();
  return key || null;
}

export function isPushConfigured(): boolean {
  return Boolean(
    (process.env.VAPID_PUBLIC_KEY?.trim() && process.env.VAPID_PRIVATE_KEY?.trim()) ||
      process.env.FCM_SERVER_KEY?.trim()
  );
}

/**
 * Best-effort push notification dispatch for Web Push & Capacitor FCM devices.
 * Never throws into request handlers and cleanly no-ops when provider keys are unset.
 */
export async function sendPushToUser(
  userId: string,
  payload: PushPayload,
  fetchImpl: typeof fetch = fetch
): Promise<{ attempted: number; delivered: number }> {
  if (!isPushConfigured() || typeof prisma.pushSubscription?.findMany !== 'function') {
    return { attempted: 0, delivered: 0 };
  }

  let subscriptions: Array<{
    id: string;
    platform: string;
    endpoint: string;
    fcmToken: string | null;
  }> = [];
  try {
    subscriptions = await prisma.pushSubscription.findMany({
      where: { userId },
      select: { id: true, platform: true, endpoint: true, fcmToken: true },
    });
  } catch {
    return { attempted: 0, delivered: 0 };
  }

  if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
    return { attempted: 0, delivered: 0 };
  }

  let delivered = 0;
  const fcmKey = process.env.FCM_SERVER_KEY?.trim();

  for (const sub of subscriptions) {
    try {
      if (sub.fcmToken && fcmKey) {
        const res = await fetchImpl('https://fcm.googleapis.com/fcm/send', {
          method: 'POST',
          headers: {
            Authorization: `key=${fcmKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            to: sub.fcmToken,
            notification: { title: payload.title, body: payload.body },
            data: { url: payload.url || '/events' },
          }),
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) delivered += 1;
      }
    } catch {
      // Individual device failures never break the loop or request.
    }
  }

  return { attempted: subscriptions.length, delivered };
}
