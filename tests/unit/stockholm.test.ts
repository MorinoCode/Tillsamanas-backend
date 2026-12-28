import { describe, expect, it } from 'vitest';
import { eventWindow, stockholmClock, stockholmInstant } from '../../src/utils/stockholm';

const iso = (range: { from: Date; to: Date }) => [range.from.toISOString(), range.to.toISOString()];

describe('Stockholm event windows', () => {
  it('uses the Swedish calendar day, not the UTC one', () => {
    // 00:30 in Stockholm is still the previous day in UTC.
    expect(iso(eventWindow('today', new Date('2027-01-10T23:30:00Z')))).toEqual([
      '2027-01-10T23:00:00.000Z',
      '2027-01-11T23:00:00.000Z',
    ]);
  });

  it.each([
    ['Monday', '2027-01-11T10:00:00Z'],
    ['Friday', '2027-01-15T20:00:00Z'],
    ['Sunday', '2027-01-17T22:00:00Z'],
  ])('starts the weekend on Friday at 17:00, seen from %s', (_day, now) => {
    expect(iso(eventWindow('weekend', new Date(now)))).toEqual([
      '2027-01-15T16:00:00.000Z',
      '2027-01-17T23:00:00.000Z',
    ]);
  });

  it('keeps the wall clock across both daylight-saving switches', () => {
    // Clocks move on Sunday 28 March and Sunday 31 October 2027.
    expect(iso(eventWindow('weekend', new Date('2027-03-24T10:00:00Z')))).toEqual([
      '2027-03-26T16:00:00.000Z',
      '2027-03-28T22:00:00.000Z',
    ]);
    expect(iso(eventWindow('weekend', new Date('2027-10-27T10:00:00Z')))).toEqual([
      '2027-10-29T15:00:00.000Z',
      '2027-10-31T23:00:00.000Z',
    ]);
    const clock = stockholmClock(new Date('2027-03-28T10:00:00Z'));
    expect(clock).toEqual({ year: 2027, month: 3, day: 28, hour: 12, weekday: 7 });
    expect(stockholmInstant(clock, 0).toISOString()).toBe('2027-03-27T23:00:00.000Z');
  });
});
