const TIME_ZONE = 'Europe/Stockholm';
const HOUR_MS = 60 * 60 * 1000;
const FRIDAY = 5;
const WEEKEND_START_HOUR = 17;

const WALL_CLOCK = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

export interface StockholmClock {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  hour: number;
  /** ISO weekday: Monday is 1, Sunday is 7. */
  weekday: number;
}

export function stockholmClock(instant: Date): StockholmClock {
  const parts = Object.fromEntries(
    WALL_CLOCK.formatToParts(instant).map((part) => [part.type, Number(part.value)])
  );
  const { year, month, day, hour } = parts;
  return {
    year,
    month,
    day,
    hour,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() || 7,
  };
}

/**
 * The instant of a full hour on the Stockholm wall clock. `dayOffset` moves
 * whole calendar days, so a daylight-saving switch in between is respected.
 */
export function stockholmInstant(clock: StockholmClock, dayOffset: number, hour = 0): Date {
  const wallClock = Date.UTC(clock.year, clock.month - 1, clock.day + dayOffset, hour);
  // Stockholm is UTC+2 in summer and UTC+1 otherwise.
  const summer = new Date(wallClock - 2 * HOUR_MS);
  return stockholmClock(summer).hour === hour ? summer : new Date(wallClock - HOUR_MS);
}

export type EventWindow = 'today' | 'weekend';

/** `today` is the calendar day; `weekend` is Friday 17:00 until Monday. */
export function eventWindow(window: EventWindow, now = new Date()): { from: Date; to: Date } {
  const clock = stockholmClock(now);
  if (window === 'today') {
    return { from: stockholmInstant(clock, 0), to: stockholmInstant(clock, 1) };
  }
  const friday = FRIDAY - clock.weekday;
  return {
    from: stockholmInstant(clock, friday, WEEKEND_START_HOUR),
    to: stockholmInstant(clock, friday + 3),
  };
}

/** Long date and time for mail, in the reader's language and Swedish time. */
export function formatWhen(instant: Date, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'full',
    timeStyle: 'short',
    timeZone: TIME_ZONE,
  }).format(instant);
}
