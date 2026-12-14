import { beforeEach, describe, expect, it, vi } from 'vitest';

const webauthn = vi.hoisted(() => ({
  generateAuthenticationOptions: vi.fn(),
  generateRegistrationOptions: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
  verifyRegistrationResponse: vi.fn(),
}));
vi.mock('@simplewebauthn/server', () => webauthn);

import request from 'supertest';
import { app, config } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, future, user } from './support/fixtures';
import { authHeader, loginAs } from './support/http';
import { encryptTotpSecret, hashRecoveryCodes, totpCode } from '../../src/services/moderatorMfa';

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const RECOVERY = 'AAAA-BBBB';

function memberMfa(overrides: Record<string, any> = {}): any {
  return {
    userId: 'u1',
    totpSecretEnc: encryptTotpSecret(SECRET, config.memberMfaKey),
    recoveryCodeHashes: hashRecoveryCodes([RECOVERY], config.memberMfaKey),
    lastTotpStep: null,
    totpConfirmedAt: NOW,
    ...overrides,
  };
}

function passkey(overrides: Record<string, any> = {}): any {
  return {
    id: 'cred1',
    userId: 'u1',
    publicKey: Buffer.from('public-key'),
    counter: 0n,
    transports: ['internal'],
    deviceType: 'singleDevice',
    backedUp: false,
    name: 'Laptop',
    createdAt: NOW,
    lastUsedAt: null,
    ...overrides,
  };
}

function challenge(overrides: Record<string, any> = {}): any {
  return {
    id: 'c1',
    userId: 'u1',
    purpose: 'LOGIN',
    webauthnChallenge: 'webauthn-challenge',
    attempts: 0,
    usedAt: null,
    expiresAt: future(5),
    ...overrides,
  };
}

