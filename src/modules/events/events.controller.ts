import { attendeeHandlers } from './events.attendees';
import { readHandlers } from './events.read';
import { rsvpHandlers } from './events.rsvp';
import { writeHandlers } from './events.write';

/**
 * The HTTP surface is assembled from domain fragments so each file stays
 * reviewable. The exported shape and key order are unchanged.
 */
export const EventsController = {
  listEvents: readHandlers.listEvents,
  getEventById: readHandlers.getEventById,
  createEvent: writeHandlers.createEvent,
  updateEvent: writeHandlers.updateEvent,
  cancelEvent: writeHandlers.cancelEvent,
  toggleRSVP: rsvpHandlers.toggleRSVP,
  approveAttendee: attendeeHandlers.approveAttendee,
  declineAttendee: attendeeHandlers.declineAttendee,
  calendar: readHandlers.calendar,
};
