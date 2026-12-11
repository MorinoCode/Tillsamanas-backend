import { prisma } from '../../db/prisma';
import { containsPrivateVenue } from '../../utils/privateLocation';
import {
  canSeePrivateEventDetails,
  publicEventCopy,
  type EventViewer,
} from '../../services/eventVisibility';

export function commaList(value: string | null | undefined): string[] {
  return (value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

type EventRow = {
  id: string;
  title: string;
  persianTitle: string | null;
  category: string;
  startsAt: Date;
  endsAt: Date | null;
  city: string;
  venue: string;
  priceSEK: number;
  isFree: boolean;
  imageUrl: string;
  spotsLeft: number | null;
  description: string;
  createdAt: Date;
  updatedAt: Date;
  cancelledAt: Date | null;
  cancelledReason?: string | null;
  hiddenAt: Date | null;
  isDemo: boolean;
  hostId: string;
  joinPolicy: 'OPEN' | 'APPROVAL' | 'INVITE_ONLY';
  publicArea: string;
  privateVenue: string | null;
  privateVenueHistory: string[];
  privateDetails: string | null;
  host: { name: string; avatarUrl: string; isVerified: boolean; deletedAt: Date | null };
  _count?: { attendees: number };
};

export function cardOf(event: EventRow, attendeeCount: number, viewer: EventViewer = {}) {
  const canSeePrivate = canSeePrivateEventDetails(viewer);
  const publicCopy = publicEventCopy(event, canSeePrivate);
  return {
    id: event.id,
    title: publicCopy.title,
    persianTitle: publicCopy.persianTitle,
    category: event.category,
    startsAt: event.startsAt.toISOString(),
    endsAt: event.endsAt ? event.endsAt.toISOString() : null,
    city: event.city,
    venue: publicCopy.venue,
    publicArea: publicCopy.publicArea,
    joinPolicy: event.joinPolicy,
    priceSEK: event.priceSEK,
    isFree: event.isFree,
    formattedPrice: event.isFree || event.priceSEK === 0 ? 'Free' : `${event.priceSEK} kr`,
    hostName: event.host.name,
    hostId: event.hostId,
    hostAvatar: event.host.avatarUrl,
    hostIsVerified: event.host.isVerified,
    hostDeleted: event.host.deletedAt !== null,
    attendeeCount,
    imageUrl: event.imageUrl,
    spotsLeft: event.spotsLeft,
    isDemo: event.isDemo,
    cancelledAt: event.cancelledAt ? event.cancelledAt.toISOString() : null,
    cancelledReason: publicCopy.cancelledReason,
    updatedAt: event.updatedAt.toISOString(),
    description: publicCopy.description,
    ...(canSeePrivate
      ? {
          privateVenue: event.privateVenue,
          privateDetails: event.privateDetails,
        }
      : {}),
  };
}

/** An exact address in public copy defeats the private-venue field. */
function privateLocationLeaks(input: {
  privateVenue?: string | null;
  venue?: string | null;
  publicArea?: string | null;
  title?: string | null;
  persianTitle?: string | null;
  description?: string | null;
  cancelledReason?: string | null;
}): boolean {
  const secret = input.privateVenue?.trim();
  if (!secret) return false;
  return [
    input.venue,
    input.publicArea,
    input.title,
    input.persianTitle,
    input.description,
    input.cancelledReason,
  ].some((value) => containsPrivateVenue(value, secret));
}

/**
 * A venue change must not leave the previous exact address in public copy.
 * Validation therefore checks both the old and the new private value, not only
 * the value the request happens to carry.
 */
export function publicCopyLeaks(
  input: {
    venue?: string | null;
    publicArea?: string | null;
    title?: string | null;
    persianTitle?: string | null;
    description?: string | null;
    cancelledReason?: string | null;
  },
  secrets: Array<string | null | undefined>
): boolean {
  return secrets.some((secret) =>
    privateLocationLeaks({ ...input, privateVenue: secret })
  );
}

export function isHostEligible(host: {
  isVerified: boolean;
  canHostOverride: boolean;
  isDemo: boolean;
  deletedAt: Date | null;
} | null): boolean {
  return (
    !!host &&
    !host.deletedAt &&
    (host.isVerified || host.canHostOverride || host.isDemo)
  );
}

export async function loadHost(userId: string) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: {
      isVerified: true,
      canHostOverride: true,
      isDemo: true,
      deletedAt: true,
    },
  });
}

export async function isBlockedPair(a: string, b: string): Promise<boolean> {
  const count = await prisma.block.count({
    where: {
      OR: [
        { blockerId: a, blockedId: b },
        { blockerId: b, blockedId: a },
      ],
    },
  });
  return count > 0;
}

export class EventCapacityError extends Error {}
export class EventCancelledError extends Error {}
export class EventHiddenError extends Error {}
export class EventMissingError extends Error {}

export async function eventHasBlockedAttendee(eventId: string, userId: string): Promise<boolean> {
  const attendee = await prisma.eventAttendee.findFirst({
    where: {
      eventId,
      userId: { not: userId },
      status: 'APPROVED',
      user: {
        OR: [
          { blocksMade: { some: { blockedId: userId } } },
          { blocksReceived: { some: { blockerId: userId } } },
        ],
      },
    },
    select: { id: true },
  });
  return Boolean(attendee);
}
