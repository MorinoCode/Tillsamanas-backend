import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { NOW, conversation, event, invite } from '../controllers/support/fixtures';
import { authHeader, loginAs } from '../controllers/support/http';
import { signCalendarFeedToken } from '../../src/modules/events/events.feeds';

describe('keyset pagination & Redis block filtering across secondary modules', () => {
  it('paginates chat conversations with keyset cursor and rejects bad cursors', async () => {
    const token = loginAs('u1');
    expect(
      (await request(app).get('/api/v1/chat/conversations?cursor=bad').set(authHeader(token))).status
    ).toBe(400);

    const t1 = new Date('2026-12-06T12:00:00.000Z');
    const t2 = new Date('2026-12-06T11:00:00.000Z');
    prismaMock.chatConversation.findMany.mockResolvedValueOnce([
      conversation({ id: 'c1', updatedAt: t1 }),
      conversation({ id: 'c2', updatedAt: t2 }),
    ]);
    prismaMock.message.groupBy.mockResolvedValueOnce([]);
    prismaMock.block.findMany.mockResolvedValueOnce([]);

    const first = await request(app)
      .get('/api/v1/chat/conversations?limit=1')
      .set(authHeader(token));
    expect(first.status).toBe(200);
    expect(first.body.pagination).toEqual({
      limit: 1,
      hasMore: true,
      nextCursor: `${t1.toISOString()}|c1`,
    });

    prismaMock.chatConversation.findMany.mockResolvedValueOnce([]);
    const second = await request(app)
      .get(`/api/v1/chat/conversations?limit=1&cursor=${encodeURIComponent(first.body.pagination.nextCursor)}`)
      .set(authHeader(token));
    expect(second.status).toBe(200);
    expect(second.body.pagination).toEqual({ limit: 1, hasMore: false, nextCursor: null });
  });

  it('paginates notifications with keyset cursor and rejects bad cursors', async () => {
    const token = loginAs('u1');
    expect(
      (await request(app).get('/api/v1/notifications?cursor=bad').set(authHeader(token))).status
    ).toBe(400);

    prismaMock.notification.findMany.mockResolvedValueOnce([
      { id: 'n1', type: 'MESSAGE', data: '{}', readAt: null, createdAt: NOW },
      { id: 'n2', type: 'MESSAGE', data: '{}', readAt: null, createdAt: NOW },
    ]);
    prismaMock.notification.count.mockResolvedValueOnce(2);

    const first = await request(app)
      .get('/api/v1/notifications?limit=1')
      .set(authHeader(token));
    expect(first.status).toBe(200);
    expect(first.body.pagination).toEqual({
      limit: 1,
      hasMore: true,
      nextCursor: `${NOW.toISOString()}|n1`,
    });

    prismaMock.notification.findMany.mockResolvedValueOnce([]);
    prismaMock.notification.count.mockResolvedValueOnce(2);
    const second = await request(app)
      .get(`/api/v1/notifications?limit=1&cursor=${encodeURIComponent(first.body.pagination.nextCursor)}`)
      .set(authHeader(token));
    expect(second.status).toBe(200);
    expect(second.body.pagination.hasMore).toBe(false);
  });

  it('paginates received and sent invites with keyset cursor and rejects bad cursors', async () => {
    const token = loginAs('u1');
    expect(
      (await request(app).get('/api/v1/invites?cursor=invalid').set(authHeader(token))).status
    ).toBe(400);

    prismaMock.invite.findMany.mockResolvedValueOnce([
      invite({ id: 'i1', createdAt: NOW }),
      invite({ id: 'i2', createdAt: NOW }),
    ]);
    const first = await request(app)
      .get('/api/v1/invites?type=received&limit=1')
      .set(authHeader(token));
    expect(first.status).toBe(200);
    expect(first.body.pagination).toEqual({
      limit: 1,
      hasMore: true,
      nextCursor: `${NOW.toISOString()}|i1`,
    });

    prismaMock.invite.findMany.mockResolvedValueOnce([]);
    const receivedNext = await request(app)
      .get(`/api/v1/invites?type=received&limit=1&cursor=${encodeURIComponent(first.body.pagination.nextCursor)}`)
      .set(authHeader(token));
    expect(receivedNext.status).toBe(200);
    expect(receivedNext.body.pagination.hasMore).toBe(false);

    prismaMock.invite.findMany.mockResolvedValueOnce([]);
    const second = await request(app)
      .get(`/api/v1/invites?type=sent&limit=1&cursor=${encodeURIComponent(first.body.pagination.nextCursor)}`)
      .set(authHeader(token));
    expect(second.status).toBe(200);
    expect(second.body.pagination.hasMore).toBe(false);
  });

  it('paginates bookmarks and following lists and excludes blocked hosts via Redis block set', async () => {
    const token = loginAs('u1');
    expect(
      (await request(app).get('/api/v1/events/bookmarks?cursor=bad').set(authHeader(token))).status
    ).toBe(400);
    expect(
      (await request(app).get('/api/v1/users/me/following?cursor=bad').set(authHeader(token))).status
    ).toBe(400);

    prismaMock.block.findMany.mockResolvedValueOnce([{ blockerId: 'u1', blockedId: 'blocked-host' }]);
    prismaMock.eventBookmark.findMany.mockResolvedValueOnce([
      {
        eventId: 'e1',
        createdAt: NOW,
        event: event({ id: 'e1', _count: { attendees: 1 }, attendees: [] }),
      },
      {
        eventId: 'e2',
        createdAt: NOW,
        event: event({ id: 'e2', _count: { attendees: 0 }, attendees: [] }),
      },
    ]);
    const bmFirst = await request(app)
      .get('/api/v1/events/bookmarks?limit=1')
      .set(authHeader(token));
    expect(bmFirst.status).toBe(200);
    expect(bmFirst.body.pagination).toEqual({
      limit: 1,
      hasMore: true,
      nextCursor: `${NOW.toISOString()}|e1`,
    });

    prismaMock.eventBookmark.findMany.mockResolvedValueOnce([]);
    const bmSecond = await request(app)
      .get(`/api/v1/events/bookmarks?limit=1&cursor=${encodeURIComponent(bmFirst.body.pagination.nextCursor)}`)
      .set(authHeader(token));
    expect(bmSecond.status).toBe(200);
    expect(bmSecond.body.pagination.hasMore).toBe(false);

    prismaMock.block.findMany.mockResolvedValueOnce([{ blockerId: 'u1', blockedId: 'blocked-host' }]);
    prismaMock.hostFollow.findMany.mockResolvedValueOnce([
      {
        hostId: 'h1',
        createdAt: NOW,
        host: { id: 'h1', name: 'Host 1', city: 'Stockholm', avatarUrl: '/a.png', isVerified: true },
      },
      {
        hostId: 'h2',
        createdAt: NOW,
        host: { id: 'h2', name: 'Host 2', city: 'Stockholm', avatarUrl: '/b.png', isVerified: true },
      },
    ]);
    const fFirst = await request(app)
      .get('/api/v1/users/me/following?limit=1')
      .set(authHeader(token));
    expect(fFirst.status).toBe(200);
    expect(fFirst.body.pagination).toEqual({
      limit: 1,
      hasMore: true,
      nextCursor: `${NOW.toISOString()}|h1`,
    });

    prismaMock.hostFollow.findMany.mockResolvedValueOnce([]);
    const fSecond = await request(app)
      .get(`/api/v1/users/me/following?limit=1&cursor=${encodeURIComponent(fFirst.body.pagination.nextCursor)}`)
      .set(authHeader(token));
    expect(fSecond.status).toBe(200);
    expect(fSecond.body.pagination.hasMore).toBe(false);

    // My events & personal calendar feed apply Redis-cached blocked host exclusion.
    prismaMock.block.findMany.mockResolvedValueOnce([{ blockerId: 'u1', blockedId: 'blocked-host' }]);
    prismaMock.event.findMany.mockResolvedValueOnce([]);
    expect((await request(app).get('/api/v1/events/mine?tab=going').set(authHeader(token))).status).toBe(200);
    expect(prismaMock.event.findMany.mock.calls.at(-1)![0].where.AND).toContainEqual({
      hostId: { notIn: ['blocked-host'] },
    });

    prismaMock.user.findUnique.mockResolvedValueOnce({
      deletedAt: null,
      suspendedAt: null,
      suspendedUntil: null,
    });
    prismaMock.block.findMany.mockResolvedValueOnce([{ blockerId: 'u1', blockedId: 'blocked-host' }]);
    prismaMock.event.findMany.mockResolvedValueOnce([]);
    const calToken = signCalendarFeedToken('u1');
    const calRes = await request(app).get(`/api/v1/events/my-calendar.ics?token=${encodeURIComponent(calToken)}`);
    expect(calRes.status).toBe(200);
    expect(prismaMock.event.findMany.mock.calls.at(-1)![0].where.hostId).toEqual({
      notIn: ['blocked-host'],
    });
  });
});
