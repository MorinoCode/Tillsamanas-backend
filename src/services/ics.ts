import { config } from '../config';
import { formatLocation } from '../utils/location';

/** Page languages an event calendar file can link back to. */
export type CalendarLanguage = 'fa' | 'sv' | 'en';

const LANGUAGE_PREFIX: Record<CalendarLanguage, string> = {
  fa: '',
  sv: '/sv',
  en: '/en',
};

/** RFC 5545 text escaping. */
function escapeIcs(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    // Bare CR is a line break in several calendar clients, so normalize CRLF
    // and lone CR/CRLF to one escaped newline, then drop other control chars.
    .replace(/\r\n?|\n/g, '\\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .slice(0, 3000);
}

function utcStamp(instant: Date): string {
  return instant.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** Localized events list URL used when an event has no public page. */
export function eventCalendarListUrl(lang: CalendarLanguage): string {
  return `${config.publicWebUrl}${LANGUAGE_PREFIX[lang]}/events`;
}

/** Public localized event page URL stored in the calendar entry. */
export function eventCalendarPageUrl(id: string, lang: CalendarLanguage): string {
  return `${eventCalendarListUrl(lang)}/${encodeURIComponent(id)}`;
}

/**
 * A calendar file every attendee can add to Apple/Google/Outlook without an
 * account on another service. Times are UTC instants; the client renders them
 * in the viewer's own calendar timezone. The URL points at the localized event
 * page when the event has a public page, and otherwise falls back to the
 * localized events list, in the language of the page that started the download.
 */
export function eventCalendarIcs(
  event: {
    id: string;
    title: string;
    description: string;
    venue: string;
    city: string;
    startsAt: Date;
    endsAt: Date | null;
    cancelledAt: Date | null;
  },
  lang: CalendarLanguage = 'fa',
  options: { publicPage?: boolean } = {}
): string {
  const start = event.startsAt;
  const pageUrl =
    options.publicPage === false
      ? eventCalendarListUrl(lang)
      : eventCalendarPageUrl(event.id, lang);
  // A null endsAt means "ends when it starts"; calendars still need a finish.
  const end = event.endsAt ?? new Date(start.getTime() + 60 * 60 * 1000);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Tillsamanas//Events//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${escapeIcs(event.id)}@tillsamanas.se`,
    `DTSTAMP:${utcStamp(new Date())}`,
    `DTSTART:${utcStamp(start)}`,
    `DTEND:${utcStamp(end)}`,
    `SUMMARY:${escapeIcs(event.title)}`,
    `DESCRIPTION:${escapeIcs(event.description)}`,
    `LOCATION:${escapeIcs(formatLocation(event.venue, event.city, 'en'))}`,
    `URL:${pageUrl}`,
    `STATUS:${event.cancelledAt ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Multi-event RFC 5545 calendar feed for WebCal subscriptions (city feeds and
 * signed personal "My Events" feeds).
 */
export function eventFeedIcs(
  events: Array<{
    id: string;
    title: string;
    description: string;
    venue: string;
    city: string;
    startsAt: Date;
    endsAt: Date | null;
    cancelledAt: Date | null;
    publicPage?: boolean;
  }>,
  calName: string,
  lang: CalendarLanguage = 'fa'
): string {
  const stamp = utcStamp(new Date());
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Tillsamanas//Events Feed//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcs(calName)}`,
    'X-PUBLISHED-TTL:PT1H',
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
  ];

  for (const event of events) {
    const start = event.startsAt;
    const end = event.endsAt ?? new Date(start.getTime() + 60 * 60 * 1000);
    const pageUrl =
      event.publicPage === false
        ? eventCalendarListUrl(lang)
        : eventCalendarPageUrl(event.id, lang);
    lines.push(
      'BEGIN:VEVENT',
      `UID:${escapeIcs(event.id)}@tillsamanas.se`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${utcStamp(start)}`,
      `DTEND:${utcStamp(end)}`,
      `SUMMARY:${escapeIcs(event.title)}`,
      `DESCRIPTION:${escapeIcs(event.description)}`,
      `LOCATION:${escapeIcs(formatLocation(event.venue, event.city, 'en'))}`,
      `URL:${pageUrl}`,
      `STATUS:${event.cancelledAt ? 'CANCELLED' : 'CONFIRMED'}`,
      'END:VEVENT'
    );
  }

  lines.push('END:VCALENDAR');
  return `${lines.join('\r\n')}\r\n`;
}
