import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { prisma } from '../db/prisma';
import { config } from '../config';
import {
  createEnrollment,
  decryptTotpSecret,
  matchesRecoveryCode,
  verifyTotp,
} from './moderatorMfa';

/**
 * Member second factors.
 *
 * The TOTP secret is AES-GCM ciphertext under MEMBER_MFA_KEY, recovery codes are
 * one-way keyed hashes and are removed when consumed, and every login challenge
 * is a server-side row that is single-use and attempt-limited. No session is
 * created until one of these proofs succeeds.
 */

export const MEMBER_MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const MEMBER_MFA_CHALLENGE_MAX_ATTEMPTS = 5;
export const MEMBER_MFA_MAX_PASSKEYS = 10;

export interface MemberPasskeySummary {
  id: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  deviceType: string | null;
  backedUp: boolean;
  transports: string[];
}

export interface MemberMfaState {
  enabled: boolean;
  totp: {
    confirmed: boolean;
    recoveryCodesRemaining: number;
  };
  passkeys: MemberPasskeySummary[];
}

export async function loadMemberMfaState(userId: string): Promise<MemberMfaState> {
  const [mfa, passkeys] = await Promise.all([
    prisma.memberMfa.findUnique({
      where: { userId },
      select: {
        totpSecretEnc: true,
        totpConfirmedAt: true,
        recoveryCodeHashes: true,
      },
    }),
    prisma.webAuthnCredential.findMany({
      where: { userId },
      select: {
        id: true,
        name: true,
        createdAt: true,
        lastUsedAt: true,
        deviceType: true,
        backedUp: true,
        transports: true,
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  const totpConfirmed = Boolean(mfa?.totpSecretEnc && mfa.totpConfirmedAt);
  return {
    enabled: totpConfirmed || passkeys.length > 0,
    totp: {
      confirmed: totpConfirmed,
      recoveryCodesRemaining: mfa?.recoveryCodeHashes.length ?? 0,
    },
    // Copy the public fields explicitly: a widened select in the future must
    // not leak a public key, counter or any other verification material.
    passkeys: passkeys.map((passkey) => ({
      id: passkey.id,
      name: passkey.name,
      createdAt: passkey.createdAt,
      lastUsedAt: passkey.lastUsedAt,
      deviceType: passkey.deviceType,
      backedUp: passkey.backedUp,
      transports: passkey.transports,
    })),
  };
}

/** AES-GCM ciphertext is valid base32 only after decryption; a corrupt row is
 * treated as a failed proof, never as a server error the member can act on. */
export async function verifyMemberSecondFactor(
  mfa: {
    userId: string;
    totpSecretEnc: string | null;
    recoveryCodeHashes: string[];
    lastTotpStep: number | null;
  },
  code: string
): Promise<'totp' | 'recovery' | null> {
  if (mfa.totpSecretEnc) {
    try {
      const secret = decryptTotpSecret(mfa.totpSecretEnc, config.memberMfaKey);
      const result = verifyTotp(secret, code);
      if (result.valid && result.step !== null) {
        // The conditional update is the replay guard: two requests holding the
        // same captured code cannot both advance the step.
        const claimed = await prisma.memberMfa.updateMany({
          where: {
            userId: mfa.userId,
            OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: result.step } }],
          },
          data: { lastTotpStep: result.step },
        });
        if (claimed.count === 1) return 'totp';
      }
    } catch (error) {
      console.error('[mfa] TOTP verification failed:', (error as Error).message);
    }
  }

  const index = matchesRecoveryCode(code, mfa.recoveryCodeHashes, config.memberMfaKey);
  if (index < 0) return null;
  const nextHashes = [...mfa.recoveryCodeHashes];
  nextHashes.splice(index, 1);
  const claimed = await prisma.memberMfa.updateMany({
    where: {
      userId: mfa.userId,
      recoveryCodeHashes: { equals: mfa.recoveryCodeHashes },
    },
    data: { recoveryCodeHashes: nextHashes },
  });
  return claimed.count === 1 ? 'recovery' : null;
}

export async function startMemberTotpEnrollment(userId: string, email: string) {
  const enrollment = createEnrollment(email, config.memberMfaKey);
  await prisma.memberMfa.upsert({
    where: { userId },
    create: {
      userId,
      totpSecretEnc: enrollment.encryptedSecret,
      recoveryCodeHashes: enrollment.recoveryCodeHashes,
    },
    update: {
      totpSecretEnc: enrollment.encryptedSecret,
      recoveryCodeHashes: enrollment.recoveryCodeHashes,
      lastTotpStep: null,
      totpConfirmedAt: null,
    },
  });
  return {
    secret: enrollment.secret,
    uri: enrollment.uri,
    recoveryCodes: enrollment.recoveryCodes,
  };
}

export type TotpConfirmResult = 'confirmed' | 'missing' | 'invalid';

export async function confirmMemberTotpEnrollment(
  userId: string,
  code: string
): Promise<TotpConfirmResult> {
  const mfa = await prisma.memberMfa.findUnique({
    where: { userId },
    select: { totpSecretEnc: true, totpConfirmedAt: true },
  });
  if (!mfa?.totpSecretEnc) return 'missing';
  const result = verifyTotp(
    decryptTotpSecret(mfa.totpSecretEnc, config.memberMfaKey),
    code
  );
  if (!result.valid || result.step === null) return 'invalid';
  // Only the pending row can be confirmed, so a second call cannot replace the
  // first accepted step or silently re-enable a disabled factor.
  const claimed = await prisma.memberMfa.updateMany({
    where: { userId, totpConfirmedAt: null },
    data: { totpConfirmedAt: new Date(), lastTotpStep: result.step },
  });
  return claimed.count === 1 ? 'confirmed' : 'invalid';
}

export async function createMemberMfaChallenge(
  userId: string,
  purpose: 'LOGIN' | 'ENROLL_PASSKEY',
  webauthnChallenge: string | null = null
) {
  return prisma.memberMfaChallenge.create({
    data: {
      userId,
      purpose,
      webauthnChallenge,
      expiresAt: new Date(Date.now() + MEMBER_MFA_CHALLENGE_TTL_MS),
    },
    select: { id: true, expiresAt: true },
  });
}

export async function findUsableMemberMfaChallenge(
  id: string,
  purpose: 'LOGIN' | 'ENROLL_PASSKEY'
) {
  const challenge = await prisma.memberMfaChallenge.findUnique({
    where: { id },
    select: {
      id: true,
      userId: true,
      purpose: true,
      webauthnChallenge: true,
      attempts: true,
      usedAt: true,
      expiresAt: true,
    },
  });
  if (
    !challenge ||
    challenge.purpose !== purpose ||
    challenge.usedAt ||
    challenge.expiresAt.getTime() <= Date.now() ||
    challenge.attempts >= MEMBER_MFA_CHALLENGE_MAX_ATTEMPTS
  ) {
    return null;
  }
  return challenge;
}

export async function recordMemberMfaChallengeFailure(id: string): Promise<void> {
  await prisma.memberMfaChallenge.updateMany({
    where: { id, usedAt: null },
    data: { attempts: { increment: 1 } },
  });
}

/** Only one concurrent proof can consume the same challenge. */
export async function consumeMemberMfaChallenge(
  id: string,
  purpose: 'LOGIN' | 'ENROLL_PASSKEY'
): Promise<boolean> {
  const result = await prisma.memberMfaChallenge.updateMany({
    where: {
      id,
      purpose,
      usedAt: null,
      expiresAt: { gt: new Date() },
      attempts: { lt: MEMBER_MFA_CHALLENGE_MAX_ATTEMPTS },
    },
    data: { usedAt: new Date() },
  });
  return result.count === 1;
}

export interface StartedMemberMfa {
  challengeId: string;
  expiresAt: Date;
  methods: ('totp' | 'recovery' | 'passkey')[];
  passkey: { options: Awaited<ReturnType<typeof generateAuthenticationOptions>> } | null;
}

/**
 * The password check calls this. It returns null for an account without a
 * confirmed factor so the normal login path is unchanged. The passkey
 * challenge is generated inline; when that fails the TOTP/recovery methods
 * still work, so a WebAuthn misconfiguration cannot lock a member out.
 */
export async function startMemberLogin(userId: string): Promise<StartedMemberMfa | null> {
  const state = await loadMemberMfaState(userId);
  if (!state.enabled) return null;

  let options: Awaited<ReturnType<typeof generateAuthenticationOptions>> | null = null;
  if (state.passkeys.length > 0) {
    try {
      options = await generateAuthenticationOptions({
        rpID: config.webauthn.rpId,
        allowCredentials: state.passkeys.map((passkey) => ({
          id: passkey.id,
          transports: passkey.transports as AuthenticatorTransportFuture[],
        })),
        userVerification: 'preferred',
      });
    } catch (error) {
      console.error('[mfa] passkey options could not be generated:', (error as Error).message);
    }
  }

  const challenge = await createMemberMfaChallenge(
    userId,
    'LOGIN',
    options?.challenge ?? null
  );
  const methods: ('totp' | 'recovery' | 'passkey')[] = [];
  if (state.totp.confirmed) {
    methods.push('totp');
    // Recovery codes belong to the TOTP enrollment; a pending secret that was
    // never confirmed must not advertise a method the verifier rejects.
    if (state.totp.recoveryCodesRemaining > 0) methods.push('recovery');
  }
  if (options) methods.push('passkey');

  return {
    challengeId: challenge.id,
    expiresAt: challenge.expiresAt,
    methods,
    passkey: options ? { options } : null,
  };
}

export async function startPasskeyRegistration(user: {
  id: string;
  email: string | null;
  name: string;
}) {
  const existing = await prisma.webAuthnCredential.findMany({
    where: { userId: user.id },
    select: { id: true, transports: true },
  });
  const options = await generateRegistrationOptions({
    rpName: config.webauthn.rpName,
    rpID: config.webauthn.rpId,
    userID: Buffer.from(user.id, 'utf8'),
    userName: user.email || user.id,
    userDisplayName: user.name,
    attestationType: 'none',
    excludeCredentials: existing.map((credential) => ({
      id: credential.id,
      transports: credential.transports as AuthenticatorTransportFuture[],
    })),
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
  });
  const challenge = await createMemberMfaChallenge(
    user.id,
    'ENROLL_PASSKEY',
    options.challenge
  );
  return { challengeId: challenge.id, options };
}

export type PasskeyRegistrationResult =
  | { status: 'registered'; credentialId: string }
  | { status: 'failed' };

export async function finishPasskeyRegistration(input: {
  userId: string;
  challengeId: string;
  response: RegistrationResponseJSON;
  name: string;
}): Promise<PasskeyRegistrationResult> {
  const challenge = await findUsableMemberMfaChallenge(
    input.challengeId,
    'ENROLL_PASSKEY'
  );
  if (!challenge || challenge.userId !== input.userId || !challenge.webauthnChallenge) {
    return { status: 'failed' };
  }

  let registration: {
    id: string;
    publicKey: Uint8Array;
    counter: number;
    transports: string[];
    deviceType: string;
    backedUp: boolean;
  } | null = null;
  try {
    const result = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: challenge.webauthnChallenge,
      expectedOrigin: config.webauthn.origin,
      expectedRPID: config.webauthn.rpId,
      requireUserVerification: true,
    });
    if (result.verified) {
      const { credential, credentialDeviceType, credentialBackedUp } =
        result.registrationInfo;
      registration = {
        id: credential.id,
        publicKey: credential.publicKey,
        counter: credential.counter,
        transports: credential.transports ?? [],
        deviceType: credentialDeviceType,
        backedUp: credentialBackedUp,
      };
    }
  } catch (error) {
    console.error('[mfa] passkey registration was rejected:', (error as Error).message);
  }

  if (!registration) {
    await recordMemberMfaChallengeFailure(challenge.id);
    return { status: 'failed' };
  }
  // Claim the challenge before writing the credential. Two requests holding
  // the same attestation challenge must not both create a passkey; the
  // conditional update is the single owner of that decision.
  if (!(await consumeMemberMfaChallenge(challenge.id, 'ENROLL_PASSKEY'))) {
    return { status: 'failed' };
  }
  try {
    await prisma.webAuthnCredential.create({
      data: {
        id: registration.id,
        userId: input.userId,
        publicKey: Buffer.from(registration.publicKey),
        counter: BigInt(registration.counter),
        transports: registration.transports,
        deviceType: registration.deviceType,
        backedUp: registration.backedUp,
        name: input.name,
      },
    });
  } catch (error) {
    console.error('[mfa] passkey could not be stored:', (error as Error).message);
    return { status: 'failed' };
  }
  return { status: 'registered', credentialId: registration.id };
}

