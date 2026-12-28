import { attendeeHandlers } from './events.attendees';
import { bookmarkHandlers } from './events.bookmarks';
import { eventChatHandlers } from './events.chat';
import { deleteEventPermanently } from './events.delete';
import { calendarFeedHandlers } from './events.feeds';
import { listMyEvents } from './events.mine';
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
  deleteEventPermanently,
  listMyEvents,
  toggleRSVP: rsvpHandlers.toggleRSVP,
  approveAttendee: attendeeHandlers.approveAttendee,
  declineAttendee: attendeeHandlers.declineAttendee,
  removeAttendee: attendeeHandlers.removeAttendee,
  checkInAttendee: attendeeHandlers.checkInAttendee,
  calendar: readHandlers.calendar,
  publicCalendarFeed: calendarFeedHandlers.publicCalendarFeed,
  personalCalendarLink: calendarFeedHandlers.personalCalendarLink,
  personalCalendarFeed: calendarFeedHandlers.personalCalendarFeed,
  listEventChat: eventChatHandlers.listEventChat,
  sendEventChatMessage: eventChatHandlers.sendEventChatMessage,
  listEventComments: eventChatHandlers.listEventComments,
  sendEventComment: eventChatHandlers.sendEventComment,
  editEventMessage: eventChatHandlers.editEventMessage,
  deleteEventMessage: eventChatHandlers.deleteEventMessage,
  muteEvent: eventChatHandlers.muteEvent,
  unmuteEvent: eventChatHandlers.unmuteEvent,
  joinWaitlist: waitlistHandlers.joinWaitlist,
  leaveWaitlist: waitlistHandlers.leaveWaitlist,
  listBookmarks: bookmarkHandlers.listBookmarks,
  bookmarkEvent: bookmarkHandlers.bookmarkEvent,
  unbookmarkEvent: bookmarkHandlers.unbookmarkEvent,
};
