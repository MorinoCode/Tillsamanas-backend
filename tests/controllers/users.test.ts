import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app, bcryptMock, config } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, user, event, session } from './support/fixtures';
import { authHeader, loginAs } from './support/http';
import { sendMail } from '../../src/services/mailer';
import { accountDeletedEmail } from '../../src/services/emailTemplates';
import { UsersController } from '../../src/modules/users/users.controller';
import { invokeController } from './support/invoke';
import { authCounters } from '../../src/services/authMetrics';

describe('users', () => {
  it('returns the current profile with parsed fields and joined count', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ photos: '["a.png"]', languages: 'FA,SV', interests: 'fika,music', _count: { eventRsvps: 2 } })
    );
    const res = await request(app).get('/api/v1/users/me').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.photos).toEqual(['a.png']);
    expect(res.body.data.languages).toEqual(['FA', 'SV']);
    expect(res.body.data.eventsJoinedCount).toBe(2);
    expect(res.body.data.password).toBeUndefined();
    expect(res.body.data.canHostExclusive).toBe(false);

    // The capability the create form reads follows the account's email domain.
    prismaMock.user.findUnique.mockResolvedValue(
      user({ email: 'team@tillsamanas.se', _count: { eventRsvps: 0 } })
    );
    const official = await request(app).get('/api/v1/users/me').set(authHeader(token));
    expect(official.status).toBe(200);
    expect(official.body.data.canHostExclusive).toBe(true);
  });

  it('returns 404 when the current user row disappeared', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(null);
    const res = await request(app).get('/api/v1/users/me').set(authHeader(token));
    expect(res.status).toBe(404);
  });

  it('validates profile updates and rejects an unknown city', async () => {
    const token = loginAs();
    const invalid = await request(app).put('/api/v1/users/me').set(authHeader(token)).send({ age: 2 });
    expect(invalid.status).toBe(400);
    const city = await request(app)
      .put('/api/v1/users/me')
      .set(authHeader(token))
      .send({ city: 'Atlantis' });
    expect(city.status).toBe(400);
  });

  it('rejects profile updates that race account erasure', async () => {
    const token = loginAs();
    const liveLock = { '?column?': 1, id: 'u1', deletedAt: null, password: 'hash:correct' };
    prismaMock.$queryRaw
      .mockResolvedValueOnce([liveLock])
      .mockResolvedValueOnce([{ id: 'u1', deletedAt: NOW }]);
    const deleted = await request(app)
      .put('/api/v1/users/me')
      .set(authHeader(token))
      .send({ name: 'Too late' });
    expect(deleted.status).toBe(404);
    expect(prismaMock.user.update).not.toHaveBeenCalled();

    prismaMock.$queryRaw.mockResolvedValueOnce([liveLock]).mockResolvedValueOnce([]);
    const missing = await request(app)
      .put('/api/v1/users/me')
      .set(authHeader(token))
      .send({ name: 'Too late' });
    expect(missing.status).toBe(404);
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('updates every profile field and clears queued mail after opt-out', async () => {
    const token = loginAs();
    prismaMock.user.update.mockResolvedValue(
      user({ emailNotifications: false, eventReminders: false, _count: { eventRsvps: 4 } })
    );
    const res = await request(app)
      .put('/api/v1/users/me')
      .set(authHeader(token))
      .send({
        name: 'New Name',
        city: 'Malmö',
        age: 31,
        bio: 'New bio',
        interests: ['a', 'b'],
        languages: ['FA'],
        isPrivateMode: true,
        isHosting: true,
        emailNotifications: false,
        eventReminders: false,
        locale: 'sv',
        avatarUrl: '/new.png',
      });
    expect(res.status).toBe(200);
    expect(res.body.data.eventsJoinedCount).toBe(4);
    const update = prismaMock.user.update.mock.calls[0][0].data;
    expect(update).toMatchObject({
      name: 'New Name',
      city: 'Malmö',
      age: 31,
      interests: 'a,b',
      languages: 'FA',
      avatarUrl: '/new.png',
      photos: '["/new.png"]',
    });
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalled();
  });

  it('clears the location explicitly and skips avatar work without one', async () => {
    const token = loginAs();
    prismaMock.user.update.mockResolvedValue(user({ city: '', _count: { eventRsvps: 0 } }));
    const res = await request(app)
      .put('/api/v1/users/me')
      .set(authHeader(token))
      .send({ city: '' });
    expect(res.status).toBe(200);
    expect(prismaMock.user.update.mock.calls[0][0].data).toMatchObject({
      city: '',
      latitude: null,
      longitude: null,
    });
  });

  it('reports an unknown location instead of inventing Stockholm', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue({
      latitude: null,
      longitude: null,
      email: 'u1@example.test',
    });
    const res = await request(app).get('/api/v1/users/nearby').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.locationUnknown).toBe(true);
    expect(res.body.data).toEqual([]);
  });

  it('returns a nearby page with rounded distance, cursor, and a hasMore flag', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue({
      latitude: 59.3293,
      longitude: 18.0686,
      email: 'u1@example.test',
    });
    prismaMock.block.findMany.mockResolvedValue([]);
    prismaMock.user.findMany.mockResolvedValue([
      {
        id: 'u1',
        name: 'Self',
        age: 30,
        isVerified: true,
        avatarUrl: '/s.png',
        photos: '[]',
        city: 'Stockholm',
        languages: '',
        bio: '',
        interests: 'fika',
        isHosting: false,
        updatedAt: new Date('2026-12-29T12:00:00Z'),
      },
      {
        id: 'u2',
        name: 'Two',
        age: 29,
        isVerified: true,
        avatarUrl: '/a.png',
        photos: '[]',
        city: 'Stockholm',
        languages: '',
        bio: '',
        interests: 'fika',
        isHosting: false,
        updatedAt: new Date('2026-12-29T11:00:00Z'),
      },
      {
        id: 'u3',
        name: 'Three',
        age: 28,
        isVerified: false,
        avatarUrl: '/b.png',
        photos: '[]',
        city: 'Stockholm',
        languages: '',
        bio: '',
        interests: 'fika',
        isHosting: false,
        updatedAt: new Date('2026-12-29T10:00:00Z'),
      },
      {
        id: 'u4',
        name: 'Four',
        age: 27,
        isVerified: false,
        avatarUrl: '/c.png',
        photos: '[]',
        city: 'Stockholm',
        languages: '',
        bio: '',
        interests: 'fika',
        isHosting: false,
        updatedAt: new Date('2026-12-29T09:00:00Z'),
      },
    ]);
    prismaMock.eventAttendee.groupBy.mockResolvedValue([
      { userId: 'u3', _count: { _all: 2 } },
    ]);

    const res = await request(app)
      .get('/api/v1/users/nearby?limit=2&offset=1&radius=999&city=Stockholm&going_only=true')
      .set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.hasMore).toBe(false);
    expect(res.body.limit).toBe(2);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data[0].id).toBe('u3');
    expect(res.body.data[0].distanceKm).toBe(0);
    expect(res.body.data[0].isGoingToEvents).toBe(true);
    expect(res.body.data[0].eventsJoinedCount).toBe(2);
  });

  it('gives a guest only the printed card fields of public adult members', async () => {
    prismaMock.user.findMany.mockResolvedValueOnce([
      {
        ...user({ id: 'u2', email: 'sara@mail.se' }),
        name: ' Sara Ahmadi ',
        avatarUrl: '/s.png',
        city: 'Uppsala',
        interests: 'a, b,c,d',
        latitude: 59.8,
      },
    ]);
    const res = await request(app).get('/api/v1/users/preview?limit=500');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toEqual([
      { name: 'Sara', avatarUrl: '/s.png', city: 'Uppsala', interests: ['a', 'b', 'c'] },
    ]);

    const query = prismaMock.user.findMany.mock.calls.at(-1)![0];
    expect(query.take).toBe(12);
    expect(query.select).toEqual({ name: true, avatarUrl: true, city: true, interests: true });
    expect(query.where).toMatchObject({
      isPrivateMode: false,
      isDemo: false,
      deletedAt: null,
      age: { gte: 18 },
      name: { not: '' },
      city: { not: '' },
      interests: { not: '' },
    });
    expect(JSON.stringify(query.where.AND)).toContain('@example.test');
    expect(JSON.stringify(query.where.AND)).toContain('suspendedUntil');

    prismaMock.user.findMany.mockRejectedValueOnce(new Error('preview down'));
    expect((await request(app).get('/api/v1/users/preview')).status).toBe(500);
  });

  it('samples random members and handles an empty table', async () => {
    const token = loginAs();
    prismaMock.user.count.mockResolvedValueOnce(0);
    prismaMock.user.findMany.mockResolvedValueOnce([]);
    const empty = await request(app).get('/api/v1/users/random').set(authHeader(token));
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual([]);

    prismaMock.user.count.mockResolvedValueOnce(10);
    prismaMock.user.findMany.mockResolvedValueOnce([
      {
        id: 'u2', name: 'Two', age: 29, isVerified: true, avatarUrl: null,
        photos: '["p.png"]', city: 'Malmö', languages: 'SV', bio: '', interests: 'x', isHosting: false,
      },
    ]);
    const res = await request(app).get('/api/v1/users/random?limit=999').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data[0].photos).toEqual(['p.png']);
    expect(prismaMock.user.findMany.mock.calls.at(-1)![0].take).toBe(20);
  });

  it('protects private profiles, blocks and deleted users', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).get('/api/v1/users/u2').set(authHeader(token))).status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ id: 'u2', isPrivateMode: true, eventRsvps: [], _count: { eventRsvps: 0 } })
    );
    prismaMock.block.findMany.mockResolvedValueOnce([]);
    prismaMock.chatConversation.findFirst.mockResolvedValueOnce(null);
    expect((await request(app).get('/api/v1/users/u2').set(authHeader(token))).status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ id: 'u2', isPrivateMode: true, eventRsvps: [], _count: { eventRsvps: 0 } })
    );
    prismaMock.block.findMany.mockResolvedValueOnce([]);
    prismaMock.chatConversation.findFirst.mockResolvedValueOnce({ id: 'c1' });
    expect((await request(app).get('/api/v1/users/u2').set(authHeader(token))).status).toBe(200);

    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ id: 'u2', isPrivateMode: false, eventRsvps: [], _count: { eventRsvps: 0 } })
    );
    prismaMock.block.findMany.mockResolvedValueOnce([{ blockerId: 'u2' }]);
    expect((await request(app).get('/api/v1/users/u2').set(authHeader(token))).status).toBe(404);
  });

  it('shows no member who has not finished onboarding and lets them finish it', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ id: 'u2', age: null, isPrivateMode: false, eventRsvps: [], _count: { eventRsvps: 0 } })
    );
    prismaMock.block.findMany.mockResolvedValueOnce([]);
    expect((await request(app).get('/api/v1/users/u2').set(authHeader(token))).status).toBe(404);

    prismaMock.session.findUnique.mockResolvedValue(
      session({
        user: {
          deletedAt: null, suspendedAt: null, suspendedUntil: null,
          name: '', age: null, city: '', interests: '',
        },
      })
    );
    const nearby = await request(app).get('/api/v1/users/nearby').set(authHeader(token));
    expect(nearby.status).toBe(403);
    expect(nearby.body.code).toBe('ONBOARDING_REQUIRED');
    const tooYoung = await request(app)
      .put('/api/v1/users/me')
      .set(authHeader(token))
      .send({ name: 'Sara', age: 15 });
    expect(tooYoung.status).toBe(400);
  });

  it('returns a public profile with the latest coming event and block state', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({
        id: 'u2',
        photos: '[]',
        languages: 'FA',
        interests: 'x',
        eventRsvps: [{ event: { id: 'e1', title: 'Fika', startsAt: NOW, city: 'Malmö', spotsLeft: 2, privateVenue: null, privateVenueHistory: null, cancelledAt: null } }],
        _count: { eventRsvps: 3 },
      })
    );
    prismaMock.block.findMany.mockResolvedValue([{ blockerId: 'u1' }]);
    const res = await request(app).get('/api/v1/users/u2').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.data.isBlockedByMe).toBe(true);
    expect(res.body.data.eventsJoinedCount).toBe(3);
    expect(res.body.data.comingUpEvent.id).toBe('e1');
  });

  it('exports all member data as a JSON attachment', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.report.findMany.mockResolvedValue([]);
    prismaMock.notification.findMany.mockResolvedValue([]);
    prismaMock.session.findMany.mockResolvedValue([]);
    prismaMock.attendanceRecord.findMany.mockResolvedValue([
      {
        kind: 'CANCELLED',
        actor: 'MEMBER',
        leadMinutes: 90,
        createdAt: NOW,
        event: { id: 'e1', title: 'Fika', startsAt: NOW },
      },
    ]);
    const res = await request(app).get('/api/v1/users/me/export').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('tillsamanas-export-');
    expect(res.body.account.email).toBe('u1@example.test');
    expect(res.body.attendanceRecords).toHaveLength(1);
    expect(res.body.attendanceRecords[0]).toMatchObject({ kind: 'CANCELLED', leadMinutes: 90 });
    expect(prismaMock.attendanceRecord.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1' } })
    );
    expect(prismaMock.event.findMany).toHaveBeenCalled();
    expect(prismaMock.report.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { reporterId: 'u1' } })
    );
    expect(prismaMock.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1' } })
    );
    expect(prismaMock.session.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1' } })
    );
  });

  it('exports reports, notifications and sessions without credential material', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.report.findMany.mockResolvedValue([
      {
        id: 'r1',
        targetType: 'EVENT',
        targetId: 'e1',
        reason: 'spam',
        details: 'Reported by the member',
        status: 'PENDING',
        createdAt: NOW,
        resolvedAt: null,
      },
    ]);
    prismaMock.notification.findMany.mockResolvedValue([
      {
        id: 'n1',
        type: 'INVITE_RECEIVED',
        data: '{"senderName":"Other member"}',
        readAt: null,
        createdAt: NOW,
      },
    ]);
    prismaMock.session.findMany.mockResolvedValue([
      {
        id: 's1',
        userAgent: 'browser',
        createdAt: NOW,
        lastUsedAt: NOW,
        expiresAt: NOW,
        revokedAt: null,
      },
    ]);

    const res = await request(app).get('/api/v1/users/me/export').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.reports).toEqual([
      expect.objectContaining({ id: 'r1', details: 'Reported by the member' }),
    ]);
    expect(res.body.notifications).toEqual([
      expect.objectContaining({
        id: 'n1',
        data: { senderName: 'Other member' },
      }),
    ]);
    expect(res.body.sessions).toEqual([expect.objectContaining({ id: 's1' })]);
    expect(JSON.stringify(res.body)).not.toContain('tokenHash');
    expect(JSON.stringify(res.body)).not.toContain('previousTokenHash');
    expect(JSON.stringify(res.body)).not.toContain('replayTokenUntil');
  });

  it('exports a malformed notification payload as an empty object', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user());
    prismaMock.report.findMany.mockResolvedValue([]);
    prismaMock.notification.findMany.mockResolvedValue([
      {
        id: 'n-bad',
        type: 'INVITE_RECEIVED',
        data: '{not json',
        readAt: null,
        createdAt: NOW,
      },
    ]);
    prismaMock.session.findMany.mockResolvedValue([]);

    const res = await request(app).get('/api/v1/users/me/export').set(authHeader(token));
    expect(res.status).toBe(200);
    expect(res.body.notifications).toEqual([
      expect.objectContaining({ id: 'n-bad', data: {} }),
    ]);
  });

  it('returns 404 when export has no account', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(null);
    expect((await request(app).get('/api/v1/users/me/export').set(authHeader(token))).status).toBe(404);
  });

  it('validates deletion, rejects a wrong password and reports cancellation failure', async () => {
    const token = loginAs();
    expect((await request(app).delete('/api/v1/users/me').set(authHeader(token)).send({})).status).toBe(400);

    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).delete('/api/v1/users/me').set(authHeader(token)).send({ password: 'correct' })).status).toBe(404);
    prismaMock.user.findUnique.mockResolvedValueOnce(user({ deletedAt: NOW }));
    expect((await request(app).delete('/api/v1/users/me').set(authHeader(token)).send({ password: 'correct' })).status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValue(user({ password: 'hash:correct' }));
    bcryptMock.compare.mockResolvedValueOnce(false);
    expect((await request(app).delete('/api/v1/users/me').set(authHeader(token)).send({ password: 'wrong' })).status).toBe(403);

    prismaMock.user.findUnique.mockResolvedValue(user({ password: 'hash:correct' }));
    prismaMock.event.findMany.mockRejectedValueOnce(new Error('busy'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await request(app).delete('/api/v1/users/me').set(authHeader(token)).send({ password: 'correct' });
    expect(failed.status).toBe(503);
    consoleError.mockRestore();
  });

  it('tombstones the account and shreds owned content in one transaction', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user({ password: 'hash:correct', email: 'u1@example.test' }));
    prismaMock.event.findMany.mockResolvedValue([{ id: 'e1' }]);
    prismaMock.event.findUnique.mockResolvedValue(event({ hostId: 'u1' }));
    prismaMock.event.update.mockResolvedValue(event({ hostId: 'u1', cancelledAt: NOW }));
    prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.invite.findMany
      .mockResolvedValueOnce([
        { id: 'i1', type: 'PLAN', eventId: null },
        { id: 'i3', type: 'EVENT', eventId: 'e3' },
      ])
      .mockResolvedValueOnce([
        { id: 'i2', type: 'EVENT', eventId: 'e2' },
        { id: 'i4', type: 'PLAN', eventId: null },
      ]);
    prismaMock.hostReviewRequest.findMany.mockResolvedValue([{ id: 'h1' }]);
    prismaMock.report.findMany.mockResolvedValue([{ id: 'r1' }]);
    prismaMock.moderationAppeal.findMany.mockResolvedValue([{ id: 'a1' }]);
    prismaMock.notification.findMany.mockResolvedValue([
      { id: 'n0', type: 'INVITE_RECEIVED', data: '{not-json' },
      { id: 'n3', type: 'INVITE_RECEIVED', data: '{"senderName":"X"}' },
      { id: 'n4', type: 'INVITE_RECEIVED', data: '{"inviteId":"i1"}' },
      { id: 'n1', type: 'INVITE_RECEIVED', data: '{"inviteId":"i1","senderName":"X","acceptedByName":"Y"}' },
      { id: 'n2', type: 'INVITE_ACCEPTED', data: '{"inviteId":"i2","acceptedByName":"Y"}' },
      { id: 'n5', type: 'EVENT_RSVP_REQUESTED', data: '{"eventId":"e1","requesterId":"u1","requesterName":"Member One"}' },
      { id: 'n6', type: 'EVENT_RSVP_REQUESTED', data: '{"eventId":"e1","requesterId":"u9","requesterName":"Other"}' },
      { id: 'n7', type: 'EVENT_RSVP_REQUESTED', data: '{"eventId":"e1","requesterId":"u1"}' },
      { id: 'n8', type: 'EVENT_RSVP_APPROVED', data: '{"eventId":"e1","reason":"secret host note"}' },
      { id: 'n9', type: 'EVENT_RSVP_REJECTED', data: '{"eventId":"e1","reason":"no"}' },
      { id: 'n10', type: 'EVENT_RSVP_APPROVED', data: '{"eventId":"e2","reason":"other host"}' },
      { id: 'n11', type: 'EVENT_RSVP_APPROVED', data: '{"eventId":123,"reason":"x"}' },
      { id: 'n12', type: 'EVENT_RSVP_REJECTED', data: '{"eventId":"e1","reason":null}' },
    ]);
    vi.mocked(sendMail).mockRejectedValueOnce(new Error('smtp down'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previousCookieFlag = config.authRefreshCookie;
    config.authRefreshCookie = true;

    const res = await request(app)
      .delete('/api/v1/users/me')
      .set(authHeader(token))
      .send({ password: 'correct', lang: 'sv' });
    config.authRefreshCookie = previousCookieFlag;
    expect(res.status).toBe(200);
    expect(String(res.headers['set-cookie'])).toContain('tills_refresh=;');
    expect(prismaMock.event.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ cancelledAt: expect.any(Date) }),
    }));
    expect(prismaMock.event.updateMany).toHaveBeenCalledWith({
      where: { hostId: 'u1', cancelledAt: null, startsAt: { gt: expect.any(Date) } },
      data: { cancelledAt: expect.any(Date) },
    });
    expect(prismaMock.notification.update).toHaveBeenCalled();
    expect(prismaMock.message.deleteMany).toHaveBeenCalledWith({
      where: { senderId: 'u1' },
    });
    expect(prismaMock.eventAttendee.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
    expect(prismaMock.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
    expect(prismaMock.authToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
    expect(prismaMock.notification.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
    expect(prismaMock.report.updateMany).toHaveBeenCalledWith({
      where: { reporterId: 'u1' },
      data: { details: null },
    });
    expect(prismaMock.invite.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: { not: 'ACCEPTED' } }),
      })
    );
    expect(prismaMock.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'Deleted member' }) })
    );
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalledWith({
      where: {
        dedupeKey: {
          in: expect.arrayContaining([
            'invite-received:i1',
            'invite-received:i3',
            'invite-received:e3:i3',
            'invite-accepted:i2',
            'invite-accepted:e2:i2',
            'invite-accepted:i4',
          ]),
        },
      },
    });
    expect(prismaMock.notification.update).toHaveBeenCalledTimes(5);
    expect(prismaMock.notification.update).toHaveBeenCalledWith({
      where: { id: 'n5' },
      data: { data: expect.stringContaining('"requesterName":"Deleted member"') },
    });
    expect(prismaMock.notification.update).toHaveBeenCalledWith({
      where: { id: 'n8' },
      data: { data: expect.stringContaining('"reason":null') },
    });
    expect(prismaMock.notification.update).toHaveBeenCalledWith({
      where: { id: 'n9' },
      data: { data: expect.stringContaining('"reason":null') },
    });
    expect(prismaMock.eventAttendee.updateMany).toHaveBeenCalledWith({
      where: { eventId: { in: ['e1'] }, decisionReason: { not: null } },
      data: { decisionReason: null },
    });
    expect(prismaMock.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          suspendedAt: null,
          suspendedUntil: null,
          suspensionReason: null,
          suspendedBy: null,
        }),
      })
    );
    expect(consoleError).toHaveBeenCalledWith('[mail] account deletion receipt failed');
    consoleError.mockRestore();
  });

  it('samples past a non-zero offset and accepts an anonymous direct call', async () => {
    const token = loginAs();
    prismaMock.user.count.mockResolvedValueOnce(10);
    prismaMock.user.findMany.mockResolvedValueOnce([]);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const res = await request(app)
        .get('/api/v1/users/random?limit=5')
        .set(authHeader(token));
      expect(res.status).toBe(200);
    } finally {
      random.mockRestore();
    }
    expect(prismaMock.user.findMany.mock.calls.at(-1)![0]).toMatchObject({ skip: 3, take: 5 });

    prismaMock.user.count.mockResolvedValueOnce(0);
    prismaMock.user.findMany.mockResolvedValueOnce([]);
    const { json } = await invokeController(UsersController.getRandom, { query: {} });
    expect(json).toHaveBeenCalledWith({ success: true, count: 0, data: [] });
    const where = prismaMock.user.findMany.mock.calls.at(-1)![0].where;
    expect(where.id).toBeUndefined();
    expect(where.blocksMade).toBeUndefined();
  });

  it('tombstones a legacy account without email and skips account-linked mail', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user({ password: 'hash:correct', email: null }));
    prismaMock.event.findMany.mockResolvedValue([]);
    prismaMock.invite.findMany.mockResolvedValue([]);
    prismaMock.hostReviewRequest.findMany.mockResolvedValue([]);
    prismaMock.report.findMany.mockResolvedValue([]);
    prismaMock.moderationAppeal.findMany.mockResolvedValue([]);
    prismaMock.notification.findMany.mockResolvedValue([]);

    const res = await request(app)
      .delete('/api/v1/users/me')
      .set(authHeader(token))
      .send({ password: 'correct', lang: 'de' });
    expect(res.status).toBe(200);
    expect(sendMail).not.toHaveBeenCalled();
    expect(prismaMock.invite.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.chatConversation.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.notification.update).not.toHaveBeenCalled();
    expect(prismaMock.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ email: null, name: 'Deleted member' }) })
    );
  });

  it('sends the deletion receipt in the fallback language', async () => {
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

    const res = await request(app)
      .delete('/api/v1/users/me')
      .set(authHeader(token))
      .send({ password: 'correct', lang: 'de' });
    expect(res.status).toBe(200);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledWith({
      to: 'u1@example.test',
      ...accountDeletedEmail('en'),
    });
  });

  it('accepts a host review without a body and skips the alert when unconfigured', async () => {
    config.reportEmail = '';
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ isVerified: false, canHostOverride: false, email: 'u1@example.test' })
    );
    prismaMock.hostReviewRequest.findFirst.mockResolvedValue(null);
    prismaMock.hostReviewRequest.count.mockResolvedValue(0);
    prismaMock.hostReviewRequest.create.mockResolvedValue({
      id: 'h2', status: 'PENDING', createdAt: NOW,
    });

    const { status, json } = await invokeController(UsersController.requestHostReview, {
      user: { id: 'u1' },
      body: undefined,
    });
    expect(status).toHaveBeenCalledWith(202);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, data: { id: 'h2', status: 'PENDING' } })
    );
    expect(prismaMock.emailOutbox.createMany).not.toHaveBeenCalled();
  });

  it('rejects a host review when account erasure wins before the lock', async () => {
    for (const lockedUser of [null, { deletedAt: NOW }]) {
      const token = loginAs();
      prismaMock.user.findUnique
        .mockResolvedValueOnce(user({ isVerified: false, canHostOverride: false, email: 'u1@example.test' }))
        .mockResolvedValueOnce(lockedUser);
      const res = await request(app)
        .post('/api/v1/users/me/host-review')
        .set(authHeader(token))
        .send({ note: 'please' });
      expect(res.status).toBe(401);
    }
    expect(prismaMock.hostReviewRequest.create).not.toHaveBeenCalled();
    expect(prismaMock.emailOutbox.createMany).not.toHaveBeenCalled();
  });

  it('handles host-review eligibility, pending and daily-limit branches', async () => {
    const token = loginAs();
    const before = authCounters().unauthorized;
    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).post('/api/v1/users/me/host-review').set(authHeader(token)).send({})).status).toBe(401);
    expect(authCounters().unauthorized).toBe(before + 1);

    prismaMock.user.findUnique.mockResolvedValueOnce(user({ isVerified: true }));
    expect((await request(app).post('/api/v1/users/me/host-review').set(authHeader(token)).send({})).status).toBe(409);

    prismaMock.user.findUnique.mockResolvedValue(user({ isVerified: false, canHostOverride: false }));
    prismaMock.hostReviewRequest.findFirst.mockResolvedValueOnce({ id: 'h1', createdAt: NOW });
    const pending = await request(app).post('/api/v1/users/me/host-review').set(authHeader(token)).send({ note: 'x' });
    expect(pending.status).toBe(200);

    prismaMock.hostReviewRequest.findFirst.mockResolvedValueOnce(null);
    prismaMock.hostReviewRequest.count.mockResolvedValueOnce(1);
    expect((await request(app).post('/api/v1/users/me/host-review').set(authHeader(token)).send({})).status).toBe(429);

    // A queue failure inside the transaction rolls the request back; it must
    // not be swallowed as if PostgreSQL could commit an aborted transaction.
    prismaMock.hostReviewRequest.findFirst.mockResolvedValueOnce(null);
    prismaMock.hostReviewRequest.count.mockResolvedValueOnce(0);
    prismaMock.hostReviewRequest.create.mockResolvedValueOnce({ id: 'h2', status: 'PENDING', createdAt: NOW });
    prismaMock.emailOutbox.createMany.mockRejectedValueOnce(new Error('queue down'));
    const created = await request(app).post('/api/v1/users/me/host-review').set(authHeader(token)).send({ note: 'please' });
    expect(created.status).toBe(500);
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalled();

    prismaMock.hostReviewRequest.findFirst.mockResolvedValueOnce(null);
    prismaMock.hostReviewRequest.count.mockResolvedValueOnce(0);
    prismaMock.hostReviewRequest.create.mockResolvedValueOnce({ id: 'h3', status: 'PENDING', createdAt: NOW });
    prismaMock.emailOutbox.createMany.mockResolvedValueOnce({ count: 1 });
    const queued = await request(app).post('/api/v1/users/me/host-review').set(authHeader(token)).send({ note: 'queued' });
    expect(queued.status).toBe(202);
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ kind: 'host_review', dedupeKey: 'host-review:h3' })],
      })
    );
  });

  it('blocks, unblocks and lists members while rejecting self and missing targets', async () => {
    const token = loginAs();
    expect((await request(app).post('/api/v1/users/u1/block').set(authHeader(token))).status).toBe(400);

    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    expect((await request(app).post('/api/v1/users/u2/block').set(authHeader(token))).status).toBe(404);

    prismaMock.user.findUnique.mockResolvedValueOnce(user({ id: 'u2', email: 'u2@example.test' }));
    prismaMock.event.findMany.mockResolvedValueOnce([{ id: 'e2' }, { id: 'e1' }]);
    prismaMock.eventAttendee.findMany.mockResolvedValueOnce([{ eventId: 'e3' }, { eventId: 'e2' }]);
    prismaMock.block.upsert.mockResolvedValue({});
    prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 1 });
    expect((await request(app).post('/api/v1/users/u2/block').set(authHeader(token))).status).toBe(201);
    expect(prismaMock.$transaction).toHaveBeenCalled();
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(5);
    expect(prismaMock.eventAttendee.deleteMany).toHaveBeenNthCalledWith(1, {
      where: {
        userId: 'u2',
        event: {
          hostId: 'u1',
          OR: [{ endsAt: { gt: expect.any(Date) } }, { endsAt: null, startsAt: { gt: expect.any(Date) } }],
        },
      },
    });
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalledWith({
      where: {
        status: { in: ['PENDING', 'SENDING'] },
        kind: { in: ['event_reminder', 'event_updated', 'event_cancelled', 'event_rsvp', 'weekly_digest'] },
        OR: [
          { userId: 'u2' },
          { to: { equals: 'u2@example.test', mode: 'insensitive' } },
        ],
      },
    });

    prismaMock.block.deleteMany.mockResolvedValue({ count: 1 });
    expect((await request(app).delete('/api/v1/users/u2/block').set(authHeader(token))).status).toBe(200);

    prismaMock.block.findMany.mockResolvedValue([
      {
        createdAt: NOW,
        blocked: user({ id: 'u2', photos: '[]', languages: 'SV', interests: 'x' }),
      },
    ]);
    const list = await request(app).get('/api/v1/users/me/blocks').set(authHeader(token));
    expect(list.status).toBe(200);
    expect(list.headers['cache-control']).toBe('private, no-store');
    expect(list.body.data[0].blockedAt).toBe(NOW.toISOString());
  });

  it('rolls back a block when the cleanup transaction fails and handles a member without email', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValueOnce(
      user({ id: 'u2', email: 'u2@example.test' })
    );
    prismaMock.event.findMany.mockResolvedValueOnce([]);
    prismaMock.eventAttendee.findMany.mockResolvedValueOnce([]);
    prismaMock.block.upsert.mockRejectedValueOnce(new Error('block tx down'));
    expect(
      (await request(app).post('/api/v1/users/u2/block').set(authHeader(token))).status
    ).toBe(500);
    expect(prismaMock.eventAttendee.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.emailOutbox.deleteMany).not.toHaveBeenCalled();

    prismaMock.user.findUnique.mockResolvedValueOnce(user({ id: 'u2', email: null }));
    prismaMock.event.findMany.mockResolvedValueOnce([]);
    prismaMock.eventAttendee.findMany.mockResolvedValueOnce([]);
    prismaMock.block.upsert.mockResolvedValue({});
    prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 0 });
    expect(
      (await request(app).post('/api/v1/users/u2/block').set(authHeader(token))).status
    ).toBe(201);
    expect(prismaMock.eventAttendee.deleteMany).toHaveBeenCalledTimes(3);
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalledWith({
      where: {
        status: { in: ['PENDING', 'SENDING'] },
        kind: { in: ['event_reminder', 'event_updated', 'event_cancelled', 'event_rsvp', 'weekly_digest'] },
        OR: [{ userId: 'u2' }],
      },
    });
  });

  it('maps read, discovery, account and block failures to the error envelope', async () => {
    const token = loginAs();

    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('me down'));
    expect((await request(app).get('/api/v1/users/me').set(authHeader(token))).status).toBe(500);

    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('nearby down'));
    expect((await request(app).get('/api/v1/users/nearby?lat=59.3&lng=18.1').set(authHeader(token))).status).toBe(500);

    prismaMock.user.count.mockRejectedValueOnce(new Error('random down'));
    expect((await request(app).get('/api/v1/users/random').set(authHeader(token))).status).toBe(500);

    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('profile down'));
    expect((await request(app).get('/api/v1/users/u2').set(authHeader(token))).status).toBe(500);

    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('export down'));
    expect((await request(app).get('/api/v1/users/me/export').set(authHeader(token))).status).toBe(500);

    prismaMock.user.findUnique.mockResolvedValue(user({ isVerified: false, canHostOverride: false }));
    prismaMock.hostReviewRequest.findFirst.mockRejectedValueOnce(new Error('review down'));
    expect((await request(app).post('/api/v1/users/me/host-review').set(authHeader(token)).send({})).status).toBe(500);

    prismaMock.user.findUnique.mockResolvedValueOnce(user({ id: 'u2', email: 'u2@example.test' }));
    prismaMock.event.findMany.mockResolvedValueOnce([]);
    prismaMock.eventAttendee.findMany.mockResolvedValueOnce([]);
    prismaMock.block.upsert.mockRejectedValueOnce(new Error('block down'));
    expect((await request(app).post('/api/v1/users/u2/block').set(authHeader(token))).status).toBe(500);

    prismaMock.block.deleteMany.mockRejectedValueOnce(new Error('unblock down'));
    expect((await request(app).delete('/api/v1/users/u2/block').set(authHeader(token))).status).toBe(500);

    prismaMock.block.findMany.mockRejectedValueOnce(new Error('blocks down'));
    expect((await request(app).get('/api/v1/users/me/blocks').set(authHeader(token))).status).toBe(500);
  });
});
