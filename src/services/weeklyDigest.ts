import type { Prisma } from '@prisma/client';
import { config } from '../config';
import { prisma } from '../db/prisma';
import { kickEmailOutbox } from './emailOutbox';
import { weeklyDigestEmail } from './emailTemplates';
import { publicEventCopy } from './eventVisibility';
import { isLanguage, webPath } from './lang';
import { formatWhen, stockholmClock, stockholmInstant } from '../utils/stockholm';

const DAY_MS = 24 * 60 * 60 * 1000;
const THURSDAY = 4;
const SEND_FROM_HOUR = 10;
const SEND_UNTIL_HOUR = 21;
const MAX_EVENTS = 6;
const MEMBER_BATCH = 500;

/** Which event categories an interest points to; free text is matched too. */
const INTEREST_CATEGORIES: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/coffee|fika|cook|food|baking|قهوه|آشپزی/i, ['FIKA']],
  [/music|danc|موسیقی|رقص/i, ['CULTURE', 'PARTY', 'NIGHTLIFE']],
  [/poe|design|cinema|film|book|art\b|theat|history|شعر|سینما|کتاب|هنر/i, ['CULTURE']],
  [/nature|hik|sport|football|gym|run|yoga|swim|طبیعت|کوه|ورزش|فوتبال/i, ['SPORTS']],
  [/gam|chess|بازی|شطرنج/i, ['GAMES']],
  [/party|club|مهمانی/i, ['PARTY', 'NIGHTLIFE']],
];

export function interestCategories(interests: string): Set<string> {
  return new Set(
    INTEREST_CATEGORIES.filter(([pattern]) => pattern.test(interests)).flatMap(
      ([, categories]) => categories
    )
  );
}

const DIGEST_EVENT_SELECT = {
  id: true,
  title: true,
  persianTitle: true,
  category: true,
  startsAt: true,
  city: true,
  venue: true,
  publicArea: true,
  privateVenue: true,
  privateVenueHistory: true,
  hostId: true,
  spotsLeft: true,
  _count: { select: { attendees: { where: { status: 'APPROVED' } } } },
} as const satisfies Prisma.EventSelect;

/** The last week this process finished; the dedupe key covers a restart. */
let finishedWeek: string | null = null;

/**
 * Thursday's email with the next seven days in the member's own city, events
 * close to their interests first. Only members who asked for it and proved
 * their address get it, and nobody gets an empty one. The worker calls this on
 * every tick; the per-week dedupe key keeps it at one mail per member.
 */
export async function createWeeklyDigests(now = new Date()): Promise<number> {
  const clock = stockholmClock(now);
  if (
    clock.weekday !== THURSDAY ||
    clock.hour < SEND_FROM_HOUR ||
    clock.hour >= SEND_UNTIL_HOUR
  ) {
    return 0;
  }
  const week = stockholmInstant(clock, 0).toISOString().slice(0, 10);
  if (finishedWeek === week) return 0;

  const events = await prisma.event.findMany({
    where: {
      startsAt: { gt: now, lte: new Date(now.getTime() + 7 * DAY_MS) },
      hiddenAt: null,
      cancelledAt: null,
      isDemo: false,
      joinPolicy: { not: 'INVITE_ONLY' },
    },
    select: DIGEST_EVENT_SELECT,
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
  });
  const open = events.filter(
    (event) => event.spotsLeft == null || event._count.attendees < event.spotsLeft
  );
  const cities = [...new Set(open.map((event) => event.city).filter(Boolean))];

  let queued = 0;
  let afterId: string | undefined;
  while (cities.length > 0) {
    const members = await prisma.user.findMany({
      where: {
        ...(afterId ? { id: { gt: afterId } } : {}),
        weeklyDigest: true,
        emailNotifications: true,
        isVerified: true,
        isDemo: false,
        deletedAt: null,
        email: { not: null },
        city: { in: cities },
        OR: [{ suspendedAt: null }, { suspendedUntil: { lte: now } }],
      },
      select: { id: true, email: true, locale: true, city: true, interests: true },
      orderBy: { id: 'asc' },
      take: MEMBER_BATCH,
    });
    if (members.length === 0) break;
    afterId = members[members.length - 1].id;

    const memberIds = members.map((member) => member.id);
    const [blocks, places] = await Promise.all([
      prisma.block.findMany({
        where: { OR: [{ blockerId: { in: memberIds } }, { blockedId: { in: memberIds } }] },
        select: { blockerId: true, blockedId: true },
      }),
      prisma.eventAttendee.findMany({
        where: { userId: { in: memberIds }, eventId: { in: open.map((event) => event.id) } },
        select: { userId: true, eventId: true },
      }),
    ]);
    const blocked = new Set(
      blocks.flatMap((row) => [
        `${row.blockerId}:${row.blockedId}`,
        `${row.blockedId}:${row.blockerId}`,
      ])
    );
    const answered = new Set(places.map((row) => `${row.userId}:${row.eventId}`));

    const rows = members.flatMap((member) => {
      const liked = interestCategories(member.interests);
      const picks = open.filter(
        (event) =>
          event.city === member.city &&
          event.hostId !== member.id &&
          !blocked.has(`${member.id}:${event.hostId}`) &&
          !answered.has(`${member.id}:${event.id}`)
      );
      if (picks.length === 0) return [];
      const ranked = [
        ...picks.filter((event) => liked.has(event.category)),
        ...picks.filter((event) => !liked.has(event.category)),
      ].slice(0, MAX_EVENTS);

      const lang = isLanguage(member.locale) ? member.locale : 'fa';
      const mail = weeklyDigestEmail(lang, {
        city: member.city,
        events: ranked.map((event) => {
          const copy = publicEventCopy(event);
          return {
            title: (lang === 'fa' && copy.persianTitle) || copy.title,
            when: formatWhen(event.startsAt, lang),
            url: `${config.publicWebUrl}${webPath(lang, `/events/${event.id}`)}`,
          };
        }),
        allUrl: `${config.publicWebUrl}${webPath(lang, '/events')}?city=${encodeURIComponent(member.city)}`,
      });
      return [
        {
          to: member.email!,
          subject: mail.subject,
          text: mail.text,
          kind: 'weekly_digest',
          userId: member.id,
          locale: lang,
          dedupeKey: `weekly-digest:${week}:${member.id}`,
          nextAttemptAt: now,
        },
      ];
    });
    if (rows.length > 0) {
      queued += (await prisma.emailOutbox.createMany({ data: rows, skipDuplicates: true })).count;
    }
    if (members.length < MEMBER_BATCH) break;
  }

  finishedWeek = week;
  if (queued > 0) kickEmailOutbox();
  return queued;
}
