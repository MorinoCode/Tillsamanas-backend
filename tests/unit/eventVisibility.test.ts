import { describe, expect, it } from 'vitest';
import {
  canSeePrivateEventDetails,
  eventEmailVenue,
  eventIcsCopy,
  eventPrivateVenues,
  publicEventCopy,
} from '../../src/services/eventVisibility';
import {
  containsPrivateVenue,
  redactPrivateVenue,
  redactPrivateVenues,
} from '../../src/utils/privateLocation';

const event = {
  title: 'Fika at Kafé Kaka',
  persianTitle: 'فیکا در کافه',
  description: 'Meet at Storgatan 12, bring a friend.',
  venue: 'Storgatan 12',
  publicArea: 'Södermalm',
  city: 'Stockholm',
  privateVenue: 'Storgatan 12',
  privateVenueHistory: ['Gamla vägen 4'],
  privateDetails: 'Ring the bell twice.',
  cancelledReason: 'Storgatan 12 is closed',
};

describe('private venue redaction', () => {
  it('redacts an exact venue case-insensitively everywhere it appears', () => {
    expect(redactPrivateVenue('Meet at STORGATAN 12 today', 'storgatan 12')).toBe(
      'Meet at [private] today'
    );
  });

  it('returns the value when there is nothing to redact', () => {
    expect(redactPrivateVenue(null, 'Storgatan 12')).toBeNull();
    expect(redactPrivateVenue('Public park', null)).toBe('Public park');
    expect(redactPrivateVenue('Public park', '   ')).toBe('Public park');
  });

  it('deduplicates and trims the recorded venue list', () => {
    expect(redactPrivateVenues('A Storgatan 12 or storgatan 12', [' Storgatan 12 ', 'Storgatan 12', null])).toBe(
      'A [private] or [private]'
    );
  });

  it('still removes an address-shaped string that was never recorded', () => {
    expect(redactPrivateVenues('Old address: Drottninggatan 55', ['Storgatan 12'])).toBe(
      'Old address: [private]'
    );
  });

  it('does not redact an area name without a street number', () => {
    expect(redactPrivateVenues('Meet in Södermalm', ['Storgatan 12'])).toBe('Meet in Södermalm');
  });

  it('escapes regular-expression characters in a recorded venue', () => {
    expect(redactPrivateVenues('At Kafé (Kaka) 4!', ['Kafé (Kaka) 4!'])).toBe('At [private]');
  });

  it('matches private venues case-insensitively for validation', () => {
    expect(containsPrivateVenue('meet at STORGATAN 12', 'Storgatan 12')).toBe(true);
    expect(containsPrivateVenue('meet in Södermalm', 'Storgatan 12')).toBe(false);
    expect(containsPrivateVenue('', 'Storgatan 12')).toBe(false);
    expect(containsPrivateVenue('Storgatan 12', null)).toBe(false);
  });
});

describe('eventVisibility', () => {
  it('only hosts and approved attendees see private details', () => {
    expect(canSeePrivateEventDetails()).toBe(false);
    expect(canSeePrivateEventDetails({})).toBe(false);
    expect(canSeePrivateEventDetails({ isHost: true })).toBe(true);
    expect(canSeePrivateEventDetails({ approved: true })).toBe(true);
  });

  it('collects the current and historical private venues without duplicates', () => {
    expect(eventPrivateVenues(event)).toEqual(['Storgatan 12', 'Gamla vägen 4']);
    expect(eventPrivateVenues({ title: 'x' })).toEqual([]);
  });

  it('gives the public raw copy only for fields that are not private', () => {
    expect(publicEventCopy(event, true)).toEqual({
      title: 'Fika at Kafé Kaka',
      persianTitle: 'فیکا در کافه',
      venue: 'Södermalm',
      publicArea: 'Södermalm',
      description: 'Meet at Storgatan 12, bring a friend.',
      cancelledReason: 'Storgatan 12 is closed',
    });
  });

  it('redacts every public field for a guest, including the address shape', () => {
    const copy = publicEventCopy(event, false);
    expect(copy.title).toBe('Fika at Kafé Kaka');
    expect(copy.venue).toBe('Södermalm');
    expect(copy.description).toBe('Meet at [private], bring a friend.');
    expect(copy.cancelledReason).toBe('[private] is closed');
  });

  it('uses the private meeting point for an authorised calendar copy', () => {
    expect(eventIcsCopy(event, true)).toEqual({
      title: 'Fika at Kafé Kaka',
      venue: 'Storgatan 12',
      description: 'Meet at Storgatan 12, bring a friend.\n\nRing the bell twice.',
    });
  });

  it('falls back through public area, city and public venue for calendars', () => {
    expect(eventIcsCopy({ ...event, privateVenue: null }, true).venue).toBe('Södermalm');
    expect(eventIcsCopy({ title: 'x', venue: 'Park', city: 'Malmö' }, true).venue).toBe('Park');
    expect(eventIcsCopy({ title: 'x', city: 'Malmö' }, true).venue).toBe('Malmö');
    expect(eventIcsCopy({ title: 'x' }, true).venue).toBe('');
  });

  it('redacts the guest calendar copy', () => {
    expect(eventIcsCopy(event, false)).toEqual({
      title: 'Fika at Kafé Kaka',
      venue: 'Södermalm',
      description: 'Meet at [private], bring a friend.',
    });
  });

  it('redacts guest calendar text that has no public area', () => {
    expect(eventIcsCopy({ title: 'x', privateVenue: 'Storgatan 12', city: 'Stockholm' }, false).venue).toBe(
      'Stockholm'
    );
    expect(eventIcsCopy({ title: 'x', venue: 'Park' }, false).venue).toBe('Park');
    expect(eventIcsCopy({ title: 'x' }, false).venue).toBe('');
  });

  it('uses the exact private venue in member email for authorised readers', () => {
    expect(eventEmailVenue(event, true)).toBe('Storgatan 12');
    expect(eventEmailVenue({ title: 'x', city: 'Malmö' }, true)).toBe('Malmö');
    expect(eventEmailVenue({ title: 'x' }, true)).toBe('');
  });

  it('redacts the member-email venue for guests', () => {
    expect(eventEmailVenue(event, false)).toBe('Södermalm');
    expect(eventEmailVenue({ title: 'x', privateVenue: 'Storgatan 12', city: 'Stockholm' }, false)).toBe(
      'Stockholm'
    );
    expect(eventEmailVenue({ title: 'x', venue: 'Park' }, false)).toBe('Park');
    expect(eventEmailVenue({ title: 'x', city: 'Malmö' }, false)).toBe('Malmö');
  });
});
