import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config';
import { managePreferencesLabel, EMAIL_FOOTER_COPY, EMAIL_PAGE_SECURITY } from '../../src/services/emailCopy';
import {
  createPreferencesToken,
  createUnsubscribeToken,
  emailTokenHash,
  preferencesUrl,
  unsubscribeUrl,
  verifyPreferencesToken,
} from '../../src/services/emailTokens';

describe('email capability tokens', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('issues a preferences token with the prefs scope', () => {
    const token = createPreferencesToken('u1');
    expect(verifyPreferencesToken(token)).toEqual({ userId: 'u1' });
    expect(verifyPreferencesToken(token, 'prefs')).toEqual({ userId: 'u1' });
  });

  it('never accepts an unsubscribe token as a wider preferences token', () => {
    const token = createUnsubscribeToken('u1');
    expect(verifyPreferencesToken(token, 'unsub')).toEqual({ userId: 'u1' });
    expect(verifyPreferencesToken(token, 'prefs')).toBeNull();
    expect(verifyPreferencesToken(token)).toBeNull();
  });

  it('keeps a legacy unscoped link working only as preferences', () => {
    const payload = Buffer.from(
      JSON.stringify({ userId: 'u1', exp: Date.now() + 60_000 })
    ).toString('base64url');
    const signature = createHmac('sha256', config.emailPreferencesSecret)
      .update(payload)
      .digest('base64url');
    const legacy = `${payload}.${signature}`;
    expect(verifyPreferencesToken(legacy)).toEqual({ userId: 'u1' });
    expect(verifyPreferencesToken(legacy, 'unsub')).toBeNull();
  });

  it('rejects expired, malformed and tampered tokens', () => {
    const expired = Buffer.from(
      JSON.stringify({ userId: 'u1', exp: Date.now() - 1000, scope: 'prefs' })
    ).toString('base64url');
    const signature = createHmac('sha256', config.emailPreferencesSecret)
      .update(expired)
      .digest('base64url');
    expect(verifyPreferencesToken(`${expired}.${signature}`)).toBeNull();
    expect(verifyPreferencesToken('')).toBeNull();
    expect(verifyPreferencesToken('a.b')).toBeNull();

    const token = createPreferencesToken('u1');
    const [payload, sig] = token.split('.');
    const tampered = `${payload}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    expect(verifyPreferencesToken(tampered)).toBeNull();
  });

  it('binds a token to the lowercased address it was mailed to', () => {
    const prefs = createPreferencesToken('u1', 'Member@Example.test');
    expect(verifyPreferencesToken(prefs)).toEqual({
      userId: 'u1',
      emailHash: emailTokenHash('member@example.test'),
    });
    const unsub = createUnsubscribeToken('u1', 'member@example.test');
    expect(verifyPreferencesToken(unsub, 'unsub')).toEqual({
      userId: 'u1',
      emailHash: emailTokenHash('MEMBER@example.test'),
    });
    const url = preferencesUrl('u1', 'member@example.test');
    expect(
      verifyPreferencesToken(decodeURIComponent(url.split('token=')[1]))?.emailHash
    ).toBe(emailTokenHash('member@example.test'));
    const unsubUrl = unsubscribeUrl('u1', 'member@example.test');
    expect(
      verifyPreferencesToken(decodeURIComponent(unsubUrl.split('token=')[1]), 'unsub')
        ?.emailHash
    ).toBe(emailTokenHash('member@example.test'));
  });

  it('rejects a correctly signed payload with unusable fields', () => {
    const payload = Buffer.from(JSON.stringify({ userId: 42, exp: 'soon' })).toString('base64url');
    const signature = createHmac('sha256', config.emailPreferencesSecret)
      .update(payload)
      .digest('base64url');
    expect(verifyPreferencesToken(`${payload}.${signature}`)).toBeNull();
  });

  it('builds absolute capability URLs', () => {
    const prefs = preferencesUrl('u1');
    const unsub = unsubscribeUrl('u1');
    expect(prefs.startsWith(`${config.publicApiUrl}/email/preferences?token=`)).toBe(true);
    expect(unsub.startsWith(`${config.publicApiUrl}/email/unsubscribe?token=`)).toBe(true);
    expect(verifyPreferencesToken(decodeURIComponent(prefs.split('token=')[1]))).toEqual({
      userId: 'u1',
    });
    expect(
      verifyPreferencesToken(decodeURIComponent(unsub.split('token=')[1]), 'unsub')
    ).toEqual({ userId: 'u1' });
  });
});

describe('email copy', () => {
  it('keeps a complete footer in every language', () => {
    for (const lang of ['fa', 'sv', 'en'] as const) {
      expect(EMAIL_FOOTER_COPY[lang].preferences).toBeTruthy();
      expect(EMAIL_FOOTER_COPY[lang].unsubscribe).toBeTruthy();
      expect(EMAIL_FOOTER_COPY[lang].security).toBeTruthy();
      expect(EMAIL_PAGE_SECURITY[lang]).toBeTruthy();
    }
  });

  it('uses the page-specific Persian link and falls back for others', () => {
    expect(managePreferencesLabel('fa')).toBe('مدیریت تنظیمات ایمیل');
    expect(managePreferencesLabel('sv')).toBe('E-postinställningar');
    expect(managePreferencesLabel('en')).toBe('Email preferences');
  });

  it('words the English page security note separately from the footer', () => {
    expect(EMAIL_PAGE_SECURITY.en).toContain('such as');
    expect(EMAIL_FOOTER_COPY.en.security).toContain('(');
  });
});
