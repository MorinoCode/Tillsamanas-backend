import { redactPrivateVenues } from '../utils/privateLocation';

/**
 * The single place that decides what event copy is public and what is only for
 * the host or an approved attendee. Feed, detail, ICS, invitations, profile
 * summaries and member email all call this module instead of repeating the
 * public/private branch.
 */
export interface EventVisibilityFields {
  title: string;
  persianTitle?: string | null;
  description?: string | null;
  venue?: string | null;
  publicArea?: string | null;
  city?: string | null;
  privateVenue?: string | null;
  privateVenueHistory?: string[] | null;
  privateDetails?: string | null;
  cancelledReason?: string | null;
}

export interface EventViewer {
  isHost?: boolean;
  approved?: boolean;
}

export function canSeePrivateEventDetails(viewer: EventViewer = {}): boolean {
  return Boolean(viewer.isHost || viewer.approved);
}

export function eventPrivateVenues(event: EventVisibilityFields): string[] {
  return Array.from(
    new Set(
      [event.privateVenue, ...(event.privateVenueHistory ?? [])]
        .map((venue) => venue?.trim())
        .filter((venue): venue is string => Boolean(venue))
    )
  );
}

export function redactEventText<T extends string | null | undefined>(
  value: T,
  event: EventVisibilityFields
): T {
  return redactPrivateVenues(value, eventPrivateVenues(event));
}

export function publicEventCopy(event: EventVisibilityFields, canSeePrivate = false) {
  if (canSeePrivate) {
    // The host and approved attendees may see the raw public copy. Only the
    // exact private fields are withheld from them when they are not authorized.
    return {
      title: event.title,
      persianTitle: event.persianTitle,
      venue: event.publicArea || event.venue,
      publicArea: event.publicArea || '',
      description: event.description,
      cancelledReason: event.cancelledReason ?? null,
    };
  }
  return {
    title: redactEventText(event.title, event),
    persianTitle: redactEventText(event.persianTitle, event),
    venue: redactEventText(event.publicArea || event.venue, event),
    publicArea: redactEventText(event.publicArea || '', event),
    description: redactEventText(event.description, event),
    cancelledReason: redactEventText(event.cancelledReason ?? null, event),
  };
}

export function eventIcsCopy(
  event: EventVisibilityFields,
  canSeePrivate: boolean
): { title: string; venue: string; description: string } {
  if (canSeePrivate) {
    return {
      title: event.title,
      venue: event.privateVenue || event.publicArea || event.venue || event.city || '',
      description: [event.description, event.privateDetails].filter(Boolean).join('\n\n'),
    };
  }
  const publicVenue = redactEventText(
    event.publicArea || (event.privateVenue ? event.city : event.venue) || event.city,
    event
  );
  return {
      title: redactEventText(event.title, event),
      venue: publicVenue || '',
      description: redactEventText(event.description, event) ?? '',
  };
}

/** Member-facing email is sent only to approved attendees or the host. */
export function eventEmailVenue(event: EventVisibilityFields, canSeePrivate: boolean): string {
  if (canSeePrivate) {
    return event.privateVenue || event.publicArea || event.venue || event.city || '';
  }
  return redactEventText(
    event.publicArea || (event.privateVenue ? event.city : event.venue) || event.city,
    event
  ) as string;
}
