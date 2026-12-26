import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, ioMock } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { user } from '../controllers/support/fixtures';
import { authHeader, loginAs } from '../controllers/support/http';
import { userRoutes } from '../../src/modules/users/users.routes';
import { securityLimiter } from '../../src/middlewares/rateLimit';

describe('account erasure and deactivate protection', () => {
  it('removes email-change, device, push, bookmark, follow and event-chat rows', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ password: 'hash:correct', email: 'u1@example.test' })
    );
    prismaMock.event.findMany.mockResolvedValue([]);
    prismaMock.invite.findMany.mockResolvedValue([]);
    prismaMock.hostReviewRequest.findMany.mockResolvedValue([]);
    prismaMock.report.findMany.mockResolvedValue([]);
    prismaMock.moderationAppeal.findMany.mockResolvedValue([]);
    prismaMock.notification.findMany.mockResolvedValue([]);
    for (const model of [
      'emailChangeRequest',
      'knownDevice',
      'pushSubscription',
      'eventBookmark',
      'hostFollow',
      'eventChatMessage',
    ]) {
      prismaMock[model].deleteMany.mockResolvedValue({ count: 1 });
    }

    const res = await request(app)
      .delete('/api/v1/users/me')
      .set(authHeader(token))
      .send({ password: 'correct' });

    expect(res.status).toBe(200);
    expect(ioMock.disconnectSessionSockets).toHaveBeenCalledWith(ioMock.io, 'u1', {});
    const rawSql = prismaMock.$queryRaw.mock.calls
      .map((call: unknown[]) => (Array.isArray(call[0]) ? call[0].join('?') : String(call[0])))
      .join('\n');
    expect(rawSql).toContain('pg_advisory_xact_lock');
    expect(rawSql).toContain('hashtext(?))::text AS locked');
    expect(rawSql).toContain('FOR UPDATE');
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { to: { equals: 'u1@example.test', mode: 'insensitive' } },
          { userId: 'u1' },
        ],
      },
    });
    for (const model of ['emailChangeRequest', 'knownDevice', 'pushSubscription', 'eventBookmark']) {
      expect(prismaMock[model].deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    }
    expect(prismaMock.eventChatMessage.deleteMany).toHaveBeenCalledWith({
      where: { senderId: 'u1' },
    });
  });

  it('deletes queued mail for a legacy mixed-case address case-insensitively', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ password: 'hash:correct', email: 'Legacy.Member@Example.Test' })
    );
    prismaMock.event.findMany.mockResolvedValue([]);
    prismaMock.invite.findMany.mockResolvedValue([]);
    prismaMock.hostReviewRequest.findMany.mockResolvedValue([]);
    prismaMock.report.findMany.mockResolvedValue([]);
    prismaMock.moderationAppeal.findMany.mockResolvedValue([]);
    prismaMock.notification.findMany.mockResolvedValue([]);

    const res = await request(app)
      .delete('/api/v1/users/me')
      .set(authHeader(token))
      .send({ password: 'correct' });

    expect(res.status).toBe(200);
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { to: { equals: 'Legacy.Member@Example.Test', mode: 'insensitive' } },
          { userId: 'u1' },
        ],
      },
    });
    expect(prismaMock.emailSuppression.deleteMany).toHaveBeenCalledWith({
      where: { email: { equals: 'Legacy.Member@Example.Test', mode: 'insensitive' } },
    });
  });

  it('removes owner mail by userId when the erased account has no address', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ password: 'hash:correct', email: null })
    );
    prismaMock.event.findMany.mockResolvedValue([]);
    prismaMock.invite.findMany.mockResolvedValue([]);
    prismaMock.hostReviewRequest.findMany.mockResolvedValue([]);
    prismaMock.report.findMany.mockResolvedValue([]);
    prismaMock.moderationAppeal.findMany.mockResolvedValue([]);
    prismaMock.notification.findMany.mockResolvedValue([]);

    const res = await request(app)
      .delete('/api/v1/users/me')
      .set(authHeader(token))
      .send({ password: 'correct' });

    expect(res.status).toBe(200);
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ userId: 'u1' }] },
    });
  });

  it('skips socket teardown when no socket server is attached', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ password: 'hash:correct', email: 'u1@example.test' })
    );
    prismaMock.event.findMany.mockResolvedValue([]);
    prismaMock.invite.findMany.mockResolvedValue([]);
    prismaMock.hostReviewRequest.findMany.mockResolvedValue([]);
    prismaMock.report.findMany.mockResolvedValue([]);
    prismaMock.moderationAppeal.findMany.mockResolvedValue([]);
    prismaMock.notification.findMany.mockResolvedValue([]);
    const original = ioMock.io;
    (ioMock as { io: typeof ioMock.io | null }).io = null;
    try {
      const res = await request(app)
        .delete('/api/v1/users/me')
        .set(authHeader(token))
        .send({ password: 'correct' });
      expect(res.status).toBe(200);
      expect(ioMock.disconnectSessionSockets).not.toHaveBeenCalled();
    } finally {
      (ioMock as { io: typeof ioMock.io }).io = original;
    }
  });

  it('attaches the per-user security limiter to DELETE /me', () => {
    const stack = (
      userRoutes as unknown as {
        stack: Array<{
          route?: {
            path: string;
            methods: Record<string, boolean>;
            stack: Array<{ handle: unknown }>;
          };
        }>;
      }
    ).stack;
    const layer = stack.find(
      (entry) => entry.route?.path === '/me' && entry.route.methods.delete
    );
    expect(layer?.route?.stack.map((entry) => entry.handle)).toContain(securityLimiter);
  });
});