export type PasskeyLoginResult =
  | { status: 'verified'; newCounter: number; credentialId: string; userId: string }
  | { status: 'challenge_invalid' }
  | { status: 'failed'; userId: string };

export async function finishMemberPasskeyLogin(input: {
  challengeId: string;
  response: AuthenticationResponseJSON;
}): Promise<PasskeyLoginResult> {
  const challenge = await findUsableMemberMfaChallenge(input.challengeId, 'LOGIN');
  if (!challenge || !challenge.webauthnChallenge) {
    return { status: 'challenge_invalid' };
  }
  const credential = await prisma.webAuthnCredential.findUnique({
    where: { id: input.response.id },
    select: {
      id: true,
      userId: true,
      publicKey: true,
      counter: true,
      transports: true,
    },
  });
  if (!credential || credential.userId !== challenge.userId) {
    await recordMemberMfaChallengeFailure(challenge.id);
    return { status: 'failed', userId: challenge.userId };
  }

  try {
    const result = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: challenge.webauthnChallenge,
      expectedOrigin: config.webauthn.origin,
      expectedRPID: config.webauthn.rpId,
      credential: {
        id: credential.id,
        publicKey: new Uint8Array(credential.publicKey),
        counter: Number(credential.counter),
        transports: credential.transports as AuthenticatorTransportFuture[],
      },
      requireUserVerification: true,
    });
    if (!result.verified) {
      await recordMemberMfaChallengeFailure(challenge.id);
      return { status: 'failed', userId: challenge.userId };
    }
    // The service owns the single-use claim: verify first, then spend the
    // challenge, then advance the counter. A concurrent assertion holding the
    // same challenge cannot also create a session.
    if (!(await consumeMemberMfaChallenge(challenge.id, 'LOGIN'))) {
      return { status: 'challenge_invalid' };
    }
    const advanced = await prisma.webAuthnCredential.updateMany({
      where: {
        id: credential.id,
        userId: challenge.userId,
        counter: { lt: BigInt(result.authenticationInfo.newCounter) },
      },
      data: { counter: BigInt(result.authenticationInfo.newCounter), lastUsedAt: new Date() },
    });
    if (advanced.count !== 1) return { status: 'failed', userId: challenge.userId };
    return {
      status: 'verified',
      newCounter: result.authenticationInfo.newCounter,
      credentialId: credential.id,
      userId: challenge.userId,
    };
  } catch (error) {
    console.error('[mfa] passkey login was rejected:', (error as Error).message);
    await recordMemberMfaChallengeFailure(challenge.id);
    return { status: 'failed', userId: challenge.userId };
  }
}

/** Disable removes every record of the factor, not only the active switch. */
export async function disableMemberMfa(userId: string): Promise<void> {
  await prisma.$transaction([
    prisma.memberMfa.deleteMany({ where: { userId } }),
    prisma.webAuthnCredential.deleteMany({ where: { userId } }),
    prisma.memberMfaChallenge.deleteMany({ where: { userId } }),
  ]);
}
