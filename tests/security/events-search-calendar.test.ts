import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { event } from '../controllers/support/fixtures';

/**
 * Regression tests for the event search oracle and the calendar cache header.
 */
describe('event search and calendar privacy', () => {
  it('restricts q matching to events without a current or historical private venue', async () => {
    prismaMock.event.findMany.mockResolvedValue([]);
    const res = await request(app).get(
      '/api/v1/events?q=Secret%20Street&limit=5'
    );
    expect(res.status).toBe(200);

    const args = prismaMock.event.findMany.mock.calls.at(-1)![0];
    const searchClause = args.where.AND.find((clause: any) =>
      clause.OR?.some((part: any) => part.title?.contains === 'Secret Street')
    );
    expect(searchClause).toBeTruthy();
    expect(searchClause.OR).toHaveLength(3);
    for (const part of searchClause.OR) {
      expect(part.privateVenue).toBeNull();
      expect(part.privateVenueHistory).toEqual({ equals: [] });
    }
    expect(searchClause.OR[0].title).toEqual({ contains: 'Secret Street', mode: 'insensitive' });
    expect(searchClause.OR[1].persianTitle).toEqual({ contains: 'Secret Street', mode: 'insensitive' });
    expect(searchClause.OR[2].venue).toEqual({ contains: 'Secret Street', mode: 'insensitive' });
  });

  it('does not cache a calendar publicly when only the private-venue history is present', async () => {
    prismaMock.event.findUnique.mockResolvedValueOnce(
      event({
        privateVenue: null,
        privateDetails: null,
        joinPolicy: 'OPEN',
        privateVenueHistory: [],
      })
    );
    const publicIcs = await request(app).get('/api/v1/events/e1/calendar.ics');
    expect(publicIcs.status).toBe(200);
    expect(publicIcs.headers['cache-control']).toBe('public, max-age=60');

    prismaMock.event.findUnique.mockResolvedValueOnce(
      event({
        privateVenue: null,
        privateDetails: null,
        joinPolicy: 'OPEN',
        privateVenueHistory: ['Old Street 5'],
      })
    );
    const privateIcs = await request(app).get('/api/v1/events/e1/calendar.ics');
    expect(privateIcs.status).toBe(200);
    expect(privateIcs.headers['cache-control']).toBe('private, no-store');
  });
});
