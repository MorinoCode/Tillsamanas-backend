import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, user } from './support/fixtures';
import { authHeader, loginAs } from './support/http';

/**
 * Branch cases for the users controller: malformed stored JSON, string-typed
 * profile fields, discovery pagination with a missing row, a password-less
 * legacy row and a host-review alert with no email or note.
 */
describe('users branch behaviour', () => {
  it('treats non-array stored photos as empty and persists string lists verbatim', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ photos: '{"broken":true}', _count: { eventRsvps: 0 } })
    );
    const me = await request(app).get('/api/v1/users/me').set(authHeader(token));
    expect(me.status).toBe(200);
    expect(me.body.data.photos).toEqual([]);

    prismaMock.user.update.mockResolvedValue(
      user({ interests: 'fika,music', languages: 'FA,SV', _count: { eventRsvps: 0 } })
    );
    const res = await request(app)
      .put('/api/v1/users/me')
      .set(authHeader(token))
      .send({ interests: 'fika,music', languages: 'FA,SV' });

    expect(res.status).toBe(200);
    expect(prismaMock.user.update.mock.calls[0][0].data).toMatchObject({
      interests: 'fika,music',
      languages: 'FA,SV',
    });
  });

  it('returns an empty discovery page without a random offset', async () => {
    const token = loginAs();
    prismaMock.user.count.mockResolvedValue(0);
    prismaMock.user.findMany.mockResolvedValue([]);

    const res = await request(app)
      .get('/api/v1/users/random')
      .set(authHeader(token));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(prismaMock.user.findMany.mock.calls[0][0].skip).toBe(0);
  });

  it('reports hasMore with nextCursor while filtering blocked members', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce({
      latitude: 59.3293,
      longitude: 18.0686,
      email: 'u1@example.com',
    });
    prismaMock.block.findMany.mockResolvedValueOnce([{ blockerId: 'u1', blockedId: 'u3' }]);
    prismaMock.user.findMany.mockResolvedValueOnce([
      user({
        id: 'u2',
        city: 'Stockholm',
        isVerified: true,
        photos: '[]',
        languages: 'FA',
        interests: 'fika',
        updatedAt: new Date('2026-12-29T12:00:00Z'),
      }),
      user({
        id: 'u3',
        city: 'Stockholm',
        isVerified: true,
        photos: '[]',
        languages: 'FA',
        interests: 'fika',
        updatedAt: new Date('2026-12-29T11:00:00Z'),
      }),
      user({
        id: 'u4',
        city: 'Stockholm',
        isVerified: false,
        photos: '[]',
        languages: 'SV',
        interests: 'fika',
        updatedAt: new Date('2026-12-29T10:00:00Z'),
      }),
      user({
        id: 'u5',
        city: 'Södertälje',
        isVerified: false,
        photos: '[]',
        languages: 'EN',
        interests: 'fika',
        updatedAt: new Date('2026-12-29T09:00:00Z'),
      }),
    ]);
    prismaMock.eventAttendee.groupBy.mockResolvedValueOnce([]);

    const page = await request(app)
      .get('/api/v1/users/nearby?lat=59.3&lng=18.1&limit=2')
      .set(authHeader(token));

    expect(page.status).toBe(200);
    expect(page.body.hasMore).toBe(true);
    expect(page.body.nextCursor).toEqual(expect.any(String));
    expect(page.body.count).toBe(2);
    expect(page.body.data.map((r: any) => r.id)).toEqual(['u2', 'u4']);

    prismaMock.user.findUnique.mockResolvedValueOnce({
      latitude: 59.3293,
      longitude: 18.0686,
      email: 'u1@example.com',
    });
    prismaMock.block.findMany.mockResolvedValueOnce([]);
    prismaMock.user.findMany.mockResolvedValueOnce([]);
    const empty = await request(app)
      .get('/api/v1/users/nearby?lat=59.3&lng=18.1&limit=2')
      .set(authHeader(token));
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual([]);
    expect(empty.body.nextCursor).toBeNull();
  });

  it('rejects account deletion when a legacy row has no password hash', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user({ password: null }));

    const res = await request(app)
      .delete('/api/v1/users/me')
      .set(authHeader(token))
      .send({ password: 'anything' });

    expect(res.status).toBe(403);
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('queues a host-review alert that names the missing email and omits an empty note', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ isVerified: false, canHostOverride: false, email: null })
    );
    prismaMock.hostReviewRequest.findFirst.mockResolvedValue(null);
    prismaMock.hostReviewRequest.count.mockResolvedValue(0);
    prismaMock.hostReviewRequest.create.mockResolvedValue({
      id: 'h9',
      status: 'PENDING',
      createdAt: NOW,
    });

    const res = await request(app)
      .post('/api/v1/users/me/host-review')
      .set(authHeader(token))
      .send({});

    expect(res.status).toBe(202);
    const queued = JSON.stringify(prismaMock.emailOutbox.createMany.mock.calls[0][0]);
    expect(queued).toContain('no email on file');
    expect(queued).not.toContain('Note:');
  });
});
