import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../../src/config';
import { verifyAppealToken } from '../../src/services/appealTokens';
import { preferencesPage } from '../../src/services/emailPreferences';
import {
  eventCancelledEmail,
  eventUpdatedEmail,
} from '../../src/services/emailTemplates';
import {
  verifyPreferencesToken,
} from '../../src/services/emailTokens';
import { isModeratorIpAllowed, matchesRule } from '../../src/services/moderatorNetwork';

const originalAllowlist = config.moderationIpAllowlist;
const originalProduction = config.isProduction;

function signedPayload(secret: string, payloadText: string): string {
  const payload = Buffer.from(payloadText, 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

beforeEach(() => {
  config.moderationIpAllowlist = [];
  config.isProduction = false;
});

afterEach(() => {
  config.moderationIpAllowlist = originalAllowlist;
  config.isProduction = originalProduction;
});

describe('moderator network matching', () => {
  it('rejects malformed IPv4 octets and non-numeric parts', () => {
    expect(matchesRule('1.2.3.x', '1.2.3.0/24')).toBe(false);
    expect(matchesRule('300.2.3.4', '300.2.3.0/24')).toBe(false);
    expect(matchesRule('1.2.3', '1.2.3.0/24')).toBe(false);
    expect(matchesRule('1.2.3.4', '1.2.3.0/33')).toBe(false);
  });

  it('converts an IPv6 address with an embedded IPv4 tail', () => {
    expect(matchesRule('2001:db8::192.168.1.1', '2001:db8::/64')).toBe(true);
    expect(matchesRule('2001:db8::192.168.1.1', '2001:db9::/64')).toBe(false);
    expect(matchesRule('2001:db8::999.1.1.1', '2001:db8::/64')).toBe(false);
  });

  it('rejects malformed IPv6 compression and part counts', () => {
    expect(matchesRule('1::2::3', '1::/64')).toBe(false);
    expect(matchesRule('1:2:3:4:5:6:7:8:9', '::/0')).toBe(false);
    expect(matchesRule('2001:db8::1', '2001:db8::/129')).toBe(false);
  });

  it('allows loopback in development but never by default in production', () => {
    expect(isModeratorIpAllowed('127.0.0.1')).toBe(true);
    expect(isModeratorIpAllowed('10.0.0.1')).toBe(false);
    expect(isModeratorIpAllowed(undefined)).toBe(false);

    config.isProduction = true;
    expect(isModeratorIpAllowed('127.0.0.1')).toBe(false);

    config.moderationIpAllowlist = ['10.0.0.0/8'];
    expect(isModeratorIpAllowed('10.2.3.4')).toBe(true);
  });
});

describe('email page copy', () => {
  it('renders the Persian and Swedish preference introductions', () => {
    const fa = preferencesPage({
      token: 'token',
      name: 'سام',
      emailNotifications: true,
      eventReminders: false,
      weeklyDigest: true,
      lang: 'fa',
    });
    expect(fa).toContain('سام، انتخاب کن چه ایمیل‌هایی');
    expect(fa).toContain('dir="rtl"');

    const sv = preferencesPage({
      token: 'token',
      name: 'Sam',
      emailNotifications: false,
      eventReminders: true,
      weeklyDigest: false,
      lang: 'sv',
    });
    expect(sv).toContain('Sam, välj vilka mejl du vill få');
    expect(sv).toContain('dir="ltr"');
  });

  it('renders Persian and Swedish event update and cancellation copy', () => {
    const updated = eventUpdatedEmail(
      'fa',
      'دورهمی',
      ['time', 'venue'],
      'جمعه',
      'استکهلم'
    );
    expect(updated.subject).toContain('دورهمی');
    expect(updated.text).toContain('زمان, مکان');

    const cancelledFa = eventCancelledEmail('fa', 'دورهمی', 'جمعه', 'طوفان');
    expect(cancelledFa.subject).toContain('لغو شد');
    expect(cancelledFa.text).toContain('دلیل: طوفان');

    const cancelledSv = eventCancelledEmail('sv', 'Picknick', 'fredag', 'storm');
    expect(cancelledSv.subject).toContain('ställts in');
    expect(cancelledSv.text).toContain('Anledning: storm');
  });
});

describe('signed capability tokens', () => {
  it('returns null for a correctly signed but non-JSON appeal payload', () => {
    const token = signedPayload(config.appealSecret, '{not json');
    expect(verifyAppealToken(token)).toBeNull();
  });

  it('returns null for a correctly signed but non-JSON preference payload', () => {
    const token = signedPayload(config.emailPreferencesSecret, '{not json');
    expect(verifyPreferencesToken(token)).toBeNull();
  });
});
