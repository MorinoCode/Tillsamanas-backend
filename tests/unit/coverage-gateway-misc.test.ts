import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, resetPrisma } from '../controllers/support/prisma';

const boundary = vi.hoisted(() => ({
  servers: [] as any[],
  hasActiveSession: vi.fn(),
  recordSocketAuthFailure: vi.fn(),
  recordSocketDisconnect: vi.fn(),
}));

vi.mock('socket.io', () => ({
  Server: class {
    handlers: Record<string, (...args: any[]) => any> = {};
    middleware: ((socket: any, next: () => void) => void) | undefined;
    constructor() {
      boundary.servers.push(this);
    }
    use(fn: (socket: any, next: () => void) => void) {
      this.middleware = fn;
    }
    on(event: string, fn: (...args: any[]) => any) {
      this.handlers[event] = fn;
    }
    adapter() {}
    to() {
      return { emit: vi.fn() };
    }
  },
}));

vi.mock('../../src/db/prisma', () => ({ prisma: prismaMock }));
vi.mock('../../src/middlewares/auth', () => ({
  hasActiveSession: boundary.hasActiveSession,
  batchCheckActiveSessions: vi.fn().mockResolvedValue(new Set()),
}));
vi.mock('../../src/middlewares/metrics', () => ({
  recordSocketAuthFailure: boundary.recordSocketAuthFailure,
  recordSocketDisconnect: boundary.recordSocketDisconnect,
}));

import { initSocketIO } from '../../src/modules/chat/chat.gateway';
import { analyticsMethods } from '../../src/modules/moderation/moderation.analytics.controller';
import { UploadsController, storeUploadedImage } from '../../src/modules/uploads/uploads.controller';
import { MAX_UPLOAD_BYTES } from '../../src/services/imageUpload';

function makeRes() {
  const res: any = { statusCode: 200, body: null, headers: {} as Record<string, string> };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  res.send = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  res.set = (headers: Record<string, string>) => {
    Object.assign(res.headers, headers);
    return res;
  };
  res.setHeader = (name: string, value: string) => {
    res.headers[name.toLowerCase()] = value;
  };
  return res;
}

function fakeSocket(data: Record<string, unknown> = { userId: 'u-gw-1', sessionId: 's-1' }) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  const rooms = new Set<string>();
  return {
    data,
    handshake: { auth: {}, headers: {} },
    rooms,
    emit: vi.fn(),
    join: vi.fn((room: string) => rooms.add(room)),
    leave: vi.fn((room: string) => rooms.delete(room)),
    on: vi.fn((event: string, handler: (...args: any[]) => any) => {
      handlers[event] = handler;
    }),
    to: vi.fn(() => ({ emit: vi.fn() })),
    disconnect: vi.fn(),
    handlers,
  };
}

