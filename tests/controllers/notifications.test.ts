import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW } from './support/fixtures';
import { authHeader, loginAs } from './support/http';

describe('notifications', () => {
  it('lists parsed notifications with an unread count and no-store', async () => {
    const token = loginAs();
    prismaMock.notification.findMany.mockResolvedValue([
      {
        id: 'n1',
        type: 'MESSAGE',
        data: '{"conversationId":"c1"}',
        readAt: null,
        createdAt: NOW,
      },
      {
        id: 'n2',
        type: 'BROKEN',
        data: 'not-json',
        readAt: NOW,
        createdAt: NOW,
      },
    ]);
    prismaMock.notification.count.mockResolvedValue(1);

    const res = await request(app).get('/api/v1/notifications').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.unreadCount).toBe(1);
    expect(res.body.data[0].data).toEqual({ conversationId: 'c1' });
    expect(res.body.data[1].data).toEqual({});
    expect(res.body.data[1].readAt).toBe(NOW.toISOString());
  });

  it('marks one notification read, hiding another member’s row as 404', async () => {
    const token = loginAs();
    prismaMock.notification.updateMany.mockResolvedValueOnce({ count: 0 });
    const missing = await request(app)
      .patch('/api/v1/notifications/n1/read')
      .set(authHeader(token));
    expect(missing.status).toBe(404);

    prismaMock.notification.updateMany.mockResolvedValueOnce({ count: 1 });
    const ok = await request(app)
      .patch('/api/v1/notifications/n1/read')
      .set(authHeader(token));
    expect(ok.status).toBe(200);
    expect(prismaMock.notification.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'n1', userId: 'u1' },
      data: { readAt: expect.any(Date) },
    });
  });

  it('marks all unread notifications read', async () => {
    const token = loginAs();
    const res = await request(app)
      .post('/api/v1/notifications/read-all')
      .set(authHeader(token));
    expect(res.status).toBe(200);
    expect(prismaMock.notification.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', readAt: null },
      data: { readAt: expect.any(Date) },
    });
  });

  it('returns 401 without a bearer token for list, one read and read-all', async () => {
    expect((await request(app).get('/api/v1/notifications')).status).toBe(401);
    expect(
      (await request(app).patch('/api/v1/notifications/n1/read')).status
    ).toBe(401);
    expect(
      (await request(app).post('/api/v1/notifications/read-all')).status
    ).toBe(401);
  });

  it('maps notification store failures to 500', async () => {
    const token = loginAs();
    prismaMock.notification.findMany.mockRejectedValueOnce(new Error('db down'));
    expect((await request(app).get('/api/v1/notifications').set(authHeader(token))).status).toBe(500);
    prismaMock.notification.updateMany.mockRejectedValueOnce(new Error('db down'));
    expect((await request(app).patch('/api/v1/notifications/n1/read').set(authHeader(token))).status).toBe(500);
    prismaMock.notification.updateMany.mockRejectedValueOnce(new Error('db down'));
    expect((await request(app).post('/api/v1/notifications/read-all').set(authHeader(token))).status).toBe(500);
  });
});
