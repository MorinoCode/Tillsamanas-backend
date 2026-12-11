import { prisma } from '../src/db/prisma';
import { deleteTestUsers } from './cleanup-test-users';

/**
 * Playwright soft-deletes its generated host, which correctly leaves a cancelled
 * event tombstone in the product. That is right for a real member and wrong for
 * a fixture, so the suite's teardown removes every event hosted by a reserved
 * @example.test account. Otherwise English fixture titles ("Open journey …")
 * stay in the public feed and appear on the Swedish pages after a test run.
 */
// Some journeys delete the host account through the real UI, which turns the
// email into a tombstone before teardown runs. Only the exact suite title shape
// (prefix plus a 13-digit millisecond stamp) is treated as a fixture there; a
// real member's title is never matched by this pattern.
const FIXTURE_TITLE =
  /^(?:Open journey|Invite journey|Picker gathering|Host decision|Mobile viewport|Playwright gathering|Säkerhetsfixture|Säkerhetskväll|Private refusal source|Full refusal fixture|Private calendar|Hidden RSVP fixture|Blocked refusal event|Invite-only refusal event) \d{13}/;
// Every browser event fixture carries this one description marker. It survives
// host soft-deletion, unlike the host email, so teardown can remove fixtures
// whose owner became a tombstone before the title list below was extended.
const FIXTURE_MARKER = '[PW] ';
const FIXTURE_TITLE_PREFIXES = [
  'Open journey ',
  'Invite journey ',
  'Picker gathering ',
  'Host decision ',
  'Mobile viewport ',
  'Playwright gathering ',
  'Säkerhetsfixture ',
  'Säkerhetskväll ',
  'Private refusal source ',
  'Full refusal fixture ',
  'Private calendar ',
  'Hidden RSVP fixture ',
  'Blocked refusal event ',
  'Invite-only refusal event ',
];

async function main() {
  // The normal case: the fixture host still has its reserved email.
  const reservedEvents = await prisma.event.findMany({
    where: { host: { email: { endsWith: '@example.test' } } },
    select: { id: true, hostId: true },
  });
  // The host-deletion journeys leave a null-email tombstone. Only the exact
  // suite title shape counts here, so a real former member's event is safe.
  const tombstoneCandidates = await prisma.event.findMany({
    where: {
      host: { deletedAt: { not: null } },
      OR: FIXTURE_TITLE_PREFIXES.map((prefix) => ({ title: { startsWith: prefix } })),
    },
    select: { id: true, hostId: true, title: true },
  });
  const markedEvents = await prisma.event.findMany({
    where: { description: { startsWith: FIXTURE_MARKER } },
    select: { id: true, hostId: true },
  });
  const fixtureEvents = [
    ...reservedEvents,
    ...markedEvents,
    ...tombstoneCandidates.filter((event) => FIXTURE_TITLE.test(event.title)),
  ];
  const uniqueEvents = [...new Map(fixtureEvents.map((event) => [event.id, event])).values()];
  const fixtureHostIds = [...new Set(uniqueEvents.map((event) => event.hostId))];
  if (uniqueEvents.length > 0) {
    const result = await prisma.event.deleteMany({
      where: { id: { in: uniqueEvents.map((event) => event.id) } },
    });
    console.info(`[playwright] removed ${result.count} fixture event(s)`);
  }

  // Leave no reserved-domain accounts behind either. Event.host and
  // conversation participants are RESTRICT, so remove each fixture account's
  // own content before deleting the account.
  const users = await prisma.user.findMany({
    where: { email: { endsWith: '@example.test' } },
    select: { id: true },
  });
  const removed = await deleteTestUsers(
    prisma,
    users.map((user) => user.id)
  );
  if (removed > 0) {
    console.info(`[playwright] removed ${removed} fixture account(s)`);
  }

  // Every moderator case enrolls its own account (email keyed by test slot and
  // worker). Remove all of them, plus the legacy single fixture, so repeated
  // or high-worker runs never leave moderator rows behind. ModerationAction is
  // RESTRICT; its rows must go first (the other relations cascade or null out).
  const moderators = await prisma.moderator.findMany({
    where: {
      OR: [
        { email: { startsWith: 'playwright.moderator.' } },
        { email: 'playwright.moderator@example.test' },
      ],
    },
    select: { id: true },
  });
  if (moderators.length > 0) {
    const ids = moderators.map((moderator) => moderator.id);
    await prisma.moderationAction.deleteMany({ where: { moderatorId: { in: ids } } });
    const removedModerators = await prisma.moderator.deleteMany({ where: { id: { in: ids } } });
    console.info(`[playwright] removed ${removedModerators.count} fixture moderator(s)`);
  }

  // The host form deliberately exercises the real account-deletion path, which
  // leaves an anonymous tombstone after its event is removed above. Remove only
  // the exact fixture hosts, and only when they have no remaining content; a
  // real tombstone is never selected by this cleanup.
  if (fixtureHostIds.length > 0) {
    const tombstones = await prisma.user.deleteMany({
      where: {
        id: { in: fixtureHostIds },
        deletedAt: { not: null },
        email: null,
        name: 'Deleted member',
        hostedEvents: { none: {} },
        conversations1: { none: {} },
        conversations2: { none: {} },
        messages: { none: {} },
      },
    });
    if (tombstones.count > 0) {
      console.info(`[playwright] removed ${tombstones.count} fixture tombstone(s)`);
    }
  }
}

main()
  .catch((error) => {
    console.error('[playwright] fixture cleanup failed:', (error as Error).message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
