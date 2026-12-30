import { Request, Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest, isSuspended } from '../../middlewares/auth';
import { isProfileComplete } from '../../services/profileCompleteness';
import { redactEventText } from '../../services/eventVisibility';
import {
  NEARBY_BUCKET_CANDIDATE_LIMIT,
  citiesWithinRadius,
  compareNearbyCandidates,
  decodeNearbyCursor,
  encodeNearbyCursor,
  getBlockedIdsForViewer,
  getOrLoadNearbyBucket,
  isAfterNearbyCursor,
  type NearbyCandidate,
} from '../../services/nearbyCache';
import {
  DEFAULT_NEARBY_LIMIT,
  MAX_NEARBY_LIMIT,
  MAX_NEARBY_OFFSET,
  MAX_RANDOM_LIMIT,
  PREVIEW_INTERESTS,
  PREVIEW_LIMIT,
  PREVIEW_MIN_AGE,
  PUBLIC_USER_FIELDS,
  clamp,
  parseJsonArray,
  splitCsv,
} from './users.shared';

/** Members whom discovery may show at all, whoever is looking. */
const discoverableWhere = (now: Date): Prisma.UserWhereInput => ({
  isPrivateMode: false,
  isDemo: false,
  deletedAt: null,
  // An account that has not finished onboarding is not shown to anyone.
  name: { not: '' },
  age: { gte: 16 },
  city: { not: '' },
  interests: { not: '' },
  // Throwaway accounts created by the end-to-end suites are real rows, and
  // the landing page presented them as community members. Seeded members
  // have no email at all, and `NOT (email LIKE …)` is NULL for them, so
  // the null case has to be spelled out. Actively suspended accounts are
  // also excluded from discovery.
  AND: [
    { OR: [{ email: null }, { NOT: { email: { endsWith: '@example.test' } } }] },
    { OR: [{ suspendedAt: null }, { suspendedUntil: { lte: now } }] },
  ],
});

