import { describe, expect, it } from 'vitest';
import { CITY_NAMES, SWEDISH_CITIES, findCity } from '../../src/data/cities';
import { COMMUNITY_GUIDELINES_VERSION, REPORT_REASONS } from '../../src/services/guidelines';
import { INSTANCE_ID } from '../../src/utils/instance';

describe('shared constants', () => {
  it('exposes the controlled Swedish city list', () => {
    expect(SWEDISH_CITIES).toHaveLength(30);
    expect(new Set(SWEDISH_CITIES.map((city) => city.name)).size).toBe(30);
    expect(SWEDISH_CITIES[0]).toMatchObject({ name: 'Stockholm' });
    expect(CITY_NAMES).toEqual(SWEDISH_CITIES.map((city) => city.name));
    for (const city of SWEDISH_CITIES) {
      expect(Number.isFinite(city.latitude)).toBe(true);
      expect(Number.isFinite(city.longitude)).toBe(true);
    }
  });

  it('looks a city up case-insensitively and never invents one', () => {
    expect(findCity('  stockholm ')).toMatchObject({ name: 'Stockholm' });
    expect(findCity('MALMÖ')).toMatchObject({ name: 'Malmö' });
    expect(findCity('')).toBeNull();
    expect(findCity(null)).toBeNull();
    expect(findCity(undefined)).toBeNull();
    expect(findCity('Springfield')).toBeNull();
  });

  it('pins the public guidelines version and report reasons', () => {
    expect(COMMUNITY_GUIDELINES_VERSION).toBe('2026-12-01');
    expect(REPORT_REASONS).toEqual([
      'HARASSMENT',
      'SPAM',
      'FAKE_PROFILE',
      'INAPPROPRIATE_CONTENT',
      'SAFETY_RISK',
      'OTHER',
    ]);
  });

  it('names the process instance without exposing a secret', () => {
    expect(typeof INSTANCE_ID).toBe('string');
    expect(INSTANCE_ID.length).toBeGreaterThan(0);
  });
});
