import { Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from '../../config';
import { prisma } from '../../db/prisma';
import { alertOps } from '../../services/emailOutbox';

const bounceSchema = z.object({
  type: z.enum(['bounce', 'complaint', 'delivered']),
  email: z.string().trim().email().transform((value) => value.toLowerCase()),
  reason: z.string().trim().max(200).optional(),
  // Provider event id, where the payload has one. It makes a webhook retry
  // idempotent instead of a second complaint in the rate.
  eventId: z.string().trim().max(200).optional(),
});

/**
 * Accepts the common provider shapes instead of forcing every provider into one
 * bespoke payload. Unknown events are ignored with a 200 so a provider does not
 * retry a delivery receipt we do not act on.
 */
function eventIdOf(body: any): string | undefined {
  const candidate =
    body?.MessageID ??
    body?.eventId ??
    body?.sg_event_id ??
    body?.data?.email_id ??
    body?.data?.sg_event_id ??
    body?.id;
  return typeof candidate === 'string' && candidate ? candidate.slice(0, 200) : undefined;
}

function normalizeEvent(
  body: any
): { type: 'bounce' | 'complaint' | 'delivered'; email: string; reason?: string; eventId?: string } | null {
  const generic = bounceSchema.safeParse(body);
  if (generic.success) return generic.data;

  // Postmark
  if (body?.RecordType === 'Bounce' || body?.RecordType === 'SpamComplaint') {
    return {
      type: body.RecordType === 'SpamComplaint' ? 'complaint' : 'bounce',
      email: String(body.Email || '').toLowerCase(),
      reason: String(body.Description || body.Type || '').slice(0, 200),
      eventId: eventIdOf(body),
    };
  }

  // Resend / SendGrid. Resend spells the event `email.complained`, so matching
  // the noun `complaint` silently dropped every real Resend complaint.
  const type = String(body?.type || body?.event || '').toLowerCase();
  if (type.includes('bounce') || type.includes('complain') || type.includes('spam')) {
    return {
      type: type.includes('bounce') ? 'bounce' : 'complaint',
      email: String(body?.data?.to?.[0] || body?.data?.email || body?.email || '').toLowerCase(),
      reason: String(body?.data?.bounce?.message || body?.reason || '').slice(0, 200),
      eventId: eventIdOf(body),
    };
  }

  return null;
}

function sameSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Provider-agnostic bounce/complaint intake.
 *
 * The mail provider posts here; a hard bounce or a spam complaint suppresses
 * the address permanently. The endpoint is disabled unless a webhook secret is
 * configured, and the secret is compared in constant time.
 */
export const WebhooksController = {
  async email(req: Request, res: Response) {
    if (!config.mail.webhookSecret) {
      return res.status(503).json({ success: false, message: 'Email webhooks are not configured' });
    }
    const provided = req.get('x-webhook-secret') ?? '';
    if (!sameSecret(provided, config.mail.webhookSecret)) {
      return res.status(401).json({ success: false, message: 'Invalid webhook secret' });
    }

    const event = normalizeEvent(req.body);
    if (!event || !event.email) {
      // A delivery receipt we do not act on is not an error.
      if (req.body?.type || req.body?.event || req.body?.RecordType) {
        return res.status(200).json({ success: true });
      }
      return res.status(400).json({ success: false, message: 'Invalid webhook payload' });
    }

    if (event.type === 'delivered') {
      return res.status(200).json({ success: true });
    }

    await prisma.emailSuppression.upsert({
      where: { email: event.email },
      create: {
        email: event.email,
        type: event.type,
        reason: event.reason || event.type,
      },
      // A bounce that later becomes a complaint must count as a complaint, so
      // the type is always overwritten rather than only on insert.
      update: { type: event.type, reason: event.reason || event.type },
    });

    // The suppression row is state; the rate needs an event. A second event
    // from the same address counts, a provider retry with the same event id
    // does not. Bounce and complaint have separate append-only logs so one
    // signal can never hide the other.
    try {
      if (event.type === 'bounce') {
        await prisma.emailBounce.create({
          data: {
            email: event.email,
            reason: event.reason || event.type,
            providerEventId: event.eventId ?? null,
          },
        });
      } else {
        await prisma.emailComplaint.create({
          data: {
            email: event.email,
            reason: event.reason || event.type,
            providerEventId: event.eventId ?? null,
          },
        });
      }
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err;
    }

    // Suppression is a safety signal, not only a database row: a new bounce or
    // complaint may mean the provider/domain configuration is broken.
    await alertOps(
      `Email ${event.type} suppressed an address`,
      `${event.email} was suppressed after a ${event.type}: ${event.reason || event.type}`
    );

    return res.status(200).json({ success: true });
  },
};
