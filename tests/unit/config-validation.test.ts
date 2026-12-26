import { describe, expect, it } from 'vitest';
import {
  isPlaceholderSecret,
  parseCorsOrigins,
  retentionDays,
} from '../../src/config/validation';

describe('config/validation helpers', () => {
  it('detects documented placeholder secrets regardless of case or whitespace', () => {
    expect(isPlaceholderSecret('  dev-only-jwt-secret  ')).toBe(true);
    expect(isPlaceholderSecret('please-CHANGE-ME-now')).toBe(true);
    expect(isPlaceholderSecret('replace-with-random-bytes')).toBe(true);
    expect(isPlaceholderSecret('a9f3e7c2b1d8450f91a2c3e4f5a6b7c8')).toBe(false);
  });

  it('validates retentionDays within [1, 3650] and uses fallback when unset', () => {
    expect(retentionDays('RETENTION_TEST', 90, {})).toBe(90);
    expect(retentionDays('RETENTION_TEST', 90, { RETENTION_TEST: '30' })).toBe(30);
    expect(() => retentionDays('RETENTION_TEST', 90, { RETENTION_TEST: '0' })).toThrow();
    expect(() => retentionDays('RETENTION_TEST', 90, { RETENTION_TEST: '4000' })).toThrow();
    expect(() => retentionDays('RETENTION_TEST', 90, { RETENTION_TEST: '30d' })).toThrow();
  });

  it('parses CORS origins and rejects wildcards, trailing slashes, and empty production lists', () => {
    expect(parseCorsOrigins(undefined, false).effectiveOrigins).toContain('http://localhost:3344');
    expect(() => parseCorsOrigins('', true)).toThrow(/CORS_ORIGIN/);
    expect(() => parseCorsOrigins('*', false)).toThrow(/"\*"/);
    expect(() => parseCorsOrigins('https://tillsamanas.se/', false)).toThrow(/exact http/);
    expect(parseCorsOrigins('https://tillsamanas.se, https://app.tillsamanas.se', true)).toEqual({
      configuredOrigins: ['https://tillsamanas.se', 'https://app.tillsamanas.se'],
      effectiveOrigins: ['https://tillsamanas.se', 'https://app.tillsamanas.se'],
    });
  });
});
