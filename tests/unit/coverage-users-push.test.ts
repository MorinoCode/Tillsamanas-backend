import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, resetPrisma } from '../controllers/support/prisma';

const {
  mockVerifyGoogle,
  mockVerifyApple,
  mockGetGoogleIds,
  mockGetAppleIds,
  mockCancelHostEvents,
  mockClearPendingDigest,
  mockClearPendingMemberMail,
  mockClearPendingEventMail,
} = vi.hoisted(() => ({
  mockVerifyGoogle: vi.fn(),
  mockVerifyApple: vi.fn(),
  mockGetGoogleIds: vi.fn(() => ['g-client']),
  mockGetAppleIds: vi.fn(() => ['a-client']),
  mockCancelHostEvents: vi.fn().mockResolvedValue(undefined),
  mockClearPendingDigest: vi.fn().mockResolvedValue(0),
  mockClearPendingMemberMail: vi.fn().mockResolvedValue(0),
  mockClearPendingEventMail: vi.fn().mockResolvedValue(0),
}));

vi.mock('../../src/db/prisma', () => ({ prisma: prismaMock }));
vi.mock('../../src/modules/auth/auth.google', () => ({
  getAllowedGoogleClientIds: mockGetGoogleIds,
  verifyGoogleIdToken: mockVerifyGoogle,
}));
vi.mock('../../src/modules/auth/auth.apple', () => ({
  getAllowedAppleClientIds: mockGetAppleIds,
  verifyAppleIdToken: mockVerifyApple,
}));
vi.mock('../../src/services/accountDeletion', () => ({
  cancelUpcomingEventsForHost: mockCancelHostEvents,
}));
vi.mock('../../src/services/mailer', () => ({
  sendMail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/middlewares/publicCache', () => ({
  invalidatePublicCache: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/modules/chat/chat.gateway', () => ({
  getSocketIO: () => null,
  disconnectSessionSockets: vi.fn(),
}));
vi.mock('../../src/services/userLocks', () => ({
  lockLiveUser: vi.fn().mockResolvedValue(true),
  lockUserPair: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/services/emailOutbox', () => ({
  clearPendingDigest: mockClearPendingDigest,
  clearPendingMemberMail: mockClearPendingMemberMail,
  clearPendingEventMail: mockClearPendingEventMail,
  enqueueEmail: vi.fn().mockResolvedValue(undefined),
}));

import { pushNotificationHandlers } from '../../src/modules/notifications/notifications.push';
import { discoveryMethods } from '../../src/modules/users/users.discovery.controller';
import { deleteMe } from '../../src/modules/users/users.erasure';
import { followMethods } from '../../src/modules/users/users.follows';
import { profileMethods } from '../../src/modules/users/users.profile.controller';
import { safetyMethods } from '../../src/modules/users/users.safety.controller';
import { updateProfileSchema } from '../../src/modules/users/users.shared';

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
  res.setHeader = (name: string, value: string) => {
    res.headers[name.toLowerCase()] = value;
  };
  res.clearCookie = vi.fn();
  return res;
}

