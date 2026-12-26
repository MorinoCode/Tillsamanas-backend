import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUserFindUnique = vi.fn();
const mockUserFindFirst = vi.fn();
const mockUserCreate = vi.fn();
const mockUserUpdate = vi.fn();
const mockTransaction = vi.fn();
const mockCreateSession = vi.fn();

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
      findFirst: (...args: unknown[]) => mockUserFindFirst(...args),
      create: (...args: unknown[]) => mockUserCreate(...args),
      update: (...args: unknown[]) => mockUserUpdate(...args),
    },
    $transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

vi.mock('../../src/services/sessions', () => ({
  createSession: (...args: unknown[]) => mockCreateSession(...args),
}));

vi.mock('../../src/services/userLocks', () => ({
  lockLiveUser: vi.fn().mockResolvedValue(true),
}));

import {
  appleAuthHandlers,
  clearAppleJwksCache,
  verifyAppleIdToken,
} from '../../src/modules/auth/auth.apple';
import { getMissingProfileFields, isProfileComplete } from '../../src/services/profileCompleteness';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = {
  ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
  kid: 'apple-key-1',
  alg: 'RS256',
  use: 'sig',
};

function signAppleJwt(payload: Record<string, unknown>, kid = 'apple-key-1'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString(
    'base64url'
  );
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(`${header}.${body}`, 'utf8'), privateKey)
    .toString('base64url');
  return `${header}.${body}.${signature}`;
}

function makeRes() {
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  res.cookie = vi.fn();
  return res;
}

describe('Sign in with Apple & profile completeness', () => {
  const origAppleIds = process.env.APPLE_CLIENT_IDS;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    clearAppleJwksCache();
    mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb({}));
    mockCreateSession.mockResolvedValue({
      sessionId: 'sess-1',
      refreshToken: 'ref-1',
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  });

  afterEach(() => {
    process.env.APPLE_CLIENT_IDS = origAppleIds;
    globalThis.fetch = origFetch;
  });

  it('verifies RS256 Apple identity tokens against JWKS and rejects tampered/wrong-aud/expired tokens', async () => {
    const jwksFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ keys: [publicJwk] }),
    });
    const now = Math.floor(Date.now() / 1000);
    const validToken = signAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'se.tillsamanas.web',
      sub: 'apple-sub-001',
      email: 'Niloofar@PrivateRelay.AppleID.com',
      email_verified: 'true',
      exp: now + 600,
    });

    const verified = await verifyAppleIdToken(
      validToken,
      ['se.tillsamanas.web', 'se.tillsamanas.app'],
      jwksFetch as any,
      now
    );
    expect(verified).toEqual({
      sub: 'apple-sub-001',
      email: 'niloofar@privaterelay.appleid.com',
      emailVerified: true,
    });

    // Tampered payload fails signature check
    const parts = validToken.split('.');
    const tampered = `${parts[0]}.${Buffer.from(
      JSON.stringify({
        iss: 'https://appleid.apple.com',
        aud: 'se.tillsamanas.web',
        sub: 'attacker',
        exp: now + 600,
      })
    ).toString('base64url')}.${parts[2]}`;
    expect(await verifyAppleIdToken(tampered, ['se.tillsamanas.web'], jwksFetch as any, now)).toBeNull();

    // Wrong audience
    expect(await verifyAppleIdToken(validToken, ['other.client'], jwksFetch as any, now)).toBeNull();

    // Expired token
    const expired = signAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'se.tillsamanas.web',
      sub: 'apple-sub-001',
      exp: now - 120,
    });
    expect(await verifyAppleIdToken(expired, ['se.tillsamanas.web'], jwksFetch as any, now)).toBeNull();
  });

  it('creates a new Apple user with empty missing fields so onboarding is enforced on every login', async () => {
    process.env.APPLE_CLIENT_IDS = 'se.tillsamanas.web';
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ keys: [publicJwk] }),
    }) as any;

    const now = Math.floor(Date.now() / 1000);
    const token = signAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'se.tillsamanas.web',
      sub: 'apple-sub-new',
      email: 'new@privaterelay.appleid.com',
      email_verified: true,
      exp: now + 600,
    });

    mockUserFindUnique.mockResolvedValue(null);
    mockUserFindFirst.mockResolvedValue(null);
    mockUserCreate.mockImplementation(async ({ data }: any) => ({
      id: 'u-apple-1',
      ...data,
    }));

    const res = makeRes();
    await appleAuthHandlers.appleLogin(
      { body: { idToken: token, lang: 'fa' }, headers: {} } as any,
      res,
      vi.fn()
    );

    expect(res.statusCode).toBe(201);
    expect(res.body.data.isNewUser).toBe(true);
    expect(res.body.data.user.name).toBe('');
    expect(res.body.data.user.age).toBeNull();
    expect(res.body.data.user.profileComplete).toBe(false);
    expect(res.body.data.user.missingProfileFields).toEqual([
      'name',
      'age',
      'city',
      'interests',
    ]);
  });

  it('rejects linking when an email is already bound to a different Apple account', async () => {
    process.env.APPLE_CLIENT_IDS = 'se.tillsamanas.web';
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ keys: [publicJwk] }),
    }) as any;

    const now = Math.floor(Date.now() / 1000);
    const token = signAppleJwt({
      iss: 'https://appleid.apple.com',
      aud: 'se.tillsamanas.web',
      sub: 'apple-sub-two',
      email: 'same@example.com',
      email_verified: true,
      exp: now + 600,
    });

    mockUserFindUnique.mockResolvedValue(null);
    mockUserFindFirst.mockResolvedValue({
      id: 'u-1',
      email: 'same@example.com',
      appleId: 'apple-sub-one',
    });

    const res = makeRes();
    await appleAuthHandlers.appleLogin({ body: { idToken: token }, headers: {} } as any, res, vi.fn());
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('APPLE_ACCOUNT_MISMATCH');
  });

  it('evaluates profile completeness strictly across name, age, city, and interests', () => {
    expect(
      getMissingProfileFields({ name: '', age: null, city: '', interests: [] })
    ).toEqual(['name', 'age', 'city', 'interests']);

    expect(
      getMissingProfileFields({ name: 'A', age: 15, city: 'Stockholm', interests: ['Fika'] })
    ).toEqual(['name', 'age']);

    expect(
      isProfileComplete({
        name: 'Sara',
        age: 29,
        city: 'Stockholm',
        interests: ['Coffee / Fika'],
      })
    ).toBe(true);
  });
});
