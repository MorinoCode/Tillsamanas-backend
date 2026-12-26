import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config';
import { appealUrl, createAppealToken, verifyAppealToken } from '../../src/services/appealTokens';
import { emailTokenHash } from '../../src/services/emailTokens';
import {
  issueAuthToken,
  issueAuthTokenWithCooldown,
  consumeAuthToken,
  hashAuthToken,
} from '../../src/services/authTokens';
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
  findFirst: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    $transaction: (work: (tx: unknown) => unknown) =>
      work({
        $queryRaw: prismaMocks.queryRaw,
        authToken: {
          updateMany: prismaMocks.updateMany,
          create: prismaMocks.create,
          findFirst: prismaMocks.findFirst,
        },
      }),
    authToken: {
      updateMany: prismaMocks.updateMany,
      create: prismaMocks.create,
      findUnique: prismaMocks.findUnique,
      findFirst: prismaMocks.findFirst,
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
    prismaMocks.findFirst.mockResolvedValue(null);
    prismaMocks.queryRaw.mockResolvedValue([
      { id: 'user-1', email: 'u1@example.test', deletedAt: null },
    ]);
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

  it('serializes invalidation and minting in one locked transaction', async () => {
    await issueAuthToken('user-1', 'PASSWORD_RESET');

    expect(prismaMocks.queryRaw).toHaveBeenCalledTimes(1);
    const [strings, lockKey] = prismaMocks.queryRaw.mock.calls[0];
    expect(strings.join('?')).toContain('pg_advisory_xact_lock');
    expect(lockKey).toBe('auth-token:user-1:PASSWORD_RESET');
    const lockOrder = prismaMocks.queryRaw.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(prismaMocks.updateMany.mock.invocationCallOrder[0]);
    expect(lockOrder).toBeLessThan(prismaMocks.create.mock.invocationCallOrder[0]);
  });

  it('checks the mail cooldown inside the locked transaction and skips when recent', async () => {
    prismaMocks.findFirst.mockResolvedValueOnce({ id: 'recent' });
    await expect(
      issueAuthTokenWithCooldown('user-1', 'PASSWORD_RESET', 300_000, {
        expectedEmail: 'U1@Example.test',
      })
    ).resolves.toBeNull();
    const lockOrder = prismaMocks.queryRaw.mock.invocationCallOrder[0];
    const findOrder = prismaMocks.findFirst.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(findOrder);
    expect(prismaMocks.updateMany).not.toHaveBeenCalled();
    expect(prismaMocks.create).not.toHaveBeenCalled();
  });

  it('mints a reset token only while the account is active and still owns the address', async () => {
    const issued = await issueAuthTokenWithCooldown('user-1', 'PASSWORD_RESET', 300_000, {
      expectedEmail: 'U1@example.test',
    });
    expect(issued?.token).toMatch(/^[a-f0-9]{64}$/);
    expect(prismaMocks.queryRaw).toHaveBeenCalledTimes(2);
    const [lockStrings, lockKey] = prismaMocks.queryRaw.mock.calls[0];
    expect(lockStrings.join('?')).toContain('pg_advisory_xact_lock');
    expect(lockKey).toBe('auth-token:user-1:PASSWORD_RESET');
    const userLockStrings = prismaMocks.queryRaw.mock.calls[1][0].join('?');
    expect(userLockStrings).toContain('FOR UPDATE');
    expect(prismaMocks.queryRaw.mock.calls[1][1]).toBe('user-1');
    expect(prismaMocks.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a reset token when the account vanished, was erased or changed email', async () => {
    prismaMocks.queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([]);
    await expect(
      issueAuthTokenWithCooldown('user-1', 'PASSWORD_RESET', 300_000, {
        expectedEmail: 'u1@example.test',
      })
    ).resolves.toBeNull();

    prismaMocks.queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'user-1', email: 'u1@example.test', deletedAt: new Date() }]);
    await expect(
      issueAuthTokenWithCooldown('user-1', 'PASSWORD_RESET', 300_000, {
        expectedEmail: 'u1@example.test',
      })
    ).resolves.toBeNull();

    prismaMocks.queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'user-1', email: 'new@example.test', deletedAt: null }]);
    await expect(
      issueAuthTokenWithCooldown('user-1', 'PASSWORD_RESET', 300_000, {
        expectedEmail: 'u1@example.test',
      })
    ).resolves.toBeNull();

    prismaMocks.queryRaw
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ id: 'user-1', email: null, deletedAt: null }]);
    await expect(
      issueAuthTokenWithCooldown('user-1', 'PASSWORD_RESET', 300_000, {
        expectedEmail: 'u1@example.test',
      })
    ).resolves.toBeNull();
    expect(prismaMocks.create).not.toHaveBeenCalled();
  });

  it('keeps the active-account check when no expected address is supplied', async () => {
    const issued = await issueAuthTokenWithCooldown('user-1', 'PASSWORD_RESET', 300_000);
    expect(issued?.token).toMatch(/^[a-f0-9]{64}$/);
  });

  it('mints inside the locked transaction when no recent token exists', async () => {
    const issued = await issueAuthTokenWithCooldown('user-1', 'EMAIL_VERIFY', 300_000);
    expect(issued?.token).toMatch(/^[a-f0-9]{64}$/);
    const lockOrder = prismaMocks.queryRaw.mock.invocationCallOrder[0];
    const findOrder = prismaMocks.findFirst.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(findOrder);
    expect(findOrder).toBeLessThan(prismaMocks.updateMany.mock.invocationCallOrder[0]);
    expect(findOrder).toBeLessThan(prismaMocks.create.mock.invocationCallOrder[0]);
    const where = prismaMocks.findFirst.mock.calls[0][0].where;
    expect(where.createdAt.gt).toBeInstanceOf(Date);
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

  const EMAIL = 'u@example.test';
  const SUSPENDED_AT = new Date('2026-11-01T00:00:00Z');
  const claim = {
    userId: 'user-1',
    emailHash: emailTokenHash(EMAIL),
    suspendedAt: SUSPENDED_AT.getTime(),
  };

  it('signs and verifies a capability bound to the email and suspension episode', () => {
    const token = createAppealToken('user-1', { email: EMAIL, suspendedAt: SUSPENDED_AT });
    expect(verifyAppealToken(token)).toEqual(claim);
  });

  it('rejects a missing, malformed or tampered token', () => {
    expect(verifyAppealToken('')).toBeNull();
    expect(verifyAppealToken('no-dot')).toBeNull();
    expect(verifyAppealToken('a.b')).toBeNull();
    const token = createAppealToken('user-1', { email: EMAIL, suspendedAt: SUSPENDED_AT });
    const [payload, signature] = token.split('.');
    const tampered = `${payload}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`;
    expect(verifyAppealToken(tampered)).toBeNull();
  });

  it('rejects an expired token', () => {
    const token = createAppealToken('user-1', {
      email: EMAIL,
      suspendedAt: SUSPENDED_AT,
      ttlMs: -1000,
    });
    expect(verifyAppealToken(token)).toBeNull();
  });

  it('rejects a correctly signed payload without the required fields', () => {
    const sign = (payload: string) =>
      createHmac('sha256', config.appealSecret).update(payload).digest('base64url');
    const exp = Date.now() + 1000;
    const signed = (value: Record<string, unknown>) => {
      const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
      return `${payload}.${sign(payload)}`;
    };
    expect(verifyAppealToken(signed({ exp }))).toBeNull();
    expect(verifyAppealToken(signed({ userId: 'u', exp: 'soon' }))).toBeNull();
    expect(
      verifyAppealToken(signed({ userId: 'u', exp, suspendedAt: SUSPENDED_AT.getTime() }))
    ).toBeNull();
    expect(verifyAppealToken(signed({ userId: 'u', exp, emailHash: 'hash' }))).toBeNull();
  });

  it('builds a public appeal URL from the API origin in the member language', () => {
    const url = appealUrl(
      { id: 'user-1', email: EMAIL, suspendedAt: SUSPENDED_AT, until: null },
      'sv'
    );
    expect(url.startsWith(`${config.publicApiUrl}/appeals?token=`)).toBe(true);
    expect(url.endsWith('&lang=sv')).toBe(true);
    const token = decodeURIComponent(url.split('token=')[1].split('&')[0]);
    expect(verifyAppealToken(token)).toEqual(claim);
  });

  it('extends the link beyond a long suspension', () => {
    const farFuture = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
    const url = appealUrl({ id: 'user-1', email: EMAIL, suspendedAt: SUSPENDED_AT, until: farFuture });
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
    expect(ics).toContain('URL:https://web.example.test/events/evt-1');
    expect(ics).toContain('STATUS:CONFIRMED');
  });

  it('links the calendar entry to the localized event page instead of the list', () => {
    expect(eventCalendarIcs(base, 'fa')).toContain('URL:https://web.example.test/events/evt-1');
    expect(eventCalendarIcs(base, 'sv')).toContain('URL:https://web.example.test/sv/events/evt-1');
    expect(eventCalendarIcs({ ...base, id: 'evt/2 x' }, 'en')).toContain(
      'URL:https://web.example.test/en/events/evt%2F2%20x'
    );
  });

  it('falls back to the localized events list when the event has no public page', () => {
    expect(eventCalendarIcs(base, 'fa', { publicPage: false })).toContain(
      'URL:https://web.example.test/events\r\n'
    );
    expect(eventCalendarIcs(base, 'sv', { publicPage: false })).toContain(
      'URL:https://web.example.test/sv/events\r\n'
    );
    expect(eventCalendarIcs(base, 'en', { publicPage: false })).toContain(
      'URL:https://web.example.test/en/events\r\n'
    );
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
