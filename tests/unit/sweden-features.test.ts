import { describe, expect, it } from 'vitest';
import {
  signCalendarFeedToken,
  verifyCalendarFeedToken,
} from '../../src/modules/events/events.feeds';
import { cardOf } from '../../src/modules/events/events.shared';
import { eventFeedIcs } from '../../src/services/ics';

describe('Sweden localization features (Swish, Map coords, WebCal)', () => {
  it('exposes Swish details only to hosts and approved guests on paid events', () => {
    const base = {
      id: 'ev-1',
      title: 'Mafia Night',
      persianTitle: null,
      category: 'GAMES',
      startsAt: new Date('2026-07-01T17:00:00.000Z'),
      endsAt: null,
      city: 'Stockholm',
      venue: 'Odenplan',
      priceSEK: 120,
      isFree: false,
      imageUrl: '/assets/images/event-placeholder.png',
      spotsLeft: 20,
      description: 'Fun evening',
      createdAt: new Date(),
      updatedAt: new Date(),
      cancelledAt: null,
      hiddenAt: null,
      isDemo: false,
      hostId: 'host-1',
      joinPolicy: 'OPEN' as const,
      publicArea: 'Odenplan',
      privateVenue: 'Odengatan 42',
      privateVenueHistory: [],
      privateDetails: 'Code 1234',
      swishNumber: '0701234567',
      swishRecipient: 'Sam Host',
      latitude: null,
      longitude: null,
      host: { name: 'Sam', avatarUrl: '/a.png', isVerified: true, deletedAt: null },
    };

    const guestView = cardOf(base, 5, { isHost: false, approved: false });
    expect((guestView as any).swishNumber).toBeUndefined();
    expect(guestView.latitude).toBeCloseTo(59.3293, 2);
    expect(guestView.longitude).toBeCloseTo(18.0686, 2);

    const approvedView = cardOf(base, 5, { isHost: false, approved: true });
    expect((approvedView as any).swishNumber).toBe('0701234567');
    expect((approvedView as any).swishRecipient).toBe('Sam Host');
  });

  it('signs and verifies personal WebCal tokens and builds multi-event ICS feeds', () => {
    const token = signCalendarFeedToken('user-42');
    expect(verifyCalendarFeedToken(token)).toBe('user-42');
    expect(verifyCalendarFeedToken(`${token}tampered`)).toBeNull();

    const ics = eventFeedIcs(
      [
        {
          id: 'ev-1',
          title: 'Stockholm Fika',
          description: 'Coffee & pastries',
          venue: 'Södermalm',
          city: 'Stockholm',
          startsAt: new Date('2026-07-01T15:00:00.000Z'),
          endsAt: new Date('2026-07-01T17:00:00.000Z'),
          cancelledAt: null,
        },
      ],
      'Tillsamanas — Stockholm',
      'sv'
    );
    expect(ics).toContain('X-WR-CALNAME:Tillsamanas — Stockholm');
    expect(ics).toContain('SUMMARY:Stockholm Fika');
    expect(ics).toContain('REFRESH-INTERVAL;VALUE=DURATION:PT1H');
  });
});
