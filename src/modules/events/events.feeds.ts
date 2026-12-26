import { createHmac, timingSafeEqual } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { config } from '../../config';
import { findCity } from '../../data/cities';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { eventIcsCopy } from '../../services/eventVisibility';
import { eventFeedIcs, type CalendarLanguage } from '../../services/ics';

function parseLang(raw: unknown): CalendarLanguage {
  return raw === 'sv' || raw === 'en' ? raw : 'fa';
}

export function signCalendarFeedToken(userId: string): string {
  const sig = createHmac('sha256', config.emailPreferencesSecret)
    .update(`cal-feed:${userId}`)
    .digest('base64url');
  return `${Buffer.from(userId, 'utf8').toString('base64url')}.${sig}`;
}

export function verifyCalendarFeedToken(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  try {
    const userId = Buffer.from(parts[0], 'base64url').toString('utf8');
    if (!userId) return null;
    const expected = createHmac('sha256', config.emailPreferencesSecret)
      .update(`cal-feed:${userId}`)
      .digest('base64url');
    const a = Buffer.from(parts[1]);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    return userId;
  } catch {
    return null;
  }
}

function toAsciiFilenameSlug(value: string): string {
  return (
    value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'sweden'
  );
}

export const calendarFeedHandlers = {
  /** GET /api/v1/events/calendar.ics?city=...&lang=... */
  async publicCalendarFeed(req: Request, res: Response, next: NextFunction) {
    try {
      const lang = parseLang(req.query.lang);
      const rawCity = typeof req.query.city === 'string' ? req.query.city.trim() : '';
      const matchedCity = rawCity && rawCity.toLowerCase() !== 'all' ? findCity(rawCity) : null;
      const now = new Date();

      const events = await prisma.event.findMany({
        where: {
          hiddenAt: null,
          isDemo: false,
          joinPolicy: { not: 'INVITE_ONLY' },
          ...(matchedCity ? { city: matchedCity.name } : {}),
          OR: [{ endsAt: { gt: now } }, { endsAt: null, startsAt: { gte: now } }],
        },
        orderBy: { startsAt: 'asc' },
        take: 100,
        select: {
          id: true,
          title: true,
          description: true,
          venue: true,
          publicArea: true,
          privateVenue: true,
          privateVenueHistory: true,
          privateDetails: true,
          city: true,
          startsAt: true,
          endsAt: true,
          cancelledAt: true,
        },
      });

      const calName = matchedCity
        ? `Tillsamanas — ${matchedCity.name}`
        : 'Tillsamanas — Sweden Events';
      const body = eventFeedIcs(
        events.map((ev) => {
          const copy = eventIcsCopy(ev, false);
          return {
            id: ev.id,
            title: copy.title,
            description: copy.description,
            venue: copy.venue,
            city: ev.city,
            startsAt: ev.startsAt,
            endsAt: ev.endsAt,
            cancelledAt: ev.cancelledAt,
            publicPage: true,
          };
        }),
        calName,
        lang
      );

      const filenameSlug = matchedCity ? toAsciiFilenameSlug(matchedCity.name) : 'sweden';
      res.set({
        'Content-Type': 'text/calendar; charset=utf-8',
        'Cache-Control': 'public, max-age=900',
        'Content-Disposition': `inline; filename="tillsamanas-${filenameSlug}.ics"`,
      });
      return res.status(200).send(body);
    } catch (err) {
      next(err);
    }
  },

  /** GET /api/v1/events/my-calendar/link */
  async personalCalendarLink(req: AuthenticatedRequest, res: Response) {
    const userId = req.user!.id;
    const lang = parseLang(req.query.lang);
    const token = signCalendarFeedToken(userId);
    // config.publicApiUrl already includes `/api/v1` (e.g. https://api.tillsamanas.se/api/v1).
    const base = config.publicApiUrl.replace(/\/$/, '');
    const httpsUrl = `${base}/events/my-calendar.ics?token=${encodeURIComponent(token)}&lang=${lang}`;
    const webcalUrl = httpsUrl.replace(/^https?:/, 'webcal:');
    return res.status(200).json({
      success: true,
      data: { httpsUrl, webcalUrl },
    });
  },

  /** GET /api/v1/events/my-calendar.ics?token=...&lang=... */
  async personalCalendarFeed(req: Request, res: Response, next: NextFunction) {
    try {
      const token = typeof req.query.token === 'string' ? req.query.token : '';
      const userId = verifyCalendarFeedToken(token);
      if (!userId) {
        return res.status(401).json({ success: false, message: 'Invalid calendar token' });
      }
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { deletedAt: true, suspendedAt: true, suspendedUntil: true },
      });
      const now = new Date();
      if (
        !user ||
        user.deletedAt ||
        (user.suspendedAt && (!user.suspendedUntil || user.suspendedUntil > now))
      ) {
        return res.status(401).json({ success: false, message: 'Calendar feed unavailable' });
      }
      const lang = parseLang(req.query.lang);
      const events = await prisma.event.findMany({
        where: {
          hiddenAt: null,
          attendees: { some: { userId, status: 'APPROVED' } },
          host: {
            is: {
              blocksMade: { none: { blockedId: userId } },
              blocksReceived: { none: { blockerId: userId } },
            },
          },
          OR: [{ endsAt: { gt: now } }, { endsAt: null, startsAt: { gte: now } }],
        },
        orderBy: { startsAt: 'asc' },
        take: 100,
        select: {
          id: true,
          title: true,
          description: true,
          venue: true,
          publicArea: true,
          privateVenue: true,
          privateVenueHistory: true,
          privateDetails: true,
          city: true,
          startsAt: true,
          endsAt: true,
          cancelledAt: true,
          joinPolicy: true,
          isDemo: true,
        },
      });

      const body = eventFeedIcs(
        events.map((ev) => {
          const copy = eventIcsCopy(ev, true);
          return {
            id: ev.id,
            title: copy.title,
            description: copy.description,
            venue: copy.venue,
            city: ev.city,
            startsAt: ev.startsAt,
            endsAt: ev.endsAt,
            cancelledAt: ev.cancelledAt,
            publicPage: !ev.isDemo && ev.joinPolicy !== 'INVITE_ONLY',
          };
        }),
        'Tillsamanas — My Events',
        lang
      );

      res.set({
        'Content-Type': 'text/calendar; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': 'inline; filename="tillsamanas-my-events.ics"',
      });
      return res.status(200).send(body);
    } catch (err) {
      next(err);
    }
  },
};
