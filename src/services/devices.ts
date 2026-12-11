import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { prisma } from '../db/prisma';
import { enqueueEmail } from './emailOutbox';
import { newDeviceEmail } from './emailTemplates';
import { isLanguage, type Language } from './lang';
import { recordSecurityEvent } from './securityAudit';

/**
 * A device is a stable client-supplied id when the app has one, otherwise the
 * user-agent. The raw value is never stored: only a per-user SHA-256 digest, so
 * a database leak cannot be replayed as a device identity or used to correlate
 * accounts that share a browser.
 */
export const KNOWN_DEVICE_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

export function deviceHashFor(
  userId: string,
  deviceId: string | undefined,
  userAgent: string | undefined
): string {
  const supplied = deviceId?.trim();
  const material =
    supplied && DEVICE_ID_PATTERN.test(supplied)
      ? `id:${supplied}`
      : `ua:${(userAgent || '').slice(0, 200)}`;
  return createHash('sha256').update(`${userId}:${material}`).digest('hex');
}

export function deviceHashFromRequest(userId: string, req: Request): string {
  return deviceHashFor(userId, req.get('x-device-id'), req.get('user-agent'));
}

function deviceLabel(req: Request): string {
  const agent = (req.get('user-agent') || '').replace(/[\r\n]+/g, ' ').trim();
  return agent ? agent.slice(0, 120) : 'Unknown browser or app';
}

/**
 * Records a successful sign-in against a device. The first time a device is
 * seen (or the first time after the 365-day window) the member gets one
 * security email. Registration seeds its device without an alert: the person
 * who just created the account is already at the keyboard.
 */
export async function touchKnownDevice(
  user: { id: string; email: string | null; locale?: string | null },
  req: Request,
  options: { alertOnNew: boolean }
): Promise<{ isNew: boolean; deviceId: string | null }> {
  const deviceHash = deviceHashFromRequest(user.id, req);
  const now = new Date();
  const cutoff = now.getTime() - KNOWN_DEVICE_TTL_MS;
  const existing = await prisma.knownDevice.findUnique({
    where: { userId_deviceHash: { userId: user.id, deviceHash } },
  });

  if (existing) {
    const stale = existing.lastSeenAt.getTime() < cutoff;
    await prisma.knownDevice.update({
      where: { id: existing.id },
      data: { lastSeenAt: now },
    });
    if (stale && options.alertOnNew) {
      await queueNewDeviceEmail(user, req, existing.id, existing.lastSeenAt.getTime());
    }
    return { isNew: stale, deviceId: existing.id };
  }

  let device;
  try {
    device = await prisma.knownDevice.create({
      data: { userId: user.id, deviceHash, lastSeenAt: now },
    });
  } catch (err: any) {
    // A concurrent login from the same device won the unique insert. It is
    // known now, not a second new device.
    if (err?.code === 'P2002') {
      const raced = await prisma.knownDevice.findUnique({
        where: { userId_deviceHash: { userId: user.id, deviceHash } },
      });
      if (raced) {
        await prisma.knownDevice.update({
          where: { id: raced.id },
          data: { lastSeenAt: now },
        });
      }
      return { isNew: false, deviceId: raced?.id ?? null };
    }
    throw err;
  }

  if (options.alertOnNew) {
    await queueNewDeviceEmail(user, req, device.id, device.createdAt.getTime());
  }
  return { isNew: true, deviceId: device.id };
}

async function queueNewDeviceEmail(
  user: { id: string; email: string | null; locale?: string | null },
  req: Request,
  deviceId: string,
  seenAt: number
): Promise<void> {
  if (!user.email) return;
  const lang: Language = isLanguage(user.locale) ? user.locale : 'en';
  const template = newDeviceEmail(lang, deviceLabel(req), new Date().toISOString());
  try {
    await enqueueEmail({
      to: user.email,
      subject: template.subject,
      text: template.text,
      kind: 'security_new_device',
      userId: user.id,
      locale: lang,
      dedupeKey: `security-new-device:${deviceId}:${seenAt}`,
    });
  } catch (err) {
    console.error('[security] new-device email could not be queued:', (err as Error).message);
  }
  await recordSecurityEvent({
    userId: user.id,
    event: 'NEW_DEVICE',
    ip: req.ip,
    userAgent: req.get('user-agent'),
    metadata: { deviceId },
  });
}

/** The 365-day window is enforced on read and again by the scheduled sweep. */
export async function pruneKnownDevices(now = Date.now()): Promise<number> {
  const result = await prisma.knownDevice.deleteMany({
    where: { lastSeenAt: { lt: new Date(now - KNOWN_DEVICE_TTL_MS) } },
  });
  return result.count;
}
