import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app, ioMock } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { event, user } from '../controllers/support/fixtures';
import { authHeader, loginAs } from '../controllers/support/http';
import {
  signCalendarFeedToken,
  verifyCalendarFeedTokenClaim,
} from '../../src/modules/events/events.feeds';
import { deleteLocalUploadByUrl } from '../../src/services/imageUpload';
import { promoteNextWaitlisted } from '../../src/modules/events/events.waitlist';
import {
  clearJwksCache,
  pruneUsedOAuthTokens,
  verifyProviderIdToken,
} from '../../src/modules/auth/auth.oauth';
import * as redisModule from '../../src/db/redis';
import { REPORT_REASONS } from '../../src/services/guidelines';

describe('security audit remediations (VULN-001 through VULN-009)', () => {
  const reason = REPORT_REASONS[0];

  beforeEach(() => {
    clearJwksCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('VULN-002: evicts both sides from live event_chat rooms on blockUser', async () => {
    const token = loginAs('u1');
    const socketsLeave = vi.fn();
    (ioMock.io as any).in = vi.fn(() => ({ socketsLeave }));

    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ id: 'u2', email: 'u2@example.test', deletedAt: null })
    );
    prismaMock.event.findMany.mockResolvedValueOnce([{ id: 'e-live' }]);
    prismaMock.eventAttendee.findMany.mockResolvedValueOnce([]);
    prismaMock.block.upsert.mockResolvedValueOnce({});
    prismaMock.eventAttendee.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.hostFollow.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.eventBookmark.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 0 });

    try {
      const res = await request(app).post('/api/v1/users/u2/block').set(authHeader(token));
      expect(res.status).toBe(201);
      expect(socketsLeave).toHaveBeenCalledWith('event_chat_e-live');
      expect((ioMock.io as any).in).toHaveBeenCalledWith('u2');
      expect((ioMock.io as any).in).toHaveBeenCalledWith('u1');
    } finally {
      delete (ioMock.io as any).in;
    }
  });

  it('VULN-003: rejects stale personal calendar tokens after calendarTokenVersion increments', async () => {
    expect(verifyCalendarFeedTokenClaim('bad.sig')).toBeNull();
    expect(
      verifyCalendarFeedTokenClaim(`${Buffer.from('u1|0', 'utf8').toString('base64url')}.sig`)
    ).toBeNull();
    expect(
      verifyCalendarFeedTokenClaim(`${Buffer.from('no-pipe', 'utf8').toString('base64url')}.sig`)
    ).toBeNull();

    const oldToken = signCalendarFeedToken('u1', 1);
    expect(verifyCalendarFeedTokenClaim(oldToken)).toEqual({ userId: 'u1', version: 1 });

    // User rotated calendarTokenVersion to 2 (e.g. after password change or logout-all).
    prismaMock.user.findUnique.mockResolvedValueOnce({
      deletedAt: null,
      suspendedAt: null,
      suspendedUntil: null,
      calendarTokenVersion: 2,
    });
    const rejected = await request(app).get(
      `/api/v1/events/my-calendar.ics?token=${encodeURIComponent(oldToken)}`
    );
    expect(rejected.status).toBe(401);

    // Current version succeeds.
    const freshToken = signCalendarFeedToken('u1', 2);
    prismaMock.user.findUnique.mockResolvedValueOnce({
      deletedAt: null,
      suspendedAt: null,
      suspendedUntil: null,
      calendarTokenVersion: 2,
    });
    prismaMock.event.findMany.mockResolvedValueOnce([]);
    const ok = await request(app).get(
      `/api/v1/events/my-calendar.ics?token=${encodeURIComponent(freshToken)}`
    );
    expect(ok.status).toBe(200);
  });

  it('VULN-004: enforces single-use OAuth ID tokens via Redis NX and in-memory fallback', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'k1' };
    const nonce = 'n'.repeat(40);
    const idToken = jwt.sign(
      {
        sub: 'sub-1',
        nonce: crypto.createHash('sha256').update(nonce).digest('hex'),
      },
      privateKey,
      {
        algorithm: 'RS256',
        keyid: 'k1',
        issuer: 'https://accounts.google.com',
        audience: 'client-1',
        expiresIn: 300,
      }
    );
    const fetchImpl = vi.fn().mockImplementation(
      async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 })
    ) as unknown as typeof fetch;

    // With Redis: first exchange claims NX key, replay returns null.
    const setMock = vi.fn().mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    vi.spyOn(redisModule, 'getRedisClient').mockReturnValue({ set: setMock } as any);

    const first = await verifyProviderIdToken(idToken, {
      jwksUrl: 'https://jwks.example.test/certs',
      issuer: ['https://accounts.google.com'],
      clientIds: ['client-1'],
      nonce,
      fetchImpl,
    });
    expect(first?.sub).toBe('sub-1');

    const replay = await verifyProviderIdToken(idToken, {
      jwksUrl: 'https://jwks.example.test/certs',
      issuer: ['https://accounts.google.com'],
      clientIds: ['client-1'],
      nonce,
      fetchImpl,
    });
    expect(replay).toBeNull();

    // Redis write error falls back cleanly to in-process replay protection.
    clearJwksCache();
    vi.spyOn(redisModule, 'getRedisClient').mockReturnValue({
      set: vi.fn().mockRejectedValue(new Error('redis down')),
    } as any);
    const fallbackFirst = await verifyProviderIdToken(idToken, {
      jwksUrl: 'https://jwks.example.test/certs',
      issuer: ['https://accounts.google.com'],
      clientIds: ['client-1'],
      nonce,
      fetchImpl,
    });
    expect(fallbackFirst?.sub).toBe('sub-1');
    const fallbackReplay = await verifyProviderIdToken(idToken, {
      jwksUrl: 'https://jwks.example.test/certs',
      issuer: ['https://accounts.google.com'],
      clientIds: ['client-1'],
      nonce,
      fetchImpl,
    });
    expect(fallbackReplay).toBeNull();

    // Production mode without Redis uses the in-process replay map directly.
    clearJwksCache();
    vi.stubEnv('NODE_ENV', 'production');
    vi.spyOn(redisModule, 'getRedisClient').mockReturnValue(null);
    const prodFirst = await verifyProviderIdToken(idToken, {
      jwksUrl: 'https://jwks.example.test/certs',
      issuer: ['https://accounts.google.com'],
      clientIds: ['client-1'],
      nonce,
      fetchImpl,
    });
    expect(prodFirst?.sub).toBe('sub-1');
    const prodReplay = await verifyProviderIdToken(idToken, {
      jwksUrl: 'https://jwks.example.test/certs',
      issuer: ['https://accounts.google.com'],
      clientIds: ['client-1'],
      nonce,
      fetchImpl,
    });
    expect(prodReplay).toBeNull();

    // Pruning before expiry keeps live replay guards; cap eviction or expiry clears them.
    pruneUsedOAuthTokens(Date.now());
    pruneUsedOAuthTokens(Date.now(), 1);
    const afterCapEvict = await verifyProviderIdToken(idToken, {
      jwksUrl: 'https://jwks.example.test/certs',
      issuer: ['https://accounts.google.com'],
      clientIds: ['client-1'],
      nonce,
      fetchImpl,
    });
    expect(afterCapEvict?.sub).toBe('sub-1');
    pruneUsedOAuthTokens(Date.now() + 600_000);
  });

  it('VULN-006: skips a blocked waitlisted member and promotes the next eligible member', async () => {
    const tx = {
      eventAttendee: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ userId: 'u-blocked' }, { userId: 'u-next' }])
          .mockResolvedValueOnce([{ userId: 'u-approved' }]),
        update: vi.fn().mockResolvedValue({}),
      },
      block: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: 'b-conflict' })
          .mockResolvedValueOnce(null),
      },
      attendanceRecord: { create: vi.fn().mockResolvedValue({}) },
      eventChatMessage: { deleteMany: vi.fn(), create: vi.fn() },
      notification: {
        create: vi.fn().mockResolvedValue({
          id: 'n-next',
          type: 'EVENT_WAITLIST_PROMOTED',
          data: '{}',
          createdAt: new Date(),
        }),
      },
    };

    const promoted = await promoteNextWaitlisted(tx, 'e1', 'Fika', {
      hostId: 'host-1',
      joinPolicy: 'OPEN',
    });
    expect(promoted?.userId).toBe('u-next');

    // Empty waitlist (null/empty from findMany) returns null cleanly.
    const txEmpty = {
      eventAttendee: {
        findMany: vi.fn().mockResolvedValueOnce(null),
      },
    };
    expect(await promoteNextWaitlisted(txEmpty, 'e1', 'Fika')).toBeNull();

    // findFirst fallback when findMany is absent returns null if none.
    const txEmptyFirst = {
      eventAttendee: {
        findFirst: vi.fn().mockResolvedValueOnce(null),
      },
    };
    expect(await promoteNextWaitlisted(txEmptyFirst, 'e1', 'Fika')).toBeNull();
  });

  it('VULN-007: rejects event image uploads for ineligible hosts and purges local uploads on erasure', async () => {
    const token = loginAs('u1');
    prismaMock.user.findUnique.mockResolvedValueOnce({
      email: 'u1@example.test',
      isVerified: false,
      canHostOverride: false,
      isDemo: false,
      deletedAt: null,
    });
    const denied = await request(app)
      .post('/api/v1/uploads/image?kind=event')
      .set(authHeader(token))
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('not-even-reached'));
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('HOST_REQUIRED');

    // Verified hosts pass the host check and proceed to image validation.
    prismaMock.user.findUnique.mockResolvedValueOnce({
      email: 'host@example.test',
      isVerified: true,
      canHostOverride: false,
      isDemo: false,
      deletedAt: null,
    });
    const allowedToValidate = await request(app)
      .post('/api/v1/uploads/image?kind=event')
      .set(authHeader(token))
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('invalid-bytes'));
    expect(allowedToValidate.status).toBe(400);
    expect(allowedToValidate.body.code).toBe('UNSUPPORTED_IMAGE_TYPE');

    // Local upload deletion helper deletes matching files and ignores non-local / missing paths.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tills-upload-del-'));
    vi.stubEnv('UPLOAD_DIR', tmpDir);
    const uuid = '12345678-1234-1234-1234-1234567890ab.webp';
    const filePath = path.join(tmpDir, 'avatar', uuid);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, Buffer.from('webp-bytes'));

    await deleteLocalUploadByUrl(null);
    await deleteLocalUploadByUrl('https://images.unsplash.com/photo-1');
    await deleteLocalUploadByUrl(`https://api.tillsamanas.se/uploads/avatar/${uuid}`);
    await expect(fs.access(filePath)).rejects.toThrow();
    // Deleting again safely ignores ENOENT.
    await expect(
      deleteLocalUploadByUrl(`/uploads/avatar/${uuid}`)
    ).resolves.toBeUndefined();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('VULN-008: prevents hidden/blocked event and blocked/private profile existence oracles in reports', async () => {
    const token = loginAs('u1');
    prismaMock.report.count.mockResolvedValue(0);

    // Blocked by target profile -> 404.
    prismaMock.user.findUnique.mockResolvedValueOnce(user({ id: 'u2', isPrivateMode: false }));
    prismaMock.block.findFirst.mockResolvedValueOnce({ id: 'b1' });
    expect(
      (
        await request(app)
          .post('/api/v1/reports')
          .set(authHeader(token))
          .send({ targetType: 'PROFILE', targetId: 'u2', reason })
      ).status
    ).toBe(404);

    // Private profile with no shared conversation -> 404.
    prismaMock.user.findUnique.mockResolvedValueOnce(user({ id: 'u2', isPrivateMode: true }));
    prismaMock.block.findFirst.mockResolvedValueOnce(null);
    prismaMock.chatConversation.findFirst.mockResolvedValueOnce(null);
    expect(
      (
        await request(app)
          .post('/api/v1/reports')
          .set(authHeader(token))
          .send({ targetType: 'PROFILE', targetId: 'u2', reason })
      ).status
    ).toBe(404);

    // Private profile WITH a shared conversation is still reportable (201).
    prismaMock.user.findUnique.mockResolvedValueOnce(user({ id: 'u2', isPrivateMode: true }));
    prismaMock.block.findFirst.mockResolvedValueOnce(null);
    prismaMock.chatConversation.findFirst.mockResolvedValueOnce({ id: 'conv-1' });
    prismaMock.report.create.mockResolvedValueOnce({ id: 'r-priv', status: 'PENDING', createdAt: new Date() });
    expect(
      (
        await request(app)
          .post('/api/v1/reports')
          .set(authHeader(token))
          .send({ targetType: 'PROFILE', targetId: 'u2', reason })
      ).status
    ).toBe(201);

    // Hidden event -> 404.
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ id: 'e-hid', hiddenAt: new Date() }));
    expect(
      (
        await request(app)
          .post('/api/v1/reports')
          .set(authHeader(token))
          .send({ targetType: 'EVENT', targetId: 'e-hid', reason })
      ).status
    ).toBe(404);

    // Event hosted by a blocked pair -> 404.
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ id: 'e-blk', hostId: 'u2' }));
    prismaMock.block.findFirst.mockResolvedValueOnce({ id: 'b-host' });
    expect(
      (
        await request(app)
          .post('/api/v1/reports')
          .set(authHeader(token))
          .send({ targetType: 'EVENT', targetId: 'e-blk', reason })
      ).status
    ).toBe(404);
  });

  it('VULN-009: sets frame-ancestors none on email preference pages', async () => {
    const res = await request(app).get('/api/v1/email/preferences');
    expect(res.status).toBe(404);
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});
