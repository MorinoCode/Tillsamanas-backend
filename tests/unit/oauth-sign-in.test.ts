import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
  authToken: { deleteMany: vi.fn() },
  emailChangeRequest: { deleteMany: vi.fn() },
  pushSubscription: { deleteMany: vi.fn() },
  $transaction: vi.fn(),
}));
const sessions = vi.hoisted(() => ({ createSession: vi.fn(), revokeAllSessions: vi.fn() }));
const lockLiveUser = vi.hoisted(() => vi.fn());
const touchKnownDevice = vi.hoisted(() => vi.fn());

vi.mock('../../src/db/prisma', () => ({ prisma: db }));
vi.mock('../../src/services/sessions', () => sessions);
vi.mock('../../src/services/userLocks', () => ({ lockLiveUser }));
vi.mock('../../src/services/devices', () => ({ touchKnownDevice }));
vi.mock('../../src/services/emailOutbox', () => ({ kickEmailOutbox: vi.fn(), enqueueEmail: vi.fn() }));
vi.mock('../../src/modules/chat/chat.gateway', () => ({
  getSocketIO: () => null,
  disconnectSessionSockets: vi.fn(),
}));

import { appleAuthHandlers, verifyAppleIdToken } from '../../src/modules/auth/auth.apple';
import { googleAuthHandlers, verifyGoogleIdToken } from '../../src/modules/auth/auth.google';
import { clearJwksCache } from '../../src/modules/auth/auth.oauth';

const GOOGLE_ID = 'web-1.apps.googleusercontent.com';
const APPLE_ID = 'se.tillsamanas.web';
const NONCE = 'n'.repeat(64);
const HASHED_NONCE = crypto.createHash('sha256').update(NONCE).digest('hex');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'key-1', alg: 'RS256', use: 'sig' };

function sign(claims: Record<string, unknown>, options: jwt.SignOptions = {}, key = privateKey) {
  return jwt.sign({ nonce: HASHED_NONCE, ...claims }, key, {
    algorithm: 'RS256',
    keyid: 'key-1',
    ...('exp' in claims ? {} : { expiresIn: 600 }),
    ...options,
  });
}
const googleToken = (claims = {}, options = {}) =>
  sign(
    {
      iss: 'https://accounts.google.com',
      aud: GOOGLE_ID,
      sub: 'g-1',
      email: 'Sara@Gmail.com',
      email_verified: true,
      name: 'Sara',
      ...claims,
    },
    options
  );
const appleToken = (claims = {}, options = {}) =>
  sign(
    {
      iss: 'https://appleid.apple.com',
      aud: APPLE_ID,
      sub: 'a-1',
      email: 'x@privaterelay.appleid.com',
      email_verified: 'true',
      ...claims,
    },
    options
  );

function makeRes() {
  const res: any = { statusCode: 200, body: null, cookie: vi.fn() };
  res.status = (code: number) => ((res.statusCode = code), res);
  res.json = (payload: unknown) => ((res.body = payload), res);
  return res;
}
async function post(handler: any, body: Record<string, unknown>) {
  const res = makeRes();
  const next = vi.fn();
  await handler({ body: { nonce: NONCE, ...body }, headers: {}, get: () => undefined }, res, next);
  return { res, next };
}
const google = (body: Record<string, unknown>) => post(googleAuthHandlers.googleLogin, body);
const apple = (body: Record<string, unknown>) => post(appleAuthHandlers.appleLogin, body);

const account = (over = {}) => ({
  id: 'u-1',
  email: 'sara@gmail.com',
  password: 'hash',
  name: 'Sara',
  isVerified: true,
  googleId: null,
  appleId: null,
  suspendedAt: null,
  suspendedUntil: null,
  deletedAt: null,
  ...over,
});

