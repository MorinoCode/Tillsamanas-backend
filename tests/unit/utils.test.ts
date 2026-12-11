import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config';
import { calculateDistanceKm } from '../../src/utils/distance';
import { httpError } from '../../src/utils/httpError';
import { generateToken, verifyToken } from '../../src/utils/jwt';
import { formatLocation } from '../../src/utils/location';
import {
  generateModeratorChallenge,
  generateModeratorToken,
  verifyModeratorChallenge,
  verifyModeratorToken,
  MFA_CHALLENGE_TTL_MS,
} from '../../src/utils/moderatorJwt';
import { routeLabel } from '../../src/utils/routeLabel';
import { serializeUser } from '../../src/utils/serializeUser';
import { withTimeout } from '../../src/utils/timeout';

describe('calculateDistanceKm', () => {
  it('returns 0 for the same point', () => {
    expect(calculateDistanceKm(59.3293, 18.0686, 59.3293, 18.0686)).toBe(0);
  });

  it('rounds Stockholm–Gothenburg to whole kilometres', () => {
    expect(calculateDistanceKm(59.3293, 18.0686, 57.7089, 11.9746)).toBe(397);
  });

  it('is symmetric', () => {
    const forward = calculateDistanceKm(59.3293, 18.0686, 55.605, 13.0038);
    const backward = calculateDistanceKm(55.605, 13.0038, 59.3293, 18.0686);
    expect(forward).toBe(backward);
  });
});

describe('httpError', () => {
  it('carries the status code the error middleware reads', () => {
    const error = httpError(409, 'Already joined');
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Already joined');
    expect((error as Error & { statusCode: number }).statusCode).toBe(409);
  });
});

describe('formatLocation', () => {
  it('joins venue and city once', () => {
    expect(formatLocation('Kafé Kaka', 'Stockholm')).toBe('Kafé Kaka, Stockholm');
  });

  it('does not repeat a city the venue already names', () => {
    expect(formatLocation('Stockholm', 'Stockholm')).toBe('Stockholm');
    expect(formatLocation('Södermalm, stockholm', 'Stockholm')).toBe('Södermalm, stockholm');
  });

  it('trims input and falls back to the one known part', () => {
    expect(formatLocation('  Kafé Kaka  ', '   ')).toBe('Kafé Kaka');
    expect(formatLocation(null, ' Malmö ')).toBe('Malmö');
  });

  it('localizes a fully unknown location', () => {
    expect(formatLocation(undefined, null, 'fa')).toBe('مکان نامشخص');
    expect(formatLocation('', '', 'sv')).toBe('Plats ej angiven');
    expect(formatLocation(null, null)).toBe('Location not specified');
  });
});

describe('serializeUser', () => {
  const base = {
    id: 'user-1',
    name: 'Sara',
    password: '$2a$hash',
  };

  it('never returns the password', () => {
    const result = serializeUser(base);
    expect(result).not.toHaveProperty('password');
    expect(result).toMatchObject({ id: 'user-1', name: 'Sara' });
  });

  it('normalises a comma-separated list and drops non-strings', () => {
    expect(serializeUser({ ...base, languages: ' fa, sv ,, en ' }).languages).toEqual([
      'fa',
      'sv',
      'en',
    ]);
    expect(serializeUser({ ...base, languages: ['fa', 3, 'en'] }).languages).toEqual(['fa', 'en']);
    expect(serializeUser({ ...base, interests: 42 }).interests).toEqual([]);
  });

  it('parses stored photos and tolerates corrupt JSON', () => {
    expect(serializeUser({ ...base, photos: '["a.jpg","b.jpg"]' }).photos).toEqual([
      'a.jpg',
      'b.jpg',
    ]);
    expect(serializeUser({ ...base, photos: '{"a":1}' }).photos).toEqual([]);
    expect(serializeUser({ ...base, photos: 'not-json' }).photos).toEqual([]);
    expect(serializeUser({ ...base, photos: ['a.jpg', 5] }).photos).toEqual(['a.jpg']);
    expect(serializeUser({ ...base, photos: '' }).photos).toEqual([]);
  });
});

