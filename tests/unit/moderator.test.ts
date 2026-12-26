import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config';

const prismaMocks = vi.hoisted(() => ({
  securityCreate: vi.fn(),
  securityDeleteMany: vi.fn(),
  authCreate: vi.fn(),
  authDeleteMany: vi.fn(),
  authFindMany: vi.fn(),
}));
const tracking = vi.hoisted(() => ({ captureBackgroundError: vi.fn() }));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    securityEvent: {
      create: prismaMocks.securityCreate,
      deleteMany: prismaMocks.securityDeleteMany,
    },
    moderatorAuthEvent: {
      create: prismaMocks.authCreate,
      deleteMany: prismaMocks.authDeleteMany,
      findMany: prismaMocks.authFindMany,
    },
  },
}));
vi.mock('../../src/services/errorTracking', () => ({
  captureBackgroundError: tracking.captureBackgroundError,
}));

import {
  recordSecurityEvent,
  pruneSecurityEvents,
  SECURITY_EVENT_RETENTION_MS,
} from '../../src/services/securityAudit';
import {
  getModeratorClientIp,
  isModeratorIpAllowed,
  isTrustedModerationProxy,
  matchesRule,
  normalizeIp,
} from '../../src/services/moderatorNetwork';

function request(overrides: Record<string, any> = {}) {
  return {
    socket: { remoteAddress: '127.0.0.1' },
    headers: {},
    ip: '127.0.0.1',
    ...overrides,
  } as Parameters<typeof getModeratorClientIp>[0];
}

describe('moderatorNetwork', () => {
  afterEach(() => {
    config.moderationIpAllowlist.length = 0;
    config.moderationTrustedProxyIps.length = 0;
  });

  it('normalizes mapped and uppercase addresses', () => {
    expect(normalizeIp(' ::ffff:192.168.1.5 ')).toBe('192.168.1.5');
    expect(normalizeIp('2001:DB8::1')).toBe('2001:db8::1');
    expect(normalizeIp(undefined)).toBe('');
  });

  it('matches exact IPv4 and IPv4 CIDR rules', () => {
    expect(matchesRule('10.1.2.3', '10.1.2.3')).toBe(true);
    expect(matchesRule('10.1.2.3', '10.1.2.0/24')).toBe(true);
    expect(matchesRule('10.1.3.3', '10.1.2.0/24')).toBe(false);
    expect(matchesRule('10.1.2.3', '0.0.0.0/0')).toBe(true);
    expect(matchesRule('10.1.2.3', '10.1.2.0/33')).toBe(false);
    expect(matchesRule('10.1.2.3', '999.1.2.3/24')).toBe(false);
    expect(matchesRule('not-an-ip', '10.0.0.0/8')).toBe(false);
  });

  it('matches IPv6 and IPv6 CIDR rules, including compressed forms', () => {
    expect(matchesRule('::1', '::1')).toBe(true);
    expect(matchesRule('2001:db8::1', '2001:db8::/32')).toBe(true);
    expect(matchesRule('2001:db9::1', '2001:db8::/32')).toBe(false);
    expect(matchesRule('2001:db8::1', '2001:db8::/129')).toBe(false);
    expect(matchesRule('::', '::/0')).toBe(true);
    expect(matchesRule('::1', '2001:db8::/32')).toBe(false);
    expect(matchesRule('2001:db8::gggg', '2001:db8::/32')).toBe(false);
  });

  it('rejects a rule without a mask and a malformed embedded IPv4', () => {
    expect(matchesRule('10.0.0.1', '10.0.0.1/')).toBe(false);
    expect(matchesRule('10.0.0.1', '10.0.0.1/')).toBe(false);
    expect(matchesRule('::ffff:999.0.0.1', '::ffff:0:0/96')).toBe(false);
  });

  it('trusts no proxy by default and uses the socket address', () => {
    expect(isTrustedModerationProxy('10.0.0.1')).toBe(false);
    expect(
      getModeratorClientIp(
        request({
          socket: { remoteAddress: '::ffff:127.0.0.1' },
          headers: { 'x-forwarded-for': '203.0.113.9' },
        })
      )
    ).toBe('127.0.0.1');
  });

  it('reads the right-most forwarded address through a trusted proxy', () => {
    config.moderationTrustedProxyIps.push('10.0.0.1');
    expect(isTrustedModerationProxy('10.0.0.1')).toBe(true);
    expect(
      getModeratorClientIp(
        request({
          socket: { remoteAddress: '10.0.0.1' },
          headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.2' },
        })
      )
    ).toBe('198.51.100.2');
    expect(
      getModeratorClientIp(
        request({
          socket: { remoteAddress: '10.0.0.1' },
          headers: { 'x-forwarded-for': ['203.0.113.9', '198.51.100.3'] },
        })
      )
    ).toBe('198.51.100.3');
  });

  it('falls back to the socket when the forwarded value is unusable', () => {
    config.moderationTrustedProxyIps.push('10.0.0.1');
    expect(
      getModeratorClientIp(
        request({ socket: { remoteAddress: '10.0.0.1' }, headers: {} })
      )
    ).toBe('10.0.0.1');
    expect(
      getModeratorClientIp(
        request({
          socket: { remoteAddress: '10.0.0.1' },
          headers: { 'x-forwarded-for': 'not-an-ip' },
        })
      )
    ).toBe('10.0.0.1');
    expect(getModeratorClientIp(request({ socket: { remoteAddress: undefined } }))).toBe('');
  });

  it('allows loopback in development and requires an explicit rule otherwise', () => {
    expect(isModeratorIpAllowed(undefined)).toBe(false);
    expect(isModeratorIpAllowed('127.0.0.1')).toBe(true);
    expect(isModeratorIpAllowed('::1')).toBe(true);
    expect(isModeratorIpAllowed('8.8.8.8')).toBe(false);

    config.moderationIpAllowlist.push('10.0.0.0/8');
    expect(isModeratorIpAllowed('10.9.8.7')).toBe(true);
    expect(isModeratorIpAllowed('127.0.0.1')).toBe(false);
  });
});