describe('Gateway, Uploads, and Moderation Analytics coverage', () => {
  beforeEach(() => {
    resetPrisma();
    vi.clearAllMocks();
    boundary.hasActiveSession.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('chat.gateway join_event_chat & leave_event_chat', () => {
    it('covers validation, session revocation, missing/hidden, host join, blocked, unapproved, approved, rate limit, error, and leave', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await initSocketIO({} as any, ['http://web.test']);
      const server = boundary.servers[boundary.servers.length - 1];

      const sock = fakeSocket({ userId: 'u-ev-chat', sessionId: 's1' });
      server.handlers.connection(sock);

      // Invalid eventId (non-string, empty, too long, missing ack)
      const ack = vi.fn();
      await sock.handlers.join_event_chat(123 as any, ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: false, error: 'not_a_member' });
      await sock.handlers.join_event_chat('   ', undefined);
      await sock.handlers.join_event_chat('x'.repeat(101), ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: false, error: 'not_a_member' });

      // Socket with no userId
      const anonSock = fakeSocket({ userId: '', sessionId: 's0' });
      server.handlers.connection(anonSock);
      await anonSock.handlers.join_event_chat('ev1', ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: false, error: 'not_a_member' });

      // Session revoked
      boundary.hasActiveSession.mockResolvedValueOnce(false);
      await sock.handlers.join_event_chat('ev1', ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: false, error: 'session_revoked' });
      expect(sock.disconnect).toHaveBeenCalledWith(true);

      // Event missing or hidden
      prismaMock.event.findUnique.mockResolvedValueOnce(null);
      await sock.handlers.join_event_chat('ev1', ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: false, error: 'not_found' });

      prismaMock.event.findUnique.mockResolvedValueOnce({ hostId: 'h1', hiddenAt: new Date() });
      await sock.handlers.join_event_chat('ev1', ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: false, error: 'not_found' });

      // Host joins directly
      prismaMock.event.findUnique.mockResolvedValueOnce({ hostId: 'u-ev-chat', hiddenAt: null });
      await sock.handlers.join_event_chat('ev-host', ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: true });
      expect(sock.join).toHaveBeenCalledWith('event_chat_ev-host');

      // Non-host blocked with host
      prismaMock.event.findUnique.mockResolvedValueOnce({ hostId: 'h1', hiddenAt: null });
      prismaMock.block.findFirst.mockResolvedValueOnce({ id: 'b1' });
      await sock.handlers.join_event_chat('ev-blk', ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: false, error: 'not_a_member' });

      // Non-host not approved (missing / pending)
      prismaMock.event.findUnique.mockResolvedValueOnce({ hostId: 'h1', hiddenAt: null });
      prismaMock.block.findFirst.mockResolvedValueOnce(null);
      prismaMock.eventAttendee.findUnique.mockResolvedValueOnce(null);
      await sock.handlers.join_event_chat('ev-no', ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: false, error: 'not_a_member' });

      prismaMock.event.findUnique.mockResolvedValueOnce({ hostId: 'h1', hiddenAt: null });
      prismaMock.block.findFirst.mockResolvedValueOnce(null);
      prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ status: 'PENDING' });
      await sock.handlers.join_event_chat('ev-pend', ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: false, error: 'not_a_member' });

      // Non-host approved -> joins
      prismaMock.event.findUnique.mockResolvedValueOnce({ hostId: 'h1', hiddenAt: null });
      prismaMock.block.findFirst.mockResolvedValueOnce(null);
      prismaMock.eventAttendee.findUnique.mockResolvedValueOnce({ status: 'APPROVED' });
      await sock.handlers.join_event_chat('ev-ok', ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: true });
      expect(sock.join).toHaveBeenCalledWith('event_chat_ev-ok');

      // Server error path
      prismaMock.event.findUnique.mockRejectedValueOnce(new Error('boom'));
      await sock.handlers.join_event_chat('ev-err', ack);
      expect(ack).toHaveBeenLastCalledWith({ ok: false, error: 'server_error' });
      expect(errSpy).toHaveBeenCalled();

      // Exhaust per-member join rate limit (60 per minute)
      const rlSock = fakeSocket({ userId: 'u-ev-rl', sessionId: 's-rl' });
      server.handlers.connection(rlSock);
      prismaMock.event.findUnique.mockResolvedValue({ hostId: 'u-ev-rl', hiddenAt: null });
      const rlAck = vi.fn();
      for (let i = 0; i < 65; i += 1) {
        await rlSock.handlers.join_event_chat(`ev-${i}`, rlAck);
      }
      expect(rlAck).toHaveBeenCalledWith({ ok: false, error: 'rate_limited' });

      // leave_event_chat (empty and valid)
      sock.handlers.leave_event_chat('');
      expect(sock.leave).not.toHaveBeenCalled();
      sock.handlers.leave_event_chat('ev-ok');
      expect(sock.leave).toHaveBeenCalledWith('event_chat_ev-ok');
    });
  });

  describe('uploads.controller', () => {
    it('covers empty/non-buffer, oversized, unsupported mime, sharp failure, default kind, invalid kind, and missing file', async () => {
      // Non-buffer body -> 400 EMPTY_UPLOAD
      let res = makeRes();
      await storeUploadedImage({ body: 'not-a-buffer' } as any, res, 'event');
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe('EMPTY_UPLOAD');

      // Oversized -> 413 UPLOAD_TOO_LARGE
      res = makeRes();
      await storeUploadedImage({ body: Buffer.alloc(MAX_UPLOAD_BYTES + 1) } as any, res, 'event');
      expect(res.statusCode).toBe(413);
      expect(res.body.code).toBe('UPLOAD_TOO_LARGE');

      // Unsupported mime -> 400 UNSUPPORTED_IMAGE_TYPE
      res = makeRes();
      await storeUploadedImage({ body: Buffer.alloc(32, 0x00) } as any, res, 'event');
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe('UNSUPPORTED_IMAGE_TYPE');

      // Corrupt JPEG header -> sharp fails -> 400 INVALID_IMAGE
      const corruptJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      res = makeRes();
      await storeUploadedImage({ body: corruptJpeg } as any, res, 'event');
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe('INVALID_IMAGE');

      // uploadImage with non-string query.kind defaults to 'event' and succeeds with real PNG
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kibaki-up-'));
      vi.stubEnv('UPLOAD_DIR', tmpDir);
      try {
        const png = await sharp({
          create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } },
        })
          .png()
          .toBuffer();
        res = makeRes();
        await UploadsController.uploadImage({ query: {}, body: png } as any, res);
        expect(res.statusCode).toBe(201);
        expect(res.body.data.path).toMatch(/^\/uploads\/event\//);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }

      // serveUploadedImage invalid kind / filename -> 404
      res = makeRes();
      await UploadsController.serveUploadedImage(
        { params: { kind: 'invalid', filename: 'not-a-uuid.webp' } } as any,
        res
      );
      expect(res.statusCode).toBe(404);

      // serveUploadedImage valid filename but file does not exist -> 404
      res = makeRes();
      await UploadsController.serveUploadedImage(
        {
          params: {
            kind: 'avatar',
            filename: '11111111-2222-3333-4444-555555555555.webp',
          },
        } as any,
        res
      );
      expect(res.statusCode).toBe(404);
    });
  });

  describe('moderation.analytics.controller', () => {
    it('covers out-of-range signup, blank event city, city only in events, empty capped/recent/resolved (0% fallbacks), and catch', async () => {
      const next = vi.fn();

      // Empty metrics + out-of-range signup + event with blank city + event in city not in usersByCity
      prismaMock.user.findMany.mockResolvedValueOnce([
        { createdAt: new Date('2020-01-01T00:00:00.000Z') }, // outside 8-week buckets
      ]);
      prismaMock.user.groupBy.mockResolvedValueOnce([]);
      prismaMock.event.findMany
        .mockResolvedValueOnce([
          { city: '', spotsLeft: null, _count: { attendees: 0 } },
          { city: 'Uppsala', spotsLeft: null, _count: { attendees: 0 } },
        ])
        .mockResolvedValueOnce([]); // recentEvents empty -> cancellationRatePercent = 0
      prismaMock.report.count.mockResolvedValueOnce(0);
      prismaMock.report.findMany.mockResolvedValueOnce([]); // resolvedReports empty -> avgResponseHours = 0

      const res = makeRes();
      await analyticsMethods.analytics({} as any, res, next);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.topCities).toEqual([{ city: 'Uppsala', members: 0, upcomingEvents: 1 }]);
      expect(res.body.data.events.avgFillRatePercent).toBe(0);
      expect(res.body.data.events.cancellationRatePercent).toBe(0);
      expect(res.body.data.reports.avgResponseHours).toBe(0);

      // Error path -> next(err)
      const err = new Error('analytics err');
      prismaMock.user.findMany.mockRejectedValueOnce(err);
      await analyticsMethods.analytics({} as any, makeRes(), next);
      expect(next).toHaveBeenCalledWith(err);
    });
  });
});