describe('routeLabel', () => {
  function request(overrides: Record<string, unknown>) {
    return overrides as unknown as Parameters<typeof routeLabel>[0];
  }

  it('uses unmatched when Express never matched a route', () => {
    expect(routeLabel(request({}))).toBe('unmatched');
    expect(routeLabel(request({ route: { path: undefined } }))).toBe('unmatched');
  });

  it('includes the router mount and leaves parameters in place', () => {
    expect(
      routeLabel(request({ baseUrl: '/api/v1/events', route: { path: '/:id' } }))
    ).toBe('/api/v1/events/:id');
  });

  it('rebuilds the mount from req.path after the router unwinds', () => {
    expect(
      routeLabel(request({ baseUrl: '', path: '/api/v1/events/abc', route: { path: '/:id' } }))
    ).toBe('/api/v1/events/:id');
  });

  it('returns the route template when fewer segments are available', () => {
    expect(routeLabel(request({ path: '/', route: { path: '/:id' } }))).toBe('/:id');
  });

  it('returns req.path for a mounted root route', () => {
    expect(routeLabel(request({ path: '/api/health', route: { path: '/' } }))).toBe('/api/health');
    expect(routeLabel(request({ path: '', route: { path: '/' } }))).toBe('/');
  });

  it('returns the bare route when there is no prefix to rebuild', () => {
    expect(routeLabel(request({ path: '/:id', route: { path: '/:id' } }))).toBe('/:id');
  });
});

describe('withTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the work result when it settles first', async () => {
    const work = new Promise<string>((resolve) => setTimeout(() => resolve('done'), 5));
    const result = withTimeout(work, 50, 'fallback');
    await vi.advanceTimersByTimeAsync(10);
    await expect(result).resolves.toBe('done');
  });

  it('returns the fallback when the deadline expires', async () => {
    const work = new Promise<string>(() => undefined);
    const result = withTimeout(work, 10, 'fallback');
    await vi.advanceTimersByTimeAsync(10);
    await expect(result).resolves.toBe('fallback');
  });
});

describe('jwt', () => {
  it('round-trips the member payload', () => {
    const token = generateToken({ userId: 'u1', email: 'a@example.test', sid: 's1' });
    expect(verifyToken(token)).toMatchObject({ userId: 'u1', email: 'a@example.test', sid: 's1' });
  });

  it('rejects a token signed with another secret', () => {
    const foreign = jwt.sign({ userId: 'u1' }, 'another-secret');
    expect(() => verifyToken(foreign)).toThrow();
  });

  it('rejects a malformed token', () => {
    expect(() => verifyToken('not-a-jwt')).toThrow();
  });
});

describe('moderatorJwt', () => {
  it('issues a scoped moderator session token', () => {
    const token = generateModeratorToken('mod-1', 'sess-1');
    expect(verifyModeratorToken(token)).toMatchObject({
      moderatorId: 'mod-1',
      sessionId: 'sess-1',
      scope: 'moderator',
    });
  });

  it('refuses a token with the wrong audience', () => {
    const wrong = jwt.sign(
      { moderatorId: 'm', sessionId: 's', scope: 'moderator' },
      config.moderatorJwtSecret,
      { audience: 'someone-else' }
    );
    expect(() => verifyModeratorToken(wrong)).toThrow();
  });

  it('refuses a correctly signed token with the wrong scope', () => {
    const wrong = jwt.sign(
      { moderatorId: 'm', sessionId: 's', scope: 'member' },
      config.moderatorJwtSecret,
      { audience: 'tillsamanas-moderator' }
    );
    expect(() => verifyModeratorToken(wrong)).toThrow('Invalid moderator token');
  });

  it('exposes the shared five-minute MFA challenge TTL', () => {
    expect(MFA_CHALLENGE_TTL_MS).toBe(300_000);
    const token = generateModeratorChallenge('mod-1', 'challenge-1');
    expect(verifyModeratorChallenge(token)).toMatchObject({
      moderatorId: 'mod-1',
      challengeId: 'challenge-1',
      scope: 'mfa_challenge',
    });
  });

  it('refuses a challenge token presented as a session token', () => {
    const challenge = generateModeratorChallenge('mod-1', 'challenge-1');
    expect(() => verifyModeratorToken(challenge)).toThrow();
  });

  it('refuses a challenge with the wrong scope', () => {
    const wrong = jwt.sign(
      { moderatorId: 'm', challengeId: 'c', scope: 'moderator' },
      config.moderatorJwtSecret,
      { audience: 'tillsamanas-moderator-mfa' }
    );
    expect(() => verifyModeratorChallenge(wrong)).toThrow('Invalid moderator MFA challenge');
  });
});
