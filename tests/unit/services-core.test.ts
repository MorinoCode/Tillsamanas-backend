import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config';
import { appealUrl, createAppealToken, verifyAppealToken } from '../../src/services/appealTokens';
import { issueAuthToken, consumeAuthToken, hashAuthToken } from '../../src/services/authTokens';
import { eventCalendarIcs } from '../../src/services/ics';
import { isLanguage, webPath } from '../../src/services/lang';
import {
  firstResponseCutoff,
  overduePendingReportWhere,
  unreadPendingReportWhere,
  urgentPendingReportWhere,
  urgentResponseCutoff,
} from '../../src/services/reportSla';

const prismaMocks = vi.hoisted(() => ({
  updateMany: vi.fn(),
  create: vi.fn(),
  findUnique: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    authToken: {
      updateMany: prismaMocks.updateMany,
      create: prismaMocks.create,
      findUnique: prismaMocks.findUnique,
    },
  },
}));

describe('lang', () => {
  it('accepts only the three supported languages', () => {
    expect(isLanguage('fa')).toBe(true);
    expect(isLanguage('sv')).toBe(true);
    expect(isLanguage('en')).toBe(true);
    expect(isLanguage('de')).toBe(false);
    expect(isLanguage(undefined)).toBe(false);
    expect(isLanguage(42)).toBe(false);
  });

  it('keeps Persian unprefixed and prefixes the others', () => {
    expect(webPath('fa', '/events')).toBe('/events');
    expect(webPath('sv', '/events')).toBe('/sv/events');
    expect(webPath('en', '/events')).toBe('/en/events');
  });
});

describe('authTokens', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    prismaMocks.updateMany.mockResolvedValue({ count: 1 });
    prismaMocks.create.mockResolvedValue({});
    prismaMocks.findUnique.mockResolvedValue({ userId: 'user-1' });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('hashes a token with SHA-256 and never stores the raw value', async () => {
    expect(hashAuthToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );

    const issued = await issueAuthToken('user-1', 'EMAIL_VERIFY');

    expect(issued.token).toMatch(/^[a-f0-9]{64}$/);
    expect(issued.expiresAt.toISOString()).toBe('2026-12-07T12:00:00.000Z');
    const createArg = prismaMocks.create.mock.calls[0][0];
    expect(createArg.data.userId).toBe('user-1');
    expect(createArg.data.type).toBe('EMAIL_VERIFY');
    expect(createArg.data.tokenHash).not.toBe(issued.token);
    expect(createArg.data.tokenHash).toBe(hashAuthToken(issued.token));
  });

  it('invalidates the previous live token before issuing a new one', async () => {
    await issueAuthToken('user-1', 'PASSWORD_RESET');
    const updateArg = prismaMocks.updateMany.mock.calls[0][0];
    expect(updateArg.where).toMatchObject({
      userId: 'user-1',
      type: 'PASSWORD_RESET',
      usedAt: null,
    });
    expect(updateArg.data.usedAt).toBeInstanceOf(Date);
  });

  it('consumes a live token and returns its owner', async () => {
    await expect(consumeAuthToken('raw-token', 'EMAIL_VERIFY')).resolves.toEqual({
      userId: 'user-1',
    });
    const where = prismaMocks.updateMany.mock.calls[0][0].where;
    expect(where.tokenHash).toBe(hashAuthToken('raw-token'));
    expect(where.usedAt).toBeNull();
  });

  it('returns null for an expired, used or unknown token without looking further', async () => {
    prismaMocks.updateMany.mockResolvedValue({ count: 0 });
    await expect(consumeAuthToken('raw-token', 'PASSWORD_RESET')).resolves.toBeNull();
    expect(prismaMocks.findUnique).not.toHaveBeenCalled();
  });

  it('returns null when the claimed token record vanished', async () => {
    prismaMocks.findUnique.mockResolvedValue(null);
    await expect(consumeAuthToken('raw-token', 'PASSWORD_RESET')).resolves.toBeNull();
  });
});