describe('Google and Apple sign-in', () => {
  const env = { ...process.env };
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    clearJwksCache();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.GOOGLE_CLIENT_IDS = GOOGLE_ID;
    process.env.APPLE_CLIENT_IDS = `${APPLE_ID}, se.tillsamanas.app`;
    fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({ keys: [jwk] }) }));
    vi.stubGlobal('fetch', fetchMock);
    db.$transaction.mockImplementation(async (run: any) => run(db));
    db.user.findUnique.mockResolvedValue(null);
    db.user.findMany.mockResolvedValue([]);
    db.user.create.mockImplementation(async ({ data }: any) => ({ id: 'u-new', ...data }));
    db.user.update.mockImplementation(async ({ data }: any) => ({ ...account(), ...data }));
    lockLiveUser.mockResolvedValue(true);
    sessions.createSession.mockResolvedValue({
      sessionId: 's-1',
      refreshToken: 'r-1',
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  });

  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** An existing row found by email, and re-read unchanged under the lock. */
  function existingByEmail(row: ReturnType<typeof account>) {
    db.user.findMany.mockResolvedValue([row]);
    db.user.findUnique.mockImplementation(async ({ where }: any) => (where.id ? row : null));
  }

  describe('ID token verification', () => {
    it('verifies a Google token locally and never sends it to Google', async () => {
      const token = googleToken({ picture: 'https://lh3.googleusercontent.com/a' });
      expect(await verifyGoogleIdToken(token, [GOOGLE_ID], { nonce: NONCE })).toEqual({
        sub: 'g-1',
        email: 'sara@gmail.com',
        emailVerified: true,
        canLinkByEmail: true,
        name: 'Sara',
        picture: 'https://lh3.googleusercontent.com/a',
      });
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        'https://www.googleapis.com/oauth2/v3/certs',
      ]);
    });

    it('rejects every forged, foreign, expired or replayed token', async () => {
      const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
      const past = Math.floor(Date.now() / 1000) - 120;
      const bad = {
        signature: sign({ iss: 'https://accounts.google.com', aud: GOOGLE_ID, sub: 'g', email: 'a@gmail.com', email_verified: true }, {}, other),
        audience: googleToken({ aud: 'other' }),
        issuer: googleToken({ iss: 'https://evil.example' }),
        expired: googleToken({ exp: past }),
        nonce: googleToken({ nonce: 'someone-else' }),
        missingNonce: googleToken({ nonce: undefined }),
        unverifiedEmail: googleToken({ email_verified: false }),
        noEmail: googleToken({ email: undefined }),
        unknownKey: googleToken({}, { keyid: 'key-2' }),
        hs256: jwt.sign({ iss: 'https://accounts.google.com', aud: GOOGLE_ID, sub: 'g' }, 'secret', { keyid: 'key-1' }),
        garbage: 'not-a-token-at-all-really',
      };
      for (const [label, token] of Object.entries(bad)) {
        expect(await verifyGoogleIdToken(token, [GOOGLE_ID], { nonce: NONCE }), label).toBeNull();
      }
      const noExpiry = jwt.sign(
        { iss: 'https://accounts.google.com', aud: GOOGLE_ID, sub: 'g', email: 'a@gmail.com', email_verified: true },
        privateKey,
        { algorithm: 'RS256', keyid: 'key-1' }
      );
      expect(await verifyGoogleIdToken(noExpiry, [GOOGLE_ID])).toBeNull();
      expect(await verifyGoogleIdToken(googleToken(), [])).toBeNull();
    });

    it('verifies Apple tokens for any configured client and normalizes the email', async () => {
      const token = appleToken({ aud: 'se.tillsamanas.app', email: 'X@PrivateRelay.AppleID.com' });
      expect(
        await verifyAppleIdToken(token, [APPLE_ID, 'se.tillsamanas.app'], { nonce: NONCE })
      ).toMatchObject({ sub: 'a-1', email: 'x@privaterelay.appleid.com', emailVerified: true });
      expect(await verifyAppleIdToken(appleToken({ email: undefined }), [APPLE_ID])).toMatchObject({
        email: null,
        emailVerified: false,
      });
      expect(await verifyAppleIdToken(token, ['other'])).toBeNull();
    });

    it('refreshes rotated keys but does not refetch for every forged key id', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await verifyGoogleIdToken(googleToken(), [GOOGLE_ID]);
        await verifyGoogleIdToken(googleToken({}, { keyid: 'key-2' }), [GOOGLE_ID]);
        await verifyGoogleIdToken(googleToken({}, { keyid: 'key-2' }), [GOOGLE_ID]);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.now() + 61_000);
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ keys: [{ ...jwk, kid: 'key-2' }] }) });
        expect(await verifyGoogleIdToken(googleToken({}, { keyid: 'key-2' }), [GOOGLE_ID])).not.toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails closed when the signing keys cannot be loaded', async () => {
      fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
      expect(await verifyGoogleIdToken(googleToken(), [GOOGLE_ID])).toBeNull();
      fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      expect(await verifyGoogleIdToken(googleToken(), [GOOGLE_ID])).toBeNull();
    });
  });

  describe('account creation', () => {
    it('creates a Google account and leaves unknown profile fields for onboarding', async () => {
      const { res } = await google({ idToken: googleToken(), acceptGuidelines: true, lang: 'sv' });
      expect(res.statusCode).toBe(201);
      expect(res.body.data).toMatchObject({ isNewUser: true });
      expect(res.body.data.user.missingProfileFields).toEqual(['age', 'city', 'interests']);
      expect(db.user.create.mock.calls[0][0].data).toMatchObject({
        googleId: 'g-1',
        email: 'sara@gmail.com',
        isVerified: true,
        locale: 'sv',
        guidelinesAcceptedAt: expect.any(Date),
      });
      expect(touchKnownDevice).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ alertOnNew: false })
      );
    });

    it('creates an Apple account with the name Apple shares only once', async () => {
      const { res } = await apple({ idToken: appleToken(), name: ' Niloofar ' });
      expect(res.statusCode).toBe(201);
      expect(db.user.create.mock.calls[0][0].data).toMatchObject({
        appleId: 'a-1',
        name: 'Niloofar',
        guidelinesAcceptedAt: null,
      });
    });

    it('answers 409 when the address is taken by the time the row is written', async () => {
      db.user.create.mockRejectedValue({ code: 'P2002' });
      const { res } = await apple({ idToken: appleToken({ email_verified: false }) });
      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe('OAUTH_EMAIL_IN_USE');
      expect(db.user.findMany).not.toHaveBeenCalled();
    });
  });

  describe('existing accounts', () => {
    it('signs a linked member in even when the device record fails', async () => {
      db.user.findUnique.mockResolvedValue(account({ googleId: 'g-1' }));
      touchKnownDevice.mockRejectedValue(new Error('boom'));
      const { res } = await google({ idToken: googleToken() });
      expect(res.statusCode).toBe(200);
      expect(res.body.data.isNewUser).toBe(false);
      expect(sessions.revokeAllSessions).not.toHaveBeenCalled();
      expect(db.user.update.mock.calls[0][0].data).not.toHaveProperty('password');
    });

    it('links a verified account by email and keeps its password', async () => {
      existingByEmail(account({ name: '' }));
      const { res } = await google({ idToken: googleToken() });
      expect(res.statusCode).toBe(200);
      expect(db.user.update.mock.calls[0][0].data).toEqual({
        googleId: 'g-1',
        isVerified: true,
        name: 'Sara',
      });
    });

    it('evicts whoever registered the address without proving it', async () => {
      existingByEmail(account({ isVerified: false, appleId: 'planted' }));
      const { res } = await google({ idToken: googleToken() });
      expect(res.statusCode).toBe(200);
      expect(db.user.update.mock.calls[0][0].data).toEqual({
        password: null,
        googleId: 'g-1',
        appleId: null,
        isVerified: true,
      });
      expect(sessions.revokeAllSessions).toHaveBeenCalledWith('u-1', db);
      expect(sessions.revokeAllSessions.mock.invocationCallOrder[0]).toBeLessThan(
        sessions.createSession.mock.invocationCallOrder[0]
      );
      expect(db.authToken.deleteMany).toHaveBeenCalled();
      expect(db.emailChangeRequest.deleteMany).toHaveBeenCalled();
    });

    it('never links an account that only matches the email as a wildcard', async () => {
      db.user.findMany.mockResolvedValue([account({ email: 'john.smith@corp.com' })]);
      const { res } = await google({
        idToken: googleToken({ email: 'john_smith@corp.com', hd: 'corp.com' }),
      });
      expect(res.statusCode).toBe(201);
      expect(db.user.update).not.toHaveBeenCalled();
    });

    it('does not link by an address Google is not authoritative for, unless Workspace', async () => {
      existingByEmail(account({ email: 'sara@example.com' }));
      const refused = await google({ idToken: googleToken({ email: 'sara@example.com' }) });
      expect(refused.res.statusCode).toBe(409);
      expect(refused.res.body.code).toBe('OAUTH_EMAIL_IN_USE');
      expect(sessions.createSession).not.toHaveBeenCalled();

      const workspace = await google({
        idToken: googleToken({ email: 'sara@example.com', hd: 'example.com' }),
      });
      expect(workspace.res.statusCode).toBe(200);
    });

    it('refuses an email linked to a different provider account', async () => {
      existingByEmail(account({ googleId: 'g-other', appleId: 'a-other' }));
      expect((await google({ idToken: googleToken() })).res.body.code).toBe('GOOGLE_ACCOUNT_MISMATCH');
      expect(
        (await apple({ idToken: appleToken({ email: 'sara@gmail.com' }) })).res.body.code
      ).toBe('APPLE_ACCOUNT_MISMATCH');
    });

    it('refuses suspended, erased and concurrently changed accounts', async () => {
      db.user.findUnique.mockResolvedValue(account({ googleId: 'g-1', suspendedAt: new Date() }));
      const suspended = await google({ idToken: googleToken() });
      expect([suspended.res.statusCode, suspended.res.body.code]).toEqual([403, 'ACCOUNT_SUSPENDED']);

      db.user.findUnique.mockResolvedValue(account({ googleId: 'g-1' }));
      lockLiveUser.mockResolvedValueOnce(false);
      expect((await google({ idToken: googleToken() })).res.statusCode).toBe(401);

      db.user.findUnique
        .mockResolvedValueOnce(account({ googleId: 'g-1' }))
        .mockResolvedValueOnce(account({ googleId: 'g-1', email: 'moved@example.com' }));
      expect((await google({ idToken: googleToken() })).res.statusCode).toBe(409);
      expect(sessions.createSession).not.toHaveBeenCalled();
    });
  });

  it('refuses unconfigured providers, bad tokens and malformed requests', async () => {
    expect((await google({ idToken: googleToken({ aud: 'other' }) })).res.statusCode).toBe(401);

    const malformed = await google({ idToken: googleToken(), nonce: undefined });
    expect(malformed.next).toHaveBeenCalledWith(expect.objectContaining({ name: 'ZodError' }));

    delete process.env.GOOGLE_CLIENT_IDS;
    delete process.env.GOOGLE_CLIENT_ID;
    const off = await google({ idToken: googleToken() });
    expect([off.res.statusCode, off.res.body.code]).toEqual([503, 'GOOGLE_AUTH_UNAVAILABLE']);
  });
});