describe('securityAudit', () => {
  beforeEach(() => {
    prismaMocks.securityCreate.mockResolvedValue({});
    prismaMocks.securityDeleteMany.mockResolvedValue({ count: 4 });
  });

  it('stores bounded optional fields', async () => {
    await recordSecurityEvent({
      userId: 'u1',
      event: 'PASSWORD_CHANGED',
      sessionId: 's'.repeat(100),
      ip: '1'.repeat(100),
      userAgent: 'a'.repeat(300),
      metadata: { source: 'test' },
    });
    const data = prismaMocks.securityCreate.mock.calls[0][0].data;
    expect(data.sessionId).toHaveLength(64);
    expect(data.ip).toHaveLength(64);
    expect(data.userAgent).toHaveLength(200);
    expect(data.metadata).toEqual({ source: 'test' });
  });

  it('stores null when optional fields are absent', async () => {
    await recordSecurityEvent({ userId: 'u1', event: 'SESSION_REVOKED' });
    expect(prismaMocks.securityCreate.mock.calls[0][0].data).toMatchObject({
      sessionId: null,
      ip: null,
      userAgent: null,
    });
  });

  it('writes through a caller transaction client when provided', async () => {
    const create = vi.fn().mockResolvedValue({});
    await recordSecurityEvent(
      { userId: 'u1', event: 'NEW_DEVICE' },
      { securityEvent: { create } } as never
    );
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: 'u1', event: 'NEW_DEVICE' }),
    });
    expect(prismaMocks.securityCreate).not.toHaveBeenCalled();
  });

  it('never fails the caller when the audit write fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    prismaMocks.securityCreate.mockRejectedValue(new Error('db down'));
    await expect(
      recordSecurityEvent({ userId: 'u1', event: 'NEW_DEVICE' })
    ).resolves.toBeUndefined();
    expect(tracking.captureBackgroundError).toHaveBeenCalledWith(
      expect.any(Error),
      'security-audit'
    );
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('prunes exactly the one-year window', async () => {
    const now = Date.UTC(2026, 11, 6);
    await expect(pruneSecurityEvents(now)).resolves.toBe(4);
    const cutoff = prismaMocks.securityDeleteMany.mock.calls[0][0].where.createdAt.lt;
    expect(cutoff.getTime()).toBe(now - SECURITY_EVENT_RETENTION_MS);
  });
});

type ModeratorAuditModule = typeof import('../../src/services/moderatorAudit');
let auditModule: ModeratorAuditModule;

describe('moderatorAudit', () => {
  beforeEach(async () => {
    // The prune throttle is module state; a fresh import keeps order irrelevant.
    vi.resetModules();
    auditModule = await import('../../src/services/moderatorAudit');
    prismaMocks.authCreate.mockResolvedValue({ id: 'event-1' });
    prismaMocks.authDeleteMany.mockResolvedValue({ count: 2 });
    prismaMocks.authFindMany.mockResolvedValue([{ id: 'event-1' }]);
  });

  it('writes an expiring auth event and prunes opportunistically', async () => {
    const row = await auditModule.recordModeratorAuthEvent({
      moderatorId: null,
      email: 'mod@example.test',
      event: 'LOGIN_PASSWORD_OK' as never,
      metadata: { ip: '1.2.3.4' },
    });
    expect(row).toEqual({ id: 'event-1' });
    const data = prismaMocks.authCreate.mock.calls[0][0].data;
    expect(data.moderatorId).toBeNull();
    expect(data.expiresAt.getTime()).toBeGreaterThan(Date.now());
    await vi.waitFor(() => expect(prismaMocks.authDeleteMany).toHaveBeenCalled());
  });

  it('returns null instead of making a login fail when audit cannot be stored', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    prismaMocks.authCreate.mockRejectedValue(new Error('db down'));
    await expect(
      auditModule.recordModeratorAuthEvent({
        moderatorId: 'm1',
        email: 'mod@example.test',
        event: 'LOGIN_FAILED' as never,
      })
    ).resolves.toBeNull();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('throttles pruning unless forced', async () => {
    const first = await auditModule.pruneModeratorAuthEvents(Date.now(), true);
    expect(first).toBe(2);
    const throttled = await auditModule.pruneModeratorAuthEvents(Date.now(), false);
    expect(throttled).toBe(0);
    const forced = await auditModule.pruneModeratorAuthEvents(Date.now(), true);
    expect(forced).toBe(2);
  });

  it('prunes rows with an explicit expiry and legacy rows by createdAt', async () => {
    await auditModule.pruneModeratorAuthEvents(Date.now(), true);
    const where = prismaMocks.authDeleteMany.mock.calls.at(-1)![0].where;
    expect(where.OR[0]).toEqual({ expiresAt: { lt: expect.any(Date) } });
    expect(where.OR[1]).toMatchObject({ expiresAt: null, createdAt: { lt: expect.any(Date) } });
  });

  it('lists only unexpired events within the retention window', async () => {
    await auditModule.listModeratorAuthEvents(25);
    const args = prismaMocks.authFindMany.mock.calls[0][0];
    expect(args.take).toBe(25);
    expect(args.orderBy).toEqual({ createdAt: 'desc' });
    expect(args.where.OR[0]).toEqual({ expiresAt: { gt: expect.any(Date) } });
    expect(args.include.moderator.select).toEqual({ name: true, email: true });
  });
});