describe('member MFA', () => {
  beforeEach(() => {
    webauthn.generateAuthenticationOptions.mockResolvedValue({
      challenge: 'webauthn-challenge',
      rpId: config.webauthn.rpId,
    });
    webauthn.generateRegistrationOptions.mockResolvedValue({
      challenge: 'webauthn-challenge',
      rp: { id: config.webauthn.rpId, name: config.webauthn.rpName },
    });
    prismaMock.memberMfaChallenge.create.mockResolvedValue({
      id: 'c1',
      expiresAt: future(5),
    });
    prismaMock.memberMfaChallenge.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.memberMfa.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.webAuthnCredential.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.webAuthnCredential.create.mockResolvedValue({});
    prismaMock.memberMfa.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.webAuthnCredential.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.memberMfaChallenge.deleteMany.mockResolvedValue({ count: 1 });
  });

  it('reports enrollment state without secrets', async () => {
    const anonymous = await request(app).get('/api/v1/auth/mfa');
    expect(anonymous.status).toBe(401);

    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    prismaMock.webAuthnCredential.findMany.mockResolvedValue([passkey()]);
    const res = await request(app)
      .get('/api/v1/auth/mfa')
      .set(authHeader(loginAs()));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      enabled: true,
      totp: { confirmed: true, recoveryCodesRemaining: 1 },
      passkeys: [{ id: 'cred1', name: 'Laptop' }],
    });
    expect(JSON.stringify(res.body)).not.toContain('totpSecretEnc');
    expect(JSON.stringify(res.body)).not.toContain(RECOVERY);
  });

  it('stops a password login at the second factor without a session', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });

    expect(res.status).toBe(200);
    expect(res.body.data.mfaRequired).toBe(true);
    expect(res.body.data.challengeId).toBe('c1');
    expect(res.body.data.methods).toEqual(['totp', 'recovery']);
    expect(res.body.data.passkey).toBeUndefined();
    expect(res.body.data.token).toBeUndefined();
    expect(res.body.data.user).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });

  it('offers an inline passkey challenge at login', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(null);
    prismaMock.webAuthnCredential.findMany.mockResolvedValue([passkey()]);
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });

    expect(res.status).toBe(200);
    expect(res.body.data.methods).toEqual(['passkey']);
    expect(res.body.data.passkey.options.challenge).toBe('webauthn-challenge');
    expect(webauthn.generateAuthenticationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        rpID: config.webauthn.rpId,
        allowCredentials: [{ id: 'cred1', transports: ['internal'] }],
      })
    );
    expect(prismaMock.memberMfaChallenge.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ purpose: 'LOGIN', webauthnChallenge: 'webauthn-challenge' }),
      })
    );
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });

  it('keeps TOTP usable when passkey options cannot be generated', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    prismaMock.webAuthnCredential.findMany.mockResolvedValue([passkey()]);
    webauthn.generateAuthenticationOptions.mockRejectedValueOnce(new Error('rp mismatch'));
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });

    expect(res.status).toBe(200);
    expect(res.body.data.methods).toEqual(['totp', 'recovery']);
    expect(res.body.data.passkey).toBeUndefined();
  });

  it('creates the session only after a TOTP is verified and consumed', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    prismaMock.user.findUnique.mockResolvedValue(user());
    const code = totpCode(SECRET);
    const res = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code });

    expect(res.status).toBe(200);
    expect(res.body.data.token).toBeTruthy();
    expect(res.body.data.user.email).toBe('u1@example.test');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(prismaMock.session.create).toHaveBeenCalled();
    expect(prismaMock.memberMfaChallenge.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'c1', purpose: 'LOGIN' }) })
    );
    expect(prismaMock.securityEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'u1',
        event: 'MFA_LOGIN_SUCCEEDED',
        metadata: { method: 'totp' },
      }),
    });
  });

  it('rejects a wrong or replayed TOTP, counts the attempt and never creates a session', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    const wrong = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: '000000' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('MFA_INVALID');
    expect(prismaMock.memberMfaChallenge.updateMany).toHaveBeenCalledWith({
      where: { id: 'c1', usedAt: null },
      data: { attempts: { increment: 1 } },
    });
    expect(prismaMock.session.create).not.toHaveBeenCalled();

    // The step was already accepted, so the conditional replay guard loses and
    // a captured code cannot sign in twice.
    prismaMock.memberMfa.updateMany.mockResolvedValue({ count: 0 });
    const replay = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: totpCode(SECRET) });
    expect(replay.status).toBe(401);
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });

  it('consumes a recovery code once and audits the method', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    const mfa = memberMfa();
    prismaMock.memberMfa.findUnique.mockResolvedValue(mfa);
    prismaMock.user.findUnique.mockResolvedValue(user());
    const res = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: RECOVERY });

    expect(res.status).toBe(200);
    expect(prismaMock.memberMfa.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', recoveryCodeHashes: { equals: mfa.recoveryCodeHashes } },
      data: { recoveryCodeHashes: [] },
    });
    expect(prismaMock.securityEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ event: 'RECOVERY_CODE_USED' }),
    });
  });

  it('rejects a recovery code that another request already consumed', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    prismaMock.memberMfa.updateMany.mockResolvedValue({ count: 0 });
    const res = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: RECOVERY });
    expect(res.status).toBe(401);
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });

  it('rejects expired, used, over-attempted and unknown challenges', async () => {
    const cases = [
      challenge({ expiresAt: new Date(Date.now() - 1000) }),
      challenge({ usedAt: NOW }),
      challenge({ attempts: 5 }),
      null,
    ];
    for (const row of cases) {
      prismaMock.memberMfaChallenge.findUnique.mockResolvedValueOnce(row);
      const res = await request(app)
        .post('/api/v1/auth/mfa/verify')
        .send({ challengeId: 'c1', code: '123456' });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('MFA_CHALLENGE_INVALID');
    }
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });

  it('rejects a challenge of the wrong purpose', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(
      challenge({ purpose: 'ENROLL_PASSKEY' })
    );
    const res = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: '123456' });
    expect(res.status).toBe(401);
  });

  it('loses the race when the challenge was consumed between read and write', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    prismaMock.memberMfaChallenge.updateMany.mockResolvedValue({ count: 0 });
    const res = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: RECOVERY });
    expect(res.status).toBe(401);
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });

  it('rejects the factor when the account is gone or suspended', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    const gone = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: RECOVERY });
    expect(gone.status).toBe(401);

    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ suspendedAt: NOW, suspendedUntil: null })
    );
    const suspended = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: RECOVERY });
    expect(suspended.status).toBe(401);
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });

  it('fails closed on a corrupt encrypted secret but still accepts recovery', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.memberMfa.findUnique.mockResolvedValue(
      memberMfa({ totpSecretEnc: 'v1:not:valid:ciphertext' })
    );
    const broken = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: totpCode(SECRET) });
    expect(broken.status).toBe(401);

    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    const recovery = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: RECOVERY });
    expect(recovery.status).toBe(200);
  });

  it('verifies a passkey assertion and only then creates the session', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.webAuthnCredential.findUnique.mockResolvedValue(passkey());
    prismaMock.user.findUnique.mockResolvedValue(user());
    webauthn.verifyAuthenticationResponse.mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 4 },
    });
    const res = await request(app)
      .post('/api/v1/auth/mfa/passkey/verify')
      .send({
        challengeId: 'c1',
        response: { id: 'cred1', rawId: 'cred1', type: 'public-key', response: {} },
      });

    expect(res.status).toBe(200);
    expect(res.body.data.token).toBeTruthy();
    expect(webauthn.verifyAuthenticationResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedChallenge: 'webauthn-challenge',
        expectedOrigin: config.webauthn.origin,
        expectedRPID: config.webauthn.rpId,
        credential: expect.objectContaining({ id: 'cred1', counter: 0 }),
      })
    );
    expect(prismaMock.webAuthnCredential.updateMany).toHaveBeenCalledWith({
      where: { id: 'cred1', userId: 'u1', counter: { lt: 4n } },
      data: { counter: 4n, lastUsedAt: expect.any(Date) },
    });
    expect(prismaMock.session.create).toHaveBeenCalled();
  });

  it('rejects a passkey from another account, a failed assertion and a reused challenge', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.webAuthnCredential.findUnique.mockResolvedValue(
      passkey({ userId: 'u2' })
    );
    const foreign = await request(app)
      .post('/api/v1/auth/mfa/passkey/verify')
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(foreign.status).toBe(401);
    expect(prismaMock.memberMfaChallenge.updateMany).toHaveBeenCalledWith({
      where: { id: 'c1', usedAt: null },
      data: { attempts: { increment: 1 } },
    });

    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.webAuthnCredential.findUnique.mockResolvedValue(passkey());
    webauthn.verifyAuthenticationResponse.mockRejectedValueOnce(new Error('bad signature'));
    const failed = await request(app)
      .post('/api/v1/auth/mfa/passkey/verify')
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(failed.status).toBe(401);
    expect(failed.body.code).toBe('MFA_INVALID');

    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    webauthn.verifyAuthenticationResponse.mockResolvedValue({
      verified: false,
      authenticationInfo: { newCounter: 1 },
    });
    const unverified = await request(app)
      .post('/api/v1/auth/mfa/passkey/verify')
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(unverified.status).toBe(401);

    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    webauthn.verifyAuthenticationResponse.mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 2 },
    });
    prismaMock.memberMfaChallenge.updateMany.mockResolvedValue({ count: 0 });
    const replayed = await request(app)
      .post('/api/v1/auth/mfa/passkey/verify')
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(replayed.status).toBe(401);
    expect(prismaMock.session.create).not.toHaveBeenCalled();

    prismaMock.memberMfaChallenge.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.webAuthnCredential.updateMany.mockResolvedValue({ count: 0 });
    const staleCounter = await request(app)
      .post('/api/v1/auth/mfa/passkey/verify')
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(staleCounter.status).toBe(401);
    expect(staleCounter.body.code).toBe('MFA_INVALID');
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });

  it('rejects a passkey login when the challenge has no WebAuthn value', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(
      challenge({ webauthnChallenge: null })
    );
    const res = await request(app)
      .post('/api/v1/auth/mfa/passkey/verify')
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('MFA_CHALLENGE_INVALID');
  });

  it('starts and confirms TOTP enrollment without exposing the secret in the database payload', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(null);
    const start = await request(app)
      .post('/api/v1/auth/mfa/totp/start')
      .set(authHeader(token));
    expect(start.status).toBe(200);
    expect(start.body.data.recoveryCodes).toHaveLength(10);
    expect(start.body.data.uri).toContain('otpauth://totp/');
    const stored = prismaMock.memberMfa.upsert.mock.calls[0][0].create;
    expect(stored.totpSecretEnc).toMatch(/^v1:/);
    expect(JSON.stringify(stored)).not.toContain(start.body.data.secret);

    prismaMock.memberMfa.findUnique.mockResolvedValueOnce(
      memberMfa({ totpConfirmedAt: null })
    );
    prismaMock.memberMfa.findUnique.mockResolvedValueOnce(memberMfa());
    const confirm = await request(app)
      .post('/api/v1/auth/mfa/totp/confirm')
      .set(authHeader(token))
      .send({ code: totpCode(SECRET) });
    expect(confirm.status).toBe(200);
    expect(confirm.body.data.enabled).toBe(true);
    expect(prismaMock.memberMfa.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', totpConfirmedAt: null },
      data: { totpConfirmedAt: expect.any(Date), lastTotpStep: expect.any(Number) },
    });
    expect(prismaMock.securityEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ event: 'MFA_ENABLED' }),
    });
  });

  it('disables a factor-less account without a second-factor requirement', async () => {
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(null);
    prismaMock.webAuthnCredential.count.mockResolvedValue(0);
    const res = await request(app)
      .post('/api/v1/auth/mfa/disable')
      .set(authHeader(loginAs()))
      .send({ password: 'correct' });
    expect(res.status).toBe(200);
    expect(prismaMock.memberMfa.deleteMany).toHaveBeenCalled();
  });

  it('offers TOTP without recovery when no recovery codes remain', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(
      memberMfa({ recoveryCodeHashes: [] })
    );
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });
    expect(res.status).toBe(200);
    expect(res.body.data.methods).toEqual(['totp']);
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });

  it('refuses to replace a confirmed authenticator and enrollment without an email', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    const confirmed = await request(app)
      .post('/api/v1/auth/mfa/totp/start')
      .set(authHeader(token));
    expect(confirmed.status).toBe(409);
    expect(confirmed.body.code).toBe('MFA_ALREADY_ENABLED');

    prismaMock.user.findUnique.mockResolvedValue(user({ email: null }));
    const noEmail = await request(app)
      .post('/api/v1/auth/mfa/totp/start')
      .set(authHeader(token));
    expect(noEmail.status).toBe(400);
    expect(noEmail.body.code).toBe('EMAIL_REQUIRED');
  });

  it('maps missing and invalid TOTP confirmations', async () => {
    const token = loginAs();
    prismaMock.memberMfa.findUnique.mockResolvedValueOnce(null);
    const missing = await request(app)
      .post('/api/v1/auth/mfa/totp/confirm')
      .set(authHeader(token))
      .send({ code: '123456' });
    expect(missing.status).toBe(409);

    prismaMock.memberMfa.findUnique.mockResolvedValueOnce(
      memberMfa({ totpConfirmedAt: null })
    );
    const invalid = await request(app)
      .post('/api/v1/auth/mfa/totp/confirm')
      .set(authHeader(token))
      .send({ code: '000000' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('MFA_INVALID');
    expect(prismaMock.securityEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ event: 'MFA_FAILED', metadata: { stage: 'enrollment' } }),
    });
  });

  it('does not confirm twice when the pending row was already confirmed', async () => {
    const token = loginAs();
    prismaMock.memberMfa.findUnique.mockResolvedValueOnce(
      memberMfa({ totpConfirmedAt: null })
    );
    prismaMock.memberMfa.updateMany.mockResolvedValue({ count: 0 });
    const res = await request(app)
      .post('/api/v1/auth/mfa/totp/confirm')
      .set(authHeader(token))
      .send({ code: totpCode(SECRET) });
    expect(res.status).toBe(400);
  });

  it('registers a passkey after verifying its attestation', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    const options = await request(app)
      .post('/api/v1/auth/mfa/passkey/options')
      .set(authHeader(token));
    expect(options.status).toBe(200);
    expect(options.body.data.challengeId).toBe('c1');
    expect(webauthn.generateRegistrationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        rpID: config.webauthn.rpId,
        userName: 'u1@example.test',
        userID: expect.any(Buffer),
      })
    );

    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(
      challenge({ purpose: 'ENROLL_PASSKEY' })
    );
    webauthn.verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'cred1',
          publicKey: new Uint8Array([1, 2, 3]),
          counter: 0,
          transports: ['internal'],
        },
        credentialDeviceType: 'singleDevice',
        credentialBackedUp: false,
      },
    });
    prismaMock.memberMfa.findUnique.mockResolvedValue(null);
    prismaMock.webAuthnCredential.findMany.mockResolvedValue([passkey()]);
    const register = await request(app)
      .post('/api/v1/auth/mfa/passkey')
      .set(authHeader(token))
      .send({
        challengeId: 'c1',
        name: 'Laptop',
        response: { id: 'cred1', rawId: 'cred1', type: 'public-key', response: {} },
      });
    expect(register.status).toBe(200);
    expect(register.body.data.enabled).toBe(true);
    expect(prismaMock.webAuthnCredential.create).toHaveBeenCalledWith({
      data: {
        id: 'cred1',
        userId: 'u1',
        publicKey: Buffer.from([1, 2, 3]),
        counter: 0n,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
        name: 'Laptop',
      },
    });
    expect(prismaMock.securityEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ event: 'PASSKEY_ADDED' }),
    });
  });

  it('does not write a credential when another request spent the challenge', async () => {
    const token = loginAs();
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(
      challenge({ purpose: 'ENROLL_PASSKEY' })
    );
    webauthn.verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'cred1',
          publicKey: new Uint8Array([1]),
          counter: 0,
          transports: [],
        },
        credentialDeviceType: 'singleDevice',
        credentialBackedUp: false,
      },
    });
    prismaMock.memberMfaChallenge.updateMany.mockResolvedValue({ count: 0 });
    const res = await request(app)
      .post('/api/v1/auth/mfa/passkey')
      .set(authHeader(token))
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PASSKEY_REJECTED');
    expect(prismaMock.webAuthnCredential.create).not.toHaveBeenCalled();
  });

  it('rejects registration when the challenge is not the member\u2019s, verification fails or the credential exists', async () => {
    const token = loginAs();
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValueOnce(null);
    const invalid = await request(app)
      .post('/api/v1/auth/mfa/passkey')
      .set(authHeader(token))
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(invalid.status).toBe(400);

    prismaMock.memberMfaChallenge.findUnique.mockResolvedValueOnce(
      challenge({ purpose: 'ENROLL_PASSKEY', userId: 'u2' })
    );
    const foreign = await request(app)
      .post('/api/v1/auth/mfa/passkey')
      .set(authHeader(token))
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(foreign.status).toBe(400);

    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(
      challenge({ purpose: 'ENROLL_PASSKEY' })
    );
    webauthn.verifyRegistrationResponse.mockRejectedValueOnce(new Error('bad attestation'));
    const threw = await request(app)
      .post('/api/v1/auth/mfa/passkey')
      .set(authHeader(token))
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(threw.status).toBe(400);
    expect(threw.body.code).toBe('PASSKEY_REJECTED');

    webauthn.verifyRegistrationResponse.mockResolvedValue({ verified: false });
    const unverified = await request(app)
      .post('/api/v1/auth/mfa/passkey')
      .set(authHeader(token))
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(unverified.status).toBe(400);
    expect(unverified.body.code).toBe('PASSKEY_REJECTED');

    webauthn.verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'cred1',
          publicKey: new Uint8Array([1]),
          counter: 0,
          transports: [],
        },
        credentialDeviceType: 'singleDevice',
        credentialBackedUp: false,
      },
    });
    prismaMock.webAuthnCredential.create.mockRejectedValueOnce({ code: 'P2002' });
    const duplicate = await request(app)
      .post('/api/v1/auth/mfa/passkey')
      .set(authHeader(token))
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(duplicate.status).toBe(400);
  });

  it('refuses passkey options when the account already holds the maximum', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    prismaMock.webAuthnCredential.findMany.mockResolvedValue(
      Array.from({ length: 10 }, (_, index) => passkey({ id: `cred${index}` }))
    );
    const res = await request(app)
      .post('/api/v1/auth/mfa/passkey/options')
      .set(authHeader(token));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PASSKEY_LIMIT_REACHED');
  });

  it('answers 404 when the member vanished before passkey options', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/v1/auth/mfa/passkey/options')
      .set(authHeader(token));
    expect(res.status).toBe(404);
  });

  it('disables MFA with the password and a live TOTP, revoking other sessions', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    const res = await request(app)
      .post('/api/v1/auth/mfa/disable')
      .set(authHeader(token))
      .send({ password: 'correct', code: totpCode(SECRET) });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ enabled: false, revokedOtherSessions: 1 });
    expect(prismaMock.memberMfa.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(prismaMock.webAuthnCredential.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
    expect(prismaMock.session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'u1', revokedAt: null, id: { not: 's1' } },
      })
    );
    expect(prismaMock.securityEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ event: 'MFA_DISABLED' }),
    });
  });

  it('never reduces a legacy passkey-only factor to a password', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(null);
    prismaMock.webAuthnCredential.count.mockResolvedValue(1);
    const res = await request(app)
      .post('/api/v1/auth/mfa/disable')
      .set(authHeader(token))
      .send({ password: 'correct' });
    expect(res.status).toBe(401);
    expect(prismaMock.memberMfa.deleteMany).not.toHaveBeenCalled();
  });

  it('requires a confirmed authenticator before issuing passkey options', async () => {
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/v1/auth/mfa/passkey/options')
      .set(authHeader(loginAs()));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('TOTP_REQUIRED');
  });

  it('refuses disable with a wrong password, a missing member or a wrong factor', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce(user());
    const wrong = await request(app)
      .post('/api/v1/auth/mfa/disable')
      .set(authHeader(token))
      .send({ password: 'nope', code: '123456' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('INVALID_PASSWORD');

    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    const missing = await request(app)
      .post('/api/v1/auth/mfa/disable')
      .set(authHeader(token))
      .send({ password: 'correct' });
    expect(missing.status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    const noCode = await request(app)
      .post('/api/v1/auth/mfa/disable')
      .set(authHeader(token))
      .send({ password: 'correct' });
    expect(noCode.status).toBe(401);

    const badCode = await request(app)
      .post('/api/v1/auth/mfa/disable')
      .set(authHeader(token))
      .send({ password: 'correct', code: '000000' });
    expect(badCode.status).toBe(401);
    expect(prismaMock.memberMfa.deleteMany).not.toHaveBeenCalled();
  });

  it('logs in when the device record cannot be written', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.knownDevice.findUnique.mockRejectedValue(new Error('device down'));
    const res = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: RECOVERY });
    expect(res.status).toBe(200);
  });

  it('accepts a recovery code when no TOTP secret is stored', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa({ totpSecretEnc: null }));
    prismaMock.user.findUnique.mockResolvedValue(user());
    const res = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: RECOVERY });
    expect(res.status).toBe(200);
    expect(prismaMock.memberMfa.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', recoveryCodeHashes: { equals: expect.any(Array) } },
      data: { recoveryCodeHashes: [] },
    });
  });

  it('rejects a challenge whose factor was disabled after the password check', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.memberMfa.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: '123456' });
    expect(res.status).toBe(401);
  });

  it('omits the refresh token from JSON in cookie mode', async () => {
    const original = config.authRefreshCookie;
    config.authRefreshCookie = true;
    try {
      prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
      prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
      prismaMock.user.findUnique.mockResolvedValue(user());
      const res = await request(app)
        .post('/api/v1/auth/mfa/verify')
        .send({ challengeId: 'c1', code: RECOVERY });
      expect(res.status).toBe(200);
      expect(res.body.data.refreshToken).toBeUndefined();
      expect(res.headers['set-cookie']).toBeTruthy();
    } finally {
      config.authRefreshCookie = original;
    }
  });

  it('issues an access token without an email claim for an account without one', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    prismaMock.user.findUnique.mockResolvedValue(user({ email: null }));
    const res = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: RECOVERY });
    expect(res.status).toBe(200);
    expect(res.body.data.user.email).toBeNull();
  });

  it('rejects disable for a password-less account', async () => {
    prismaMock.user.findUnique.mockResolvedValue(user({ password: null }));
    const res = await request(app)
      .post('/api/v1/auth/mfa/disable')
      .set(authHeader(loginAs()))
      .send({ password: 'secret' });
    expect(res.status).toBe(400);
  });

  it('registers options for an account without an email and existing passkeys', async () => {
    prismaMock.user.findUnique.mockResolvedValue(user({ email: null }));
    prismaMock.memberMfa.findUnique.mockResolvedValue(memberMfa());
    prismaMock.webAuthnCredential.findMany.mockResolvedValue([passkey()]);
    const res = await request(app)
      .post('/api/v1/auth/mfa/passkey/options')
      .set(authHeader(loginAs()))
      .send({});
    expect(res.status).toBe(200);
    expect(webauthn.generateRegistrationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        userName: 'u1',
        excludeCredentials: [{ id: 'cred1', transports: ['internal'] }],
      })
    );
  });

  it('rejects a passkey login for an unknown credential', async () => {
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(challenge());
    prismaMock.webAuthnCredential.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/v1/auth/mfa/passkey/verify')
      .send({ challengeId: 'c1', response: { id: 'unknown' } });
    expect(res.status).toBe(401);
  });

  it('stores empty transports when the authenticator reports none', async () => {
    const token = loginAs();
    prismaMock.memberMfaChallenge.findUnique.mockResolvedValue(
      challenge({ purpose: 'ENROLL_PASSKEY' })
    );
    webauthn.verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: {
          id: 'cred1',
          publicKey: new Uint8Array([1]),
          counter: 0,
          transports: undefined,
        },
        credentialDeviceType: 'singleDevice',
        credentialBackedUp: false,
      },
    });
    const res = await request(app)
      .post('/api/v1/auth/mfa/passkey')
      .set(authHeader(token))
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(res.status).toBe(200);
    expect(prismaMock.webAuthnCredential.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ transports: [] }) })
    );
  });

  it('surfaces unexpected storage failures instead of answering success', async () => {
    const token = loginAs();
    const internalServerError = { success: false, message: 'Internal server error' };

    prismaMock.memberMfa.findUnique.mockRejectedValue(new Error('db down'));
    const status = await request(app).get('/api/v1/auth/mfa').set(authHeader(token));
    expect(status.status).toBe(500);
    expect(status.body).toEqual(internalServerError);

    prismaMock.user.findUnique.mockRejectedValue(new Error('db down'));
    const start = await request(app)
      .post('/api/v1/auth/mfa/totp/start')
      .set(authHeader(token));
    expect(start.status).toBe(500);
    expect(start.body).toEqual(internalServerError);

    const confirm = await request(app)
      .post('/api/v1/auth/mfa/totp/confirm')
      .set(authHeader(token))
      .send({ code: '123456' });
    expect(confirm.status).toBe(500);
    expect(confirm.body).toEqual(internalServerError);

    const options = await request(app)
      .post('/api/v1/auth/mfa/passkey/options')
      .set(authHeader(token));
    expect(options.status).toBe(500);
    expect(options.body).toEqual(internalServerError);

    prismaMock.memberMfaChallenge.findUnique.mockRejectedValue(new Error('db down'));
    const register = await request(app)
      .post('/api/v1/auth/mfa/passkey')
      .set(authHeader(token))
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(register.status).toBe(500);
    expect(register.body).toEqual(internalServerError);

    const verify = await request(app)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: 'c1', code: '123456' });
    expect(verify.status).toBe(500);
    expect(verify.body).toEqual(internalServerError);

    const passkey = await request(app)
      .post('/api/v1/auth/mfa/passkey/verify')
      .send({ challengeId: 'c1', response: { id: 'cred1' } });
    expect(passkey.status).toBe(500);
    expect(passkey.body).toEqual(internalServerError);

    const disable = await request(app)
      .post('/api/v1/auth/mfa/disable')
      .set(authHeader(token))
      .send({ password: 'correct' });
    expect(disable.status).toBe(500);
    expect(disable.body).toEqual(internalServerError);
  });

  it('never serializes a secret column on the normal login path', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user({ totpSecretEnc: 'leak' }));
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'u1@example.test', password: 'correct' });
    expect(res.status).toBe(200);
    expect(res.body.data.user.totpSecretEnc).toBeUndefined();
  });
});