describe('appealTokens', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('signs and verifies a capability for one member', () => {
    const token = createAppealToken('user-1');
    expect(verifyAppealToken(token)).toEqual({ userId: 'user-1' });
  });

  it('rejects a missing, malformed or tampered token', () => {
    expect(verifyAppealToken('')).toBeNull();
    expect(verifyAppealToken('no-dot')).toBeNull();
    expect(verifyAppealToken('a.b')).toBeNull();
    const token = createAppealToken('user-1');
    const [payload, signature] = token.split('.');
    const tampered = `${payload}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`;
    expect(verifyAppealToken(tampered)).toBeNull();
  });

  it('rejects an expired token', () => {
    const token = createAppealToken('user-1', -1000);
    expect(verifyAppealToken(token)).toBeNull();
  });

  it('rejects a correctly signed payload without the required fields', () => {
    const sign = (payload: string) =>
      createHmac('sha256', config.appealSecret).update(payload).digest('base64url');
    const missingUser = Buffer.from(JSON.stringify({ exp: Date.now() + 1000 })).toString(
      'base64url'
    );
    expect(verifyAppealToken(`${missingUser}.${sign(missingUser)}`)).toBeNull();

    const badExp = Buffer.from(JSON.stringify({ userId: 'u', exp: 'soon' })).toString('base64url');
    expect(verifyAppealToken(`${badExp}.${sign(badExp)}`)).toBeNull();
  });

  it('builds a public appeal URL from the API origin in the member language', () => {
    const url = appealUrl('user-1', null, 'sv');
    expect(url.startsWith(`${config.publicApiUrl}/appeals?token=`)).toBe(true);
    expect(url.endsWith('&lang=sv')).toBe(true);
    const token = decodeURIComponent(url.split('token=')[1].split('&')[0]);
    expect(verifyAppealToken(token)).toEqual({ userId: 'user-1' });
  });

  it('extends the link beyond a long suspension', () => {
    const farFuture = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
    const url = appealUrl('user-1', farFuture);
    const token = decodeURIComponent(url.split('token=')[1]);
    const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
    expect(payload.exp).toBeGreaterThan(farFuture.getTime());
  });
});

describe('eventCalendarIcs', () => {
  const base = {
    id: 'evt-1',
    title: 'Fika, fika; test',
    description: 'Line one\nLine two \\ end',
    venue: 'Kafé Kaka',
    city: 'Stockholm',
    startsAt: new Date('2026-12-12T14:00:00Z'),
    endsAt: new Date('2026-12-12T16:00:00Z'),
    cancelledAt: null,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T10:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits a CRLF calendar with escaped text and UTC instants', () => {
    const ics = eventCalendarIcs(base);
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(ics).toContain('UID:evt-1@tillsamanas.se');
    expect(ics).toContain('DTSTAMP:20261206T100000Z');
    expect(ics).toContain('DTSTART:20261212T140000Z');
    expect(ics).toContain('DTEND:20261212T160000Z');
    expect(ics).toContain('SUMMARY:Fika\\, fika\\; test');
    expect(ics).toContain('DESCRIPTION:Line one\\nLine two \\\\ end');
    expect(ics).toContain('LOCATION:Kafé Kaka\\, Stockholm');
    expect(ics).toContain('STATUS:CONFIRMED');
  });

  it('gives a one-hour default end and marks a cancellation', () => {
    const ics = eventCalendarIcs({
      ...base,
      endsAt: null,
      cancelledAt: new Date('2026-12-07T00:00:00Z'),
    });
    expect(ics).toContain('DTEND:20261212T150000Z');
    expect(ics).toContain('STATUS:CANCELLED');
  });

  it('caps a very long description', () => {
    const ics = eventCalendarIcs({ ...base, description: 'x'.repeat(5000) });
    const line = ics.split('\r\n').find((entry) => entry.startsWith('DESCRIPTION:'))!;
    expect(line.length).toBe('DESCRIPTION:'.length + 3000);
  });
});

describe('reportSla', () => {
  const now = new Date('2026-12-06T12:00:00Z');

  it('derives both cutoffs from the configured safety windows', () => {
    expect(firstResponseCutoff(now).toISOString()).toBe(
      new Date(now.getTime() - config.safetyFirstResponseHours * 3_600_000).toISOString()
    );
    expect(urgentResponseCutoff(now).toISOString()).toBe(
      new Date(now.getTime() - config.safetyUrgentResponseHours * 3_600_000).toISOString()
    );
  });

  it('defines the unread pending queue once', () => {
    expect(unreadPendingReportWhere()).toEqual({ status: 'PENDING', readAt: null });
  });

  it('scopes overdue and urgent queues to their own windows', () => {
    expect(overduePendingReportWhere(now)).toEqual({
      status: 'PENDING',
      readAt: null,
      createdAt: { lt: firstResponseCutoff(now) },
    });
    expect(urgentPendingReportWhere(now)).toEqual({
      status: 'PENDING',
      readAt: null,
      reason: { in: ['SAFETY_RISK'] },
      createdAt: { lt: urgentResponseCutoff(now) },
    });
  });
});
