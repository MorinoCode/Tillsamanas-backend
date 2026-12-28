import webpush from 'web-push';
import { config } from '../config';
import { prisma } from '../db/prisma';

export interface PushPayload {
  title: string;
  body: string;
  /** Path on the web app; the service worker refuses other origins. */
  url?: string;
}

const SEND_TIMEOUT_MS = 5_000;
const TTL_SECONDS = 24 * 60 * 60;

/**
 * The browser push services. The endpoint comes from the member's browser and
 * the server posts to it, so anything else is refused: a free choice of host
 * would let a member point the API at an internal address.
 */
const PUSH_SERVICE_HOSTS = [
  'fcm.googleapis.com',
  'push.services.mozilla.com',
  'notify.windows.com',
  'push.apple.com',
];

export function isPushServiceEndpoint(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      // web-push parses the raw string again with the legacy parser, which reads
      // `127.0.0.1;.push.apple.com` as 127.0.0.1. Only a host spelled exactly as
      // parsed, made of plain characters, means the same to both.
      /^[a-z0-9.-]+$/.test(url.hostname) &&
      raw.startsWith(`https://${url.hostname}/`) &&
      PUSH_SERVICE_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
    );
  } catch {
    return false;
  }
}

export function getVapidPublicKey(): string | null {
  return process.env.VAPID_PUBLIC_KEY?.trim() || null;
}

export function isPushConfigured(): boolean {
  return Boolean(getVapidPublicKey() && process.env.VAPID_PRIVATE_KEY?.trim());
}

/**
 * Best-effort Web Push to every browser the member enabled. Never throws into
 * request handlers and does nothing while the VAPID keys are unset. A
 * subscription the browser has dropped (404/410) is deleted.
 *
 * shortcut: browsers only, add Firebase/APNs when the native apps ship.
 */
export async function sendPushToUser(
  userId: string,
  payload: PushPayload
): Promise<{ attempted: number; delivered: number }> {
  if (!isPushConfigured()) return { attempted: 0, delivered: 0 };

  try {
    const subscriptions = (
      await prisma.pushSubscription.findMany({
        where: { userId, platform: 'web' },
        select: { id: true, endpoint: true, p256dh: true, auth: true },
      })
    ).filter((sub) => sub.p256dh && sub.auth && isPushServiceEndpoint(sub.endpoint));

    const results = await Promise.all(
      subscriptions.map(async (sub) => {
        try {
          await webpush.sendNotification(
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh!, auth: sub.auth! } },
            JSON.stringify(payload),
            {
              vapidDetails: {
                subject: config.publicWebUrl.startsWith('https://')
                  ? config.publicWebUrl
                  : 'mailto:safety@tillsamanas.se',
                publicKey: getVapidPublicKey()!,
                privateKey: process.env.VAPID_PRIVATE_KEY!.trim(),
              },
              timeout: SEND_TIMEOUT_MS,
              TTL: TTL_SECONDS,
            }
          );
          return true;
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) {
            await prisma.pushSubscription.deleteMany({ where: { id: sub.id } });
          } else {
            // The endpoint is a capability URL, so it stays out of the log.
            console.error(`[push] delivery failed (${status ?? (err as Error).message})`);
          }
          return false;
        }
      })
    );
    return { attempted: results.length, delivered: results.filter(Boolean).length };
  } catch (err) {
    console.error('[push] could not send:', (err as Error).message);
    return { attempted: 0, delivered: 0 };
  }
}
