import { attendeeHandlers } from './events.attendees';
import { bookmarkHandlers } from './events.bookmarks';
import { eventChatHandlers } from './events.chat';
import { calendarFeedHandlers } from './events.feeds';
import { readHandlers } from './events.read';
import { rsvpHandlers } from './events.rsvp';
import { waitlistHandlers } from './events.waitlist';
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
  checkInAttendee: attendeeHandlers.checkInAttendee,
  calendar: readHandlers.calendar,
  publicCalendarFeed: calendarFeedHandlers.publicCalendarFeed,
  personalCalendarLink: calendarFeedHandlers.personalCalendarLink,
  personalCalendarFeed: calendarFeedHandlers.personalCalendarFeed,
  listEventChat: eventChatHandlers.listEventChat,
  sendEventChatMessage: eventChatHandlers.sendEventChatMessage,
  joinWaitlist: waitlistHandlers.joinWaitlist,
  leaveWaitlist: waitlistHandlers.leaveWaitlist,
  listBookmarks: bookmarkHandlers.listBookmarks,
  bookmarkEvent: bookmarkHandlers.bookmarkEvent,
  unbookmarkEvent: bookmarkHandlers.unbookmarkEvent,
};
