import { describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import {
  createEnrollment,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  hashRecoveryCodes,
  matchesRecoveryCode,
  normalizeRecoveryCode,
  provisioningUri,
  totpCode,
  totpStep,
  verifyTotp,
} from '../../src/services/moderatorMfa';

// RFC 6238 test secret ("12345678901234567890" in base32) and its SHA-1 codes.
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('TOTP', () => {
  it('generates a base32 secret with full entropy', () => {
    const first = generateTotpSecret();
    const second = generateTotpSecret();
    expect(first).toMatch(/^[A-Z2-7]{32}$/);
    expect(second).toMatch(/^[A-Z2-7]{32}$/);
    expect(first).not.toBe(second);
  });

  it('uses 30-second steps', () => {
    expect(totpStep(0)).toBe(0);
    expect(totpStep(29_999)).toBe(0);
    expect(totpStep(30_000)).toBe(1);
    expect(totpStep(59_000)).toBe(1);
  });

  it('matches the RFC 6238 SHA-1 vectors truncated to six digits', () => {
    expect(totpCode(RFC_SECRET, 59_000)).toBe('287082');
    expect(totpCode(RFC_SECRET, 1_111_111_109_000)).toBe('081804');
  });

  it('accepts one step of clock drift in either direction and returns the step', () => {
    const code = totpCode(RFC_SECRET, 30_000);
    expect(verifyTotp(RFC_SECRET, code, 30_000)).toEqual({ valid: true, step: 1 });
    expect(verifyTotp(RFC_SECRET, code, 59_000)).toEqual({ valid: true, step: 1 });
    expect(verifyTotp(RFC_SECRET, code, 89_000)).toEqual({ valid: true, step: 1 });
    expect(verifyTotp(RFC_SECRET, code, 120_000)).toEqual({ valid: false, step: null });
  });

  it('trims the supplied code and rejects malformed or wrong values', () => {
    const code = totpCode(RFC_SECRET, 0);
    expect(verifyTotp(RFC_SECRET, `  ${code} `, 0)).toEqual({ valid: true, step: 0 });
    expect(verifyTotp(RFC_SECRET, '12345', 0)).toEqual({ valid: false, step: null });
    expect(verifyTotp(RFC_SECRET, '1234567', 0)).toEqual({ valid: false, step: null });
    expect(verifyTotp(RFC_SECRET, 'abcdef', 0)).toEqual({ valid: false, step: null });
    expect(verifyTotp(RFC_SECRET, '000000', 0)).toEqual({ valid: false, step: null });
  });

  it('builds an otpauth provisioning URI with the encoded account label', () => {
    const uri = provisioningUri('mod@example.test', 'ABCDEF234567');
    expect(uri).toContain('otpauth://totp/Tillsamanas%3Amod%40example.test?');
    expect(uri).toContain('secret=ABCDEF234567');
    expect(uri).toContain('issuer=Tillsamanas');
    expect(uri).toContain('algorithm=SHA1');
    expect(uri).toContain('digits=6');
    expect(uri).toContain('period=30');
  });
});

describe('TOTP secret encryption', () => {
  it('round-trips with a versioned payload and a fresh IV', () => {
    const first = encryptTotpSecret('JBSWY3DPEHPK3PXP');
    const second = encryptTotpSecret('JBSWY3DPEHPK3PXP');
    expect(first).toMatch(/^v1:[^:]+:[^:]+:[^:]+$/);
    expect(first).not.toBe(second);
    expect(decryptTotpSecret(first)).toBe('JBSWY3DPEHPK3PXP');
    expect(decryptTotpSecret(second)).toBe('JBSWY3DPEHPK3PXP');
  });

  it('rejects malformed payloads and tampered ciphertext', () => {
    expect(() => decryptTotpSecret('v2:a:b:c')).toThrow('Invalid TOTP secret ciphertext');
    expect(() => decryptTotpSecret('v1::b:c')).toThrow('Invalid TOTP secret ciphertext');
    expect(() => decryptTotpSecret('not-a-payload')).toThrow('Invalid TOTP secret ciphertext');

    const encrypted = encryptTotpSecret('JBSWY3DPEHPK3PXP');
    const parts = encrypted.split(':');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    // Flip a real ciphertext bit. Changing the final base64 character can be a
    // no-op because its unused padding bits are ignored by the decoder.
    ciphertext[0] ^= 0xff;
    parts[3] = ciphertext.toString('base64url');
    expect(() => decryptTotpSecret(parts.join(':'))).toThrow();
  });

  it('binds the ciphertext to the configured key', () => {
    const encrypted = encryptTotpSecret('JBSWY3DPEHPK3PXP');
    const original = config.moderatorMfaKey;
    try {
      config.moderatorMfaKey = 'a-different-test-only-moderator-mfa-key';
      expect(() => decryptTotpSecret(encrypted)).toThrow();
    } finally {
      config.moderatorMfaKey = original;
    }
  });
});

describe('recovery codes', () => {
  it('generates readable, unique codes and honours the requested count', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(generateRecoveryCodes(3)).toHaveLength(3);
  });

  it('normalizes formatting before hashing and matching', () => {
    expect(normalizeRecoveryCode(' abcd-efgh ')).toBe('ABCDEFGH');
    expect(normalizeRecoveryCode('ab cd-efgh')).toBe('ABCDEFGH');
    const hash = hashRecoveryCode('abcd-efgh');
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hashRecoveryCode('ABCD-EFGH')).toBe(hash);
    expect(hashRecoveryCode('  ABCD-EFGH  ')).toBe(hash);
    expect(hashRecoveryCode('WXYZ-2345')).not.toBe(hash);
  });

  it('matches a stored hash by position and rejects unknown or malformed hashes', () => {
    const codes = generateRecoveryCodes(3);
    const hashes = hashRecoveryCodes(codes);
    expect(matchesRecoveryCode(codes[0], hashes)).toBe(0);
    expect(matchesRecoveryCode(codes[2].toLowerCase(), hashes)).toBe(2);
    expect(matchesRecoveryCode('AAAA-BBBB', hashes)).toBe(-1);
    expect(matchesRecoveryCode(codes[0], [...hashes, 'abcd'])).toBe(0);
    expect(matchesRecoveryCode(codes[0], ['abcd'])).toBe(-1);
  });
});

describe('enrollment', () => {
  it('returns a decryptable secret, codes, hashes and provisioning URI together', () => {
    const enrollment = createEnrollment('mod@example.test');
    expect(enrollment.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(decryptTotpSecret(enrollment.encryptedSecret)).toBe(enrollment.secret);
    expect(enrollment.recoveryCodes).toHaveLength(10);
    expect(enrollment.recoveryCodeHashes).toHaveLength(10);
    expect(matchesRecoveryCode(enrollment.recoveryCodes[4], enrollment.recoveryCodeHashes)).toBe(4);
    expect(enrollment.uri).toContain(`secret=${enrollment.secret}`);
    expect(enrollment.uri).toContain('mod%40example.test');
  });
});