describe('Users and Push notifications full branch coverage', () => {
  beforeEach(() => {
    resetPrisma();
    vi.clearAllMocks();
    mockGetGoogleIds.mockReturnValue(['g-client']);
    mockGetAppleIds.mockReturnValue(['a-client']);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('users.shared', () => {
    it('validates avatarUrl https branch', () => {
      expect(
        updateProfileSchema.safeParse({ avatarUrl: 'https://cdn.example.com/a.webp' }).success
      ).toBe(true);
      expect(updateProfileSchema.safeParse({ avatarUrl: '//evil.com/a.webp' }).success).toBe(false);
    });
  });

  describe('users.discovery.controller', () => {
    it('getUserById skips block query when viewing own profile', async () => {
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        name: 'Me',
        age: 30,
        city: 'Stockholm',
        bio: '',
        interests: 'music',
        languages: 'en',
        avatarUrl: '/a.png',
        photos: '[]',
        isVerified: true,
        isHosting: false,
        isPrivateMode: false,
        deletedAt: null,
        suspendedAt: null,
        suspendedUntil: null,
        createdAt: new Date(),
        _count: { eventRsvps: 0 },
        eventRsvps: [],
      });

      const res = makeRes();
      const next = vi.fn();
      await discoveryMethods.getUserById(
        { user: { id: 'u1' }, params: { id: 'u1' } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(200);
      expect(prismaMock.block.findMany).not.toHaveBeenCalled();
    });
  });

  describe('users.erasure', () => {
    function setupErasureTx() {
      prismaMock.invite.findMany.mockResolvedValue([]);
      prismaMock.hostReviewRequest.findMany.mockResolvedValue([]);
      prismaMock.report.findMany.mockResolvedValue([]);
      prismaMock.moderationAppeal.findMany.mockResolvedValue([]);
      prismaMock.event.findMany.mockResolvedValue([]);
      prismaMock.notification.findMany.mockResolvedValue([]);
      prismaMock.event.updateMany.mockResolvedValue({ count: 0 });
      prismaMock.message.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.eventAttendee.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.session.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.authToken.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.emailChangeRequest.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.knownDevice.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.pushSubscription.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.eventBookmark.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.hostFollow.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.eventChatMessage.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.eventMute.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.notification.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.invite.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.block.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.hostReviewRequest.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.moderationAppeal.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.report.updateMany.mockResolvedValue({ count: 0 });
      prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.emailSuppression.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.emailComplaint.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.emailBounce.deleteMany.mockResolvedValue({ count: 0 });
      prismaMock.user.update.mockResolvedValue({});
    }

    it('covers missing password on password account, google/apple re-auth success & failure, and apple confirmPhrase', async () => {
      const next = vi.fn();

      // Password account without password field -> 403
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        password: 'hash',
        googleId: null,
        appleId: null,
        email: 'a@b.com',
        deletedAt: null,
      });
      let res = makeRes();
      await deleteMe({ user: { id: 'u1' }, body: { confirmPhrase: 'DELETE' } } as any, res, next);
      expect(res.statusCode).toBe(403);

      // Google account with googleIdToken -> failed verification (403)
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        password: null,
        googleId: 'g-1',
        appleId: null,
        email: 'a@b.com',
        deletedAt: null,
      });
      mockVerifyGoogle.mockResolvedValueOnce(null);
      res = makeRes();
      await deleteMe(
        { user: { id: 'u1' }, body: { googleIdToken: 'g'.repeat(25) } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(403);

      // Google account with mismatched sub (403)
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        password: null,
        googleId: 'g-1',
        appleId: null,
        email: 'a@b.com',
        deletedAt: null,
      });
      mockVerifyGoogle.mockResolvedValueOnce({ sub: 'g-other' });
      res = makeRes();
      await deleteMe(
        { user: { id: 'u1' }, body: { googleIdToken: 'g'.repeat(25) } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(403);

      // Google account with valid sub -> 200
      setupErasureTx();
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        password: null,
        googleId: 'g-1',
        appleId: null,
        email: 'a@b.com',
        deletedAt: null,
      });
      mockVerifyGoogle.mockResolvedValueOnce({ sub: 'g-1' });
      res = makeRes();
      await deleteMe(
        { user: { id: 'u1' }, body: { googleIdToken: 'g'.repeat(25) } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(200);

      // Apple account with appleIdToken -> null (403)
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        password: null,
        googleId: null,
        appleId: 'a-1',
        email: 'a@b.com',
        deletedAt: null,
      });
      mockVerifyApple.mockResolvedValueOnce(null);
      res = makeRes();
      await deleteMe(
        { user: { id: 'u1' }, body: { appleIdToken: 'a'.repeat(25) } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(403);

      // Apple account with mismatched sub (403)
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        password: null,
        googleId: null,
        appleId: 'a-1',
        email: 'a@b.com',
        deletedAt: null,
      });
      mockVerifyApple.mockResolvedValueOnce({ sub: 'a-other' });
      res = makeRes();
      await deleteMe(
        { user: { id: 'u1' }, body: { appleIdToken: 'a'.repeat(25) } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(403);

      // Apple account with valid sub -> 200
      setupErasureTx();
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        password: null,
        googleId: null,
        appleId: 'a-1',
        email: 'a@b.com',
        deletedAt: null,
      });
      mockVerifyApple.mockResolvedValueOnce({ sub: 'a-1' });
      res = makeRes();
      await deleteMe(
        { user: { id: 'u1' }, body: { appleIdToken: 'a'.repeat(25) } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(200);

      // Apple account with confirmPhrase DELETE (no appleIdToken) -> 200
      setupErasureTx();
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        password: null,
        googleId: null,
        appleId: 'a-1',
        email: 'a@b.com',
        deletedAt: null,
      });
      res = makeRes();
      await deleteMe(
        { user: { id: 'u1' }, body: { confirmPhrase: 'delete' } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(200);
    });
  });

  describe('users.follows', () => {
    it('covers listFollowing rows + error, followHost 404 + error, and unfollowHost + error', async () => {
      const next = vi.fn();

      // listFollowing with rows
      prismaMock.hostFollow.findMany.mockResolvedValueOnce([
        {
          hostId: 'h1',
          createdAt: new Date('2026-05-01T10:00:00.000Z'),
          host: { id: 'h1', name: 'Host', city: 'Stockholm', avatarUrl: '/a.png', isVerified: true },
        },
      ]);
      let res = makeRes();
      await followMethods.listFollowing({ user: { id: 'u1' } } as any, res, next);
      expect(res.statusCode).toBe(200);
      expect(res.body.hostIds).toEqual(['h1']);

      // listFollowing error
      const err1 = new Error('f1');
      prismaMock.hostFollow.findMany.mockRejectedValueOnce(err1);
      await followMethods.listFollowing({ user: { id: 'u1' } } as any, makeRes(), next);
      expect(next).toHaveBeenCalledWith(err1);

      // followHost 404 (host missing)
      prismaMock.user.findUnique.mockResolvedValueOnce(null);
      prismaMock.block.findFirst.mockResolvedValueOnce(null);
      res = makeRes();
      await followMethods.followHost({ user: { id: 'u1' }, params: { id: 'h2' } } as any, res, next);
      expect(res.statusCode).toBe(404);

      // followHost error
      const err2 = new Error('f2');
      prismaMock.user.findUnique.mockRejectedValueOnce(err2);
      await followMethods.followHost({ user: { id: 'u1' }, params: { id: 'h2' } } as any, makeRes(), next);
      expect(next).toHaveBeenCalledWith(err2);

      // unfollowHost success & error
      prismaMock.hostFollow.deleteMany.mockResolvedValueOnce({ count: 1 });
      res = makeRes();
      await followMethods.unfollowHost({ user: { id: 'u1' }, params: { id: 'h2' } } as any, res, next);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.following).toBe(false);

      const err3 = new Error('f3');
      prismaMock.hostFollow.deleteMany.mockRejectedValueOnce(err3);
      await followMethods.unfollowHost({ user: { id: 'u1' }, params: { id: 'h2' } } as any, makeRes(), next);
      expect(next).toHaveBeenCalledWith(err3);
    });
  });

  describe('users.profile.controller', () => {
    const baseUpdated = {
      id: 'u1',
      email: 'u1@example.com',
      password: 'hash',
      name: 'Sara',
      age: 28,
      city: 'Stockholm',
      bio: '',
      interests: 'music',
      languages: 'en',
      avatarUrl: '/a.png',
      photos: '[]',
      isVerified: true,
      emailNotifications: true,
      eventReminders: true,
      weeklyDigest: false,
      _count: { eventRsvps: 0 },
    };

    it('covers weeklyDigest false + onboardingCompleted with all field combinations and non-function findUnique', async () => {
      // Case 1: weeklyDigest: false + onboardingCompleted: true with all fields supplied in body
      prismaMock.user.findUnique.mockResolvedValueOnce({
        name: '',
        age: null,
        city: '',
        interests: '',
      });
      prismaMock.user.update.mockResolvedValueOnce(baseUpdated);
      let res = makeRes();
      await profileMethods.updateMe(
        {
          user: { id: 'u1' },
          body: {
            name: 'Sara',
            age: 28,
            city: 'Stockholm',
            interests: ['music'],
            weeklyDigest: false,
            onboardingCompleted: true,
          },
        } as any,
        res,
        vi.fn()
      );
      expect(res.statusCode).toBe(200);
      expect(mockClearPendingDigest).toHaveBeenCalledWith('u1');
      expect(prismaMock.user.update.mock.calls[0][0].data.onboardingCompletedAt).toBeInstanceOf(Date);

      // Case 2: onboardingCompleted: true inheriting incomplete fields from current (does NOT set onboardingCompletedAt)
      prismaMock.user.findUnique.mockResolvedValueOnce({
        name: '',
        age: null,
        city: '',
        interests: '',
      });
      prismaMock.user.update.mockResolvedValueOnce({ ...baseUpdated, name: '', age: null });
      res = makeRes();
      await profileMethods.updateMe(
        { user: { id: 'u1' }, body: { onboardingCompleted: true } } as any,
        res,
        vi.fn()
      );
      expect(res.statusCode).toBe(200);
      expect(prismaMock.user.update.mock.calls[1][0].data.onboardingCompletedAt).toBeUndefined();

      // Case 3: tx.user.findUnique is not a function (falls back to current = null -> sets onboardingCompletedAt)
      const updateMock = vi.fn().mockResolvedValue(baseUpdated);
      prismaMock.$transaction.mockImplementationOnce(async (fn: any) =>
        fn({ user: { update: updateMock } })
      );
      res = makeRes();
      await profileMethods.updateMe(
        { user: { id: 'u1' }, body: { onboardingCompleted: true } } as any,
        res,
        vi.fn()
      );
      expect(res.statusCode).toBe(200);
      expect(updateMock.mock.calls[0][0].data.onboardingCompletedAt).toBeInstanceOf(Date);
    });
  });

  describe('users.safety.controller', () => {
    it('blockUser skips hostFollow and eventBookmark cleanup when tx omits them', async () => {
      prismaMock.user.findUnique.mockResolvedValueOnce({
        id: 'u2',
        email: 'u2@example.com',
        deletedAt: null,
      });
      const minimalTx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        event: { findMany: vi.fn().mockResolvedValue([]) },
        block: { upsert: vi.fn().mockResolvedValue({}) },
        eventAttendee: {
          findMany: vi.fn().mockResolvedValue([]),
          deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
      };
      prismaMock.$transaction.mockImplementationOnce(async (fn: any) => fn(minimalTx));

      const res = makeRes();
      await safetyMethods.blockUser(
        { user: { id: 'u1' }, params: { id: 'u2' } } as any,
        res,
        vi.fn()
      );
      expect(res.statusCode).toBe(201);
    });
  });

  describe('notifications.push', () => {
    it('covers getVapidKey, android fcmToken, limit reached, missing count, missing UA, invalid unsubscribe, and errors', async () => {
      const next = vi.fn();

      // getVapidKey
      vi.stubEnv('VAPID_PUBLIC_KEY', 'pub-k');
      vi.stubEnv('VAPID_PRIVATE_KEY', 'priv-k');
      let res = makeRes();
      await pushNotificationHandlers.getVapidKey({} as any, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data).toEqual({ enabled: true, publicKey: 'pub-k' });

      // subscribe: android platform with fcmToken (no p256dh/auth), no user-agent header
      prismaMock.pushSubscription.count.mockResolvedValueOnce(0);
      prismaMock.pushSubscription.upsert.mockResolvedValueOnce({});
      res = makeRes();
      await pushNotificationHandlers.subscribe(
        {
          user: { id: 'u1' },
          headers: {},
          body: {
            platform: 'android',
            endpoint: 'https://fcm.googleapis.com/fcm/send/android-token-1234',
            fcmToken: 'fcm-123',
          },
        } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(201);

      // subscribe: PUSH_LIMIT_REACHED (409)
      prismaMock.pushSubscription.count.mockResolvedValueOnce(10);
      res = makeRes();
      await pushNotificationHandlers.subscribe(
        {
          user: { id: 'u1' },
          headers: {},
          body: {
            platform: 'web',
            endpoint: 'https://fcm.googleapis.com/fcm/send/limit-token-1234',
            p256dh: 'k',
            auth: 'a',
          },
        } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe('PUSH_LIMIT_REACHED');

      // subscribe: count undefined (falsy typeof check)
      const origCount = prismaMock.pushSubscription.count;
      (prismaMock.pushSubscription as any).count = undefined;
      prismaMock.pushSubscription.upsert.mockResolvedValueOnce({});
      res = makeRes();
      await pushNotificationHandlers.subscribe(
        {
          user: { id: 'u1' },
          headers: { 'user-agent': 'UA' },
          body: {
            platform: 'web',
            endpoint: 'https://fcm.googleapis.com/fcm/send/no-count-1234',
            p256dh: 'k',
            auth: 'a',
          },
        } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(201);
      prismaMock.pushSubscription.count = origCount;

      // subscribe: error -> next(err)
      const subErr = new Error('sub err');
      prismaMock.pushSubscription.count.mockRejectedValueOnce(subErr);
      await pushNotificationHandlers.subscribe(
        {
          user: { id: 'u1' },
          headers: {},
          body: {
            platform: 'web',
            endpoint: 'https://fcm.googleapis.com/fcm/send/err-token-1234',
            p256dh: 'k',
            auth: 'a',
          },
        } as any,
        makeRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(subErr);

      // unsubscribe: invalid payload (400)
      res = makeRes();
      await pushNotificationHandlers.unsubscribe(
        { user: { id: 'u1' }, body: { endpoint: 'short' } } as any,
        res,
        next
      );
      expect(res.statusCode).toBe(400);

      // unsubscribe: error -> next(err)
      const unsubErr = new Error('unsub err');
      prismaMock.pushSubscription.deleteMany.mockRejectedValueOnce(unsubErr);
      await pushNotificationHandlers.unsubscribe(
        {
          user: { id: 'u1' },
          body: { endpoint: 'https://fcm.googleapis.com/fcm/send/valid-endpoint-1234' },
        } as any,
        makeRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(unsubErr);
    });
  });
});
