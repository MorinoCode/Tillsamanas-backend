import { config } from '../config';
import { formatLocation } from '../utils/location';

/** RFC 5545 text escaping. */
function escapeIcs(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .slice(0, 3000);
}

function utcStamp(instant: Date): string {
  return instant.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * A calendar file every attendee can add to Apple/Google/Outlook without an
 * account on another service. Times are UTC instants; the client renders them
 * in the viewer's own calendar timezone.
 */
export function eventCalendarIcs(event: {
  id: string;
  title: string;
  description: string;
  venue: string;
  city: string;
  startsAt: Date;
  endsAt: Date | null;
  cancelledAt: Date | null;
}): string {
  const start = event.startsAt;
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
    `URL:${config.publicWebUrl}/events`,
    `STATUS:${event.cancelledAt ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.join('\r\n')}\r\n`;
}
