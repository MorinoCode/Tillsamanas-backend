import type { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { findCity } from '../../data/cities';
import { containsPrivateVenue } from '../../utils/privateLocation';
import { isOfficialHostEmail } from '../../utils/officialHost';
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
  swishNumber?: string | null;
  swishRecipient?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  host: { name: string; avatarUrl: string; isVerified: boolean; deletedAt: Date | null };
  _count?: { attendees: number };
};

/** Exactly the columns `cardOf` needs, plus the approved guest count. */
export const EVENT_CARD_SELECT = {
  id: true,
  title: true,
  persianTitle: true,
  category: true,
  startsAt: true,
  endsAt: true,
  city: true,
  venue: true,
  priceSEK: true,
  isFree: true,
  imageUrl: true,
  spotsLeft: true,
  description: true,
  createdAt: true,
  updatedAt: true,
  cancelledAt: true,
  cancelledReason: true,
  hiddenAt: true,
  isDemo: true,
  hostId: true,
  joinPolicy: true,
  publicArea: true,
  privateVenue: true,
  privateVenueHistory: true,
  privateDetails: true,
  swishNumber: true,
  swishRecipient: true,
  latitude: true,
  longitude: true,
  host: { select: { name: true, avatarUrl: true, isVerified: true, deletedAt: true } },
  _count: { select: { attendees: { where: { status: 'APPROVED' } } } },
} as const satisfies Prisma.EventSelect;

export function cardOf(event: EventRow, attendeeCount: number, viewer: EventViewer = {}) {
  const canSeePrivate = canSeePrivateEventDetails(viewer);
  const publicCopy = publicEventCopy(event, canSeePrivate);
  const cityCoords = findCity(event.city);
  const hasPrivateLocation = Boolean(
    event.privateVenue || (event.privateVenueHistory && event.privateVenueHistory.length > 0)
  );
  // Never expose custom event coordinates to guests/unapproved viewers when the
  // event carries a private venue; fall back to the approximate city centre.
  const exposeExactCoords = canSeePrivate || !hasPrivateLocation;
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
    latitude: (exposeExactCoords ? event.latitude : null) ?? cityCoords?.latitude ?? null,
    longitude: (exposeExactCoords ? event.longitude : null) ?? cityCoords?.longitude ?? null,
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
          ...(event.priceSEK > 0 && event.swishNumber
            ? {
                swishNumber: event.swishNumber,
                swishRecipient: event.swishRecipient ?? null,
              }
            : {}),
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

/** Category reserved for events the Tillsamanas team hosts itself. */
export const EXCLUSIVE_EVENT_CATEGORY = 'EXCLUSIVE';

/** Response body when a host outside OFFICIAL_HOST_DOMAINS tries to use it. */
export const EXCLUSIVE_CATEGORY_DENIED = {
  success: false,
  code: 'EXCLUSIVE_CATEGORY_RESERVED',
  message: 'The exclusive category is reserved for Tillsamanas events.',
} as const;

/** Official platform accounts alone may publish in the exclusive category. */
export function canHostExclusive(host: { email: string | null }): boolean {
  return isOfficialHostEmail(host.email);
}

export async function loadHost(userId: string) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      isVerified: true,
      canHostOverride: true,
      isDemo: true,
      deletedAt: true,
    },
  });
}

export async function isBlockedPair(a: string, b: string): Promise<boolean> {
  if (a === b) return false;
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
