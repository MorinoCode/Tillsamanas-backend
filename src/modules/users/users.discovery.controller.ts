import { Request, Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest, isSuspended } from '../../middlewares/auth';
import { isProfileComplete } from '../../services/profileCompleteness';
import { redactEventText } from '../../services/eventVisibility';
import {
  DEFAULT_NEARBY_LIMIT,
  EARTH_RADIUS_KM,
  KM_PER_DEGREE,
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
   * Postgres does the heavy lifting: an indexed bounding-box prefilter, the
   * Haversine distance and the ordering/limit all happen in SQL, so the API
   * never loads the whole user table (or every RSVP) to render one page.
   */
  async getNearby(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const currentUserId = req.user!.id;

      const parsedLat = parseFloat(req.query.lat as string);
      const parsedLng = parseFloat(req.query.lng as string);
      const parsedRadius = parseFloat(req.query.radius as string);
      const parsedLimit = parseInt(req.query.limit as string, 10);
      const parsedOffset = parseInt(req.query.offset as string, 10);

      // The viewer's own stored city is the origin. If it is unknown, say so
      // explicitly instead of silently searching from Stockholm. A caller may
      // supply a temporary origin (useful for a future city preview), but the
      // default is never invented.
      const viewer = await prisma.user.findUnique({
        where: { id: currentUserId },
        select: { latitude: true, longitude: true, email: true },
      });
      // Use a caller-supplied origin only when BOTH coordinates are present.
      // Mixing one supplied coordinate with one stored coordinate invented a
      // point the member never occupied. With no explicit pair, the member's
      // stored city centre is the truthful default.
      const hasQueryOrigin = Number.isFinite(parsedLat) && Number.isFinite(parsedLng);
      const lat = hasQueryOrigin
        ? clamp(parsedLat, -90, 90)
        : viewer?.latitude ?? null;
      const lng = hasQueryOrigin
        ? clamp(parsedLng, -180, 180)
        : viewer?.longitude ?? null;

      const radiusKm = Number.isFinite(parsedRadius) ? clamp(parsedRadius, 1, 500) : 50;
      const limit = Number.isFinite(parsedLimit)
        ? clamp(parsedLimit, 1, MAX_NEARBY_LIMIT)
        : DEFAULT_NEARBY_LIMIT;
      const offset = Number.isFinite(parsedOffset)
        ? clamp(parsedOffset, 0, MAX_NEARBY_OFFSET)
        : 0;

      if (lat === null || lng === null) {
        return res.status(200).json({
          success: true,
          count: 0,
          limit,
          offset: 0,
          hasMore: false,
          locationUnknown: true,
          data: [],
        });
      }

      const city = typeof req.query.city === 'string' ? req.query.city.trim() : '';
      const goingOnly = req.query.going_only === 'true';
      // Reserved test accounts are fixtures, not neighbours. Hide them from
      // real members; the e2e suite itself signs in as such an account and
      // still needs to discover its sibling fixtures.
      const viewerIsTestAccount = Boolean(
        viewer?.email?.toLowerCase().endsWith('@example.test')
      );
      const testAccountFilter = viewerIsTestAccount
        ? Prisma.empty
        : Prisma.sql`AND (u."email" IS NULL OR u."email" NOT LIKE '%@example.test')`;

      const latDelta = radiusKm / KM_PER_DEGREE;
      const lngDelta = radiusKm / (KM_PER_DEGREE * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));

      const cityFilter =
        city && city !== 'All' ? Prisma.sql`AND u."city" = ${city}` : Prisma.empty;
      const goingFilter = goingOnly
        ? Prisma.sql`AND EXISTS (SELECT 1 FROM "EventAttendee" ea WHERE ea."userId" = u."id")`
        : Prisma.empty;

      const candidates = Prisma.sql`
        SELECT
          u."id" AS "id",
          (${EARTH_RADIUS_KM} * acos(
            LEAST(1, GREATEST(-1,
              sin(radians(${lat})) * sin(radians(u."latitude")) +
              cos(radians(${lat})) * cos(radians(u."latitude")) *
              cos(radians(u."longitude") - radians(${lng}))
            ))
          )) AS "distanceKm"
        FROM "User" u
        WHERE u."id" <> ${currentUserId}
          AND u."isPrivateMode" = false
          AND u."isDemo" = false
          AND u."deletedAt" IS NULL
          AND u."name" <> '' AND u."age" >= 16 AND u."interests" <> ''
          AND (u."suspendedAt" IS NULL OR (u."suspendedUntil" IS NOT NULL AND u."suspendedUntil" <= NOW()))
          ${testAccountFilter}
          AND u."latitude" IS NOT NULL
          AND u."longitude" IS NOT NULL
          AND u."latitude" BETWEEN ${lat - latDelta} AND ${lat + latDelta}
          AND u."longitude" BETWEEN ${lng - lngDelta} AND ${lng + lngDelta}
          AND NOT EXISTS (
            SELECT 1 FROM "Block" b
            WHERE (b."blockerId" = u."id" AND b."blockedId" = ${currentUserId})
               OR (b."blockerId" = ${currentUserId} AND b."blockedId" = u."id")
          )
          ${cityFilter}
          ${goingFilter}
      `;

      const rows = await prisma.$queryRaw<Array<{ id: string; distanceKm: number }>>(Prisma.sql`
        SELECT c."id", c."distanceKm"
        FROM (${candidates}) AS c
        WHERE c."distanceKm" <= ${radiusKm}
        ORDER BY c."distanceKm" ASC, c."id" ASC
        LIMIT ${limit + 1} OFFSET ${offset}
      `);

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

      const users = pageRows.length
        ? await prisma.user.findMany({
            where: { id: { in: pageRows.map((row) => row.id) } },
            select: {
              ...PUBLIC_USER_FIELDS,
              _count: { select: { eventRsvps: true } }
            }
          })
        : [];

      const usersById = new Map(users.map((user) => [user.id, user]));

      const data = pageRows.flatMap((row) => {
        const user = usersById.get(row.id);
        if (!user) return [];
        const { _count, ...publicUser } = user;
        return [
          {
            ...publicUser,
            distanceKm: Math.round(row.distanceKm * 10) / 10,
            photos: parseJsonArray(user.photos),
            languages: splitCsv(user.languages),
            interests: splitCsv(user.interests),
            eventsJoinedCount: _count.eventRsvps,
            isGoingToEvents: _count.eventRsvps > 0
          }
        ];
      });

      return res.status(200).json({
        success: true,
        count: data.length,
        limit,
        offset,
        hasMore,
        locationUnknown: false,
        data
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
