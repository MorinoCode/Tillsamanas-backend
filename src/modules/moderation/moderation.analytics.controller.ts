import { NextFunction, Response } from 'express';
import { prisma } from '../../db/prisma';
import { ModeratorRequest } from '../../middlewares/moderatorAuth';
import { getOrLoadAnalytics } from '../../services/publicContentCache';

const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function mondayUtc(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay();
  const diff = (day + 6) % 7;
  d.setUTCDate(d.getUTCDate() - diff);
  return d.toISOString().slice(0, 10);
}

export const analyticsMethods = {
  /** GET /api/v1/moderation/analytics */
  async analytics(req: ModeratorRequest, res: Response, next: NextFunction) {
    try {
      const bypass = req.query?.refresh === '1';
      const data = await getOrLoadAnalytics('community', bypass, async () => {
        const now = new Date();
        const eightWeeksAgo = new Date(now.getTime() - 8 * ONE_WEEK_MS);
        const thirtyDaysAgo = new Date(now.getTime() - THIRTY_DAYS_MS);

        const [
          recentUsers,
          usersByCity,
          upcomingEvents,
          recentEvents,
          pendingReports,
          resolvedReports,
        ] = await Promise.all([
          prisma.user.findMany({
            where: { isDemo: false, deletedAt: null, createdAt: { gte: eightWeeksAgo } },
            select: { createdAt: true },
          }),
          prisma.user.groupBy({
            by: ['city'],
            where: { isDemo: false, deletedAt: null, city: { not: '' } },
            _count: { _all: true },
          }),
          prisma.event.findMany({
            where: {
              isDemo: false,
              hiddenAt: null,
              cancelledAt: null,
              OR: [{ endsAt: { gt: now } }, { endsAt: null, startsAt: { gte: now } }],
            },
            select: {
              city: true,
              spotsLeft: true,
              _count: { select: { attendees: { where: { status: 'APPROVED' } } } },
            },
          }),
          prisma.event.findMany({
            where: { isDemo: false, createdAt: { gte: thirtyDaysAgo } },
            select: { cancelledAt: true },
          }),
          prisma.report.count({ where: { status: 'PENDING' } }),
          prisma.report.findMany({
            where: {
              status: { in: ['REVIEWED', 'DISMISSED'] },
              resolvedAt: { gte: thirtyDaysAgo },
            },
            select: { createdAt: true, resolvedAt: true },
          }),
        ]);

        // Build 8 weekly buckets ending with current week.
        const weekBuckets = new Map<string, number>();
        for (let i = 7; i >= 0; i -= 1) {
          weekBuckets.set(mondayUtc(new Date(now.getTime() - i * ONE_WEEK_MS)), 0);
        }
        for (const u of recentUsers) {
          const key = mondayUtc(u.createdAt);
          const current = weekBuckets.get(key);
          if (current !== undefined) weekBuckets.set(key, current + 1);
        }
        const weeklySignups = [...weekBuckets.entries()].map(([weekStart, count]) => ({
          weekStart,
          count,
        }));

        // Top active cities combining member counts and upcoming event counts.
        const cityMap = new Map<string, { city: string; members: number; upcomingEvents: number }>();
        for (const row of usersByCity) {
          cityMap.set(row.city, { city: row.city, members: row._count._all, upcomingEvents: 0 });
        }
        for (const ev of upcomingEvents) {
          if (!ev.city) continue;
          const entry = cityMap.get(ev.city) ?? { city: ev.city, members: 0, upcomingEvents: 0 };
          entry.upcomingEvents += 1;
          cityMap.set(ev.city, entry);
        }
        const topCities = [...cityMap.values()]
          .sort((a, b) => b.members + b.upcomingEvents * 3 - (a.members + a.upcomingEvents * 3))
          .slice(0, 6);

        // Event fill rate (across capped upcoming events) & 30d cancellation rate.
        const capped = upcomingEvents.filter((ev) => ev.spotsLeft != null && ev.spotsLeft > 0);
        const avgFillRatePercent =
          capped.length > 0
            ? Math.round(
                (capped.reduce(
                  (acc, ev) => acc + Math.min(1, ev._count.attendees / ev.spotsLeft!),
                  0
                ) /
                  capped.length) *
                  100
              )
            : 0;
        const cancelledCount = recentEvents.filter((e) => e.cancelledAt !== null).length;
        const cancellationRatePercent =
          recentEvents.length > 0 ? Math.round((cancelledCount / recentEvents.length) * 100) : 0;

        // Average report response time in hours (last 30 days).
        const responseDurations = resolvedReports
          .filter((r) => r.resolvedAt)
          .map((r) => Math.max(0, r.resolvedAt!.getTime() - r.createdAt.getTime()) / 3_600_000);
        const avgResponseHours =
          responseDurations.length > 0
            ? Math.round(
                (responseDurations.reduce((a, b) => a + b, 0) / responseDurations.length) * 10
              ) / 10
            : 0;

        return {
          weeklySignups,
          topCities,
          events: {
            totalUpcoming: upcomingEvents.length,
            avgFillRatePercent,
            cancellationRatePercent,
          },
          reports: {
            pending: pendingReports,
            resolvedLast30d: resolvedReports.length,
            avgResponseHours,
          },
        };
      });

      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({
        success: true,
        data,
      });
    } catch (err) {
      next(err);
    }
  },
};