/** Member discovery: nearby search, the random sample and public profiles. */
export const discoveryMethods = {
  /**
   * Nearby discovery.
   *
   * Resolves Swedish cities inside the requested radius in pure JS (<0.01ms),
   * serves ranked candidates from a two-tier shared Redis + L1 bucket cache
   * with single-flight protection, filters the viewer's Redis-cached block set
   * in memory, and paginates with an opaque keyset cursor (plus backward-
   * compatible offset support).
   */
  async getNearby(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const currentUserId = req.user!.id;

      const parsedLat = parseFloat(req.query.lat as string);
      const parsedLng = parseFloat(req.query.lng as string);
      const parsedRadius = parseFloat(req.query.radius as string);
      const parsedLimit = parseInt(req.query.limit as string, 10);
      const parsedOffset = parseInt(req.query.offset as string, 10);
      const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : '';

      const cursor = rawCursor ? decodeNearbyCursor(rawCursor) : null;
      if (rawCursor && !cursor) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }

      const radiusKm = Number.isFinite(parsedRadius) ? clamp(parsedRadius, 1, 500) : 50;
      const limit = Number.isFinite(parsedLimit)
        ? clamp(parsedLimit, 1, MAX_NEARBY_LIMIT)
        : DEFAULT_NEARBY_LIMIT;
      const offset = cursor
        ? 0
        : Number.isFinite(parsedOffset)
          ? clamp(parsedOffset, 0, MAX_NEARBY_OFFSET)
          : 0;

      // The viewer's own stored city is the origin. If it is unknown, say so
      // explicitly instead of silently searching from Stockholm.
      const viewer = await prisma.user.findUnique({
        where: { id: currentUserId },
        select: { latitude: true, longitude: true, email: true },
      });

      const hasQueryOrigin = Number.isFinite(parsedLat) && Number.isFinite(parsedLng);
      const lat = hasQueryOrigin
        ? clamp(parsedLat, -90, 90)
        : viewer?.latitude ?? null;
      const lng = hasQueryOrigin
        ? clamp(parsedLng, -180, 180)
        : viewer?.longitude ?? null;

      res.setHeader('Cache-Control', 'private, no-store');

      if (lat === null || lng === null) {
        return res.status(200).json({
          success: true,
          count: 0,
          limit,
          offset: 0,
          hasMore: false,
          nextCursor: null,
          locationUnknown: true,
          data: [],
        });
      }

      const city = typeof req.query.city === 'string' ? req.query.city.trim() : '';
      const goingOnly = req.query.going_only === 'true';
      const matchingCities = citiesWithinRadius(lat, lng, radiusKm, city);

      if (matchingCities.length === 0) {
        return res.status(200).json({
          success: true,
          count: 0,
          limit,
          offset,
          hasMore: false,
          nextCursor: null,
          locationUnknown: false,
          data: [],
        });
      }

      // Reserved test accounts are fixtures, not neighbours. Hide them from
      // real members; the e2e suite itself signs in as such an account and
      // still needs to discover its sibling fixtures.
      const viewerIsTestAccount = Boolean(
        viewer?.email?.toLowerCase().endsWith('@example.test')
      );
      const distanceByCity = new Map(matchingCities.map((c) => [c.name, c.distanceKm]));
      const cityNames = matchingCities.map((c) => c.name);

      const [blockedIds, bucket] = await Promise.all([
        getBlockedIdsForViewer(currentUserId),
        getOrLoadNearbyBucket(
          { lat, lng, radiusKm, cityFilter: city, goingOnly, viewerIsTestAccount },
          async (): Promise<NearbyCandidate[]> => {
            const now = new Date();
            const rows = await prisma.user.findMany({
              where: {
                isPrivateMode: false,
                isDemo: false,
                deletedAt: null,
                name: { not: '' },
                age: { gte: 16 },
                interests: { not: '' },
                city: { in: cityNames },
                AND: [
                  ...(viewerIsTestAccount
                    ? []
                    : [{ OR: [{ email: null }, { NOT: { email: { endsWith: '@example.test' } } }] }]),
                  { OR: [{ suspendedAt: null }, { suspendedUntil: { lte: now } }] },
                ],
                ...(goingOnly
                  ? {
                      eventRsvps: {
                        some: {
                          status: 'APPROVED',
                          event: {
                            hiddenAt: null,
                            cancelledAt: null,
                            OR: [{ endsAt: { gt: now } }, { endsAt: null, startsAt: { gte: now } }],
                          },
                        },
                      },
                    }
                  : {}),
              },
              orderBy: [{ isVerified: 'desc' }, { updatedAt: 'desc' }, { id: 'asc' }],
              take: NEARBY_BUCKET_CANDIDATE_LIMIT,
              select: {
                ...PUBLIC_USER_FIELDS,
                updatedAt: true,
              },
            });

            return rows
              .map((row): NearbyCandidate => ({
                id: row.id,
                name: row.name,
                age: row.age,
                isVerified: row.isVerified,
                avatarUrl: row.avatarUrl,
                photos: row.photos,
                city: row.city,
                languages: row.languages,
                bio: row.bio,
                interests: row.interests,
                isHosting: row.isHosting,
                distanceKm: distanceByCity.get(row.city) ?? 0,
                updatedAtMs:
                  row.updatedAt instanceof Date ? row.updatedAt.getTime() : 0,
              }))
              .sort(compareNearbyCandidates);
          }
        ),
      ]);

      const visible = bucket.filter(
        (candidate) => candidate.id !== currentUserId && !blockedIds.has(candidate.id)
      );
      const afterCursor = cursor
        ? visible.filter((candidate) => isAfterNearbyCursor(candidate, cursor))
        : visible.slice(offset);

      const hasMore = afterCursor.length > limit;
      const pageItems = hasMore ? afterCursor.slice(0, limit) : afterCursor;
      const nextCursor =
        hasMore && pageItems.length > 0
          ? encodeNearbyCursor(pageItems[pageItems.length - 1])
          : null;

      // Batch-fetch approved RSVP counts ONLY for the rendered page using the
      // composite EventAttendee(userId, status) index.
      const rsvpCounts = new Map<string, number>();
      if (pageItems.length > 0) {
        const grouped = await prisma.eventAttendee.groupBy({
          by: ['userId'],
          where: {
            userId: { in: pageItems.map((item) => item.id) },
            status: 'APPROVED',
          },
          _count: { _all: true },
        });
        for (const row of grouped) {
          rsvpCounts.set(row.userId, row._count._all);
        }
      }

      const data = pageItems.map((item) => {
        const eventsJoinedCount = rsvpCounts.get(item.id) ?? 0;
        return {
          id: item.id,
          name: item.name,
          age: item.age,
          isVerified: item.isVerified,
          avatarUrl: item.avatarUrl,
          city: item.city,
          bio: item.bio,
          isHosting: item.isHosting,
          distanceKm: item.distanceKm,
          photos: parseJsonArray(item.photos),
          languages: splitCsv(item.languages),
          interests: splitCsv(item.interests),
          eventsJoinedCount,
          isGoingToEvents: eventsJoinedCount > 0,
        };
      });

      return res.status(200).json({
        success: true,
        count: data.length,
        limit,
        offset,
        hasMore,
        nextCursor,
        locationUnknown: false,
        data,
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * The member cards a guest sees on the nearby page: a fixed handful of the
   * newest adults, reduced to what the card prints. No id, full name, age, bio
   * or distance, and no paging, so the member list cannot be walked.
   */
  async getPreview(_req: Request, res: Response, next: NextFunction) {
    try {
      const users = await prisma.user.findMany({
        where: {
          ...discoverableWhere(new Date()),
          // Membership starts at 16, and an unstated age is null: neither is public.
          age: { gte: PREVIEW_MIN_AGE },
        },
        orderBy: { createdAt: 'desc' },
        take: PREVIEW_LIMIT,
        select: { name: true, avatarUrl: true, city: true, interests: true },
      });

      // Private mode must take effect on the next request, not after a cache expires.
      res.set('Cache-Control', 'no-store');
      return res.status(200).json({
        success: true,
        data: users.map((user) => ({
          name: user.name.trim().split(/\s+/)[0],
          avatarUrl: user.avatarUrl,
          city: user.city,
          interests: splitCsv(user.interests).slice(0, PREVIEW_INTERESTS),
        })),
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Random member sample for signed-in discovery. Guests are rejected by the
   * route: they only get the reduced cards of getPreview.
   *
   * Counting + a random offset keeps this O(limit) instead of shuffling the
   * whole user table on every visit.
   */
  async getRandom(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const parsedLimit = parseInt(req.query.limit as string, 10);
      const limit = Number.isFinite(parsedLimit)
        ? clamp(parsedLimit, 1, MAX_RANDOM_LIMIT)
        : 5;

      const now = new Date();
      const currentUserId = req.user?.id;
      const where: Prisma.UserWhereInput = {
        ...discoverableWhere(now),
        ...(currentUserId
          ? {
              id: { not: currentUserId },
              blocksMade: { none: { blockedId: currentUserId } },
              blocksReceived: { none: { blockerId: currentUserId } },
            }
          : {})
      };

      const total = await prisma.user.count({ where });
      const maxSkip = Math.max(0, total - limit);
      const skip = maxSkip > 0 ? Math.floor(Math.random() * (maxSkip + 1)) : 0;

      const users = await prisma.user.findMany({
        where,
        skip,
        take: limit,
        select: PUBLIC_USER_FIELDS
      });

      const data = users.map((user) => ({
        ...user,
        photos: parseJsonArray(user.photos),
        languages: splitCsv(user.languages),
        interests: splitCsv(user.interests)
      }));

      return res.status(200).json({
        success: true,
        count: data.length,
        data
      });
    } catch (err) {
      next(err);
    }
  },

  async getUserById(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const now = new Date();
      const [user, blocks] = await Promise.all([
        prisma.user.findUnique({
          where: { id },
          select: {
            ...PUBLIC_USER_FIELDS,
            isPrivateMode: true,
            deletedAt: true,
            suspendedAt: true,
            suspendedUntil: true,
            _count: { select: { eventRsvps: true } },
            eventRsvps: {
              take: 1,
              orderBy: { event: { startsAt: 'asc' } },
              where: {
                status: 'APPROVED',
                event: {
                  hiddenAt: null,
                  cancelledAt: null,
                  joinPolicy: { not: 'INVITE_ONLY' },
                  startsAt: { gt: now },
                  host: {
                    blocksMade: { none: { blockedId: req.user!.id } },
                    blocksReceived: { none: { blockerId: req.user!.id } },
                  },
                },
              },
              select: {
                event: {
                  select: {
                    id: true,
                    title: true,
                    startsAt: true,
                    city: true,
                    spotsLeft: true,
                    privateVenue: true,
                    privateVenueHistory: true,
                    cancelledAt: true
                  }
                }
              }
            }
          }
        }),
        id === req.user!.id
          ? Promise.resolve([])
          : prisma.block.findMany({
              where: {
                OR: [
                  { blockerId: req.user!.id, blockedId: id },
                  { blockerId: id, blockedId: req.user!.id }
                ]
              },
              select: { blockerId: true }
            })
      ]);

      if (
        !user ||
        user.deletedAt ||
        (user.id !== req.user!.id && (isSuspended(user) || !isProfileComplete(user)))
      ) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      // If they blocked the viewer, do not confirm the profile exists—even when
      // the viewer has also blocked them (mutual block). If only the viewer
      // blocked them, the profile is still returned with an explicit state so
      // the UI can offer "unblock".
      if (blocks.some((b) => b.blockerId === user.id)) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }
      const isBlockedByMe = blocks.some((b) => b.blockerId === req.user!.id);

      // Private mode hides a profile from every member who has not opened a
      // conversation with them; 404 avoids confirming that the id exists.
      if (user.isPrivateMode && user.id !== req.user!.id) {
        const conversation = await prisma.chatConversation.findFirst({
          where: {
            OR: [
              { user1Id: req.user!.id, user2Id: user.id },
              { user1Id: user.id, user2Id: req.user!.id }
            ]
          },
          select: { id: true }
        });
        if (!conversation) {
          return res.status(404).json({ success: false, message: 'User not found' });
        }
      }

      const currentEvent = user.eventRsvps[0]?.event || null;
      const safeCurrentEvent = currentEvent
        ? {
            id: currentEvent.id,
            title: redactEventText(currentEvent.title, currentEvent),
            startsAt: currentEvent.startsAt,
            city: currentEvent.city,
            spotsLeft: currentEvent.spotsLeft,
            cancelledAt: currentEvent.cancelledAt,
          }
        : null;

      return res.status(200).json({
        success: true,
        data: {
          id: user.id,
          name: user.name,
          age: user.age,
          isVerified: user.isVerified,
          avatarUrl: user.avatarUrl,
          photos: parseJsonArray(user.photos),
          city: user.city,
          languages: splitCsv(user.languages),
          bio: user.bio,
          interests: splitCsv(user.interests),
          isHosting: user.isHosting,
          isBlockedByMe,
          eventsJoinedCount: user._count.eventRsvps,
          comingUpEvent: safeCurrentEvent
        }
      });
    } catch (err) {
      next(err);
    }
  },
};
