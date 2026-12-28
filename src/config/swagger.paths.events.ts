import { enumQuery, idParam, intQuery, json, listCursor, operation, stringQuery, text, userIdParam } from './swagger.helpers';

const messageIdParam = { ...idParam, name: 'messageId' };

/** events operations. Values are unchanged from the single-file contract. */
export const eventsPaths = {
    '/events': {
      get: operation('Events', 'List the public event feed', {
        auth: 'optional-member',
        description:
          'Upcoming-only by default; cancelled events stay visible. Signed-in members get blocked-pair filtering and private details for events they host or attend.',
        params: [
          stringQuery('city', 'City name, or All.'),
          stringQuery('category', 'Category code, or ALL.'),
          enumQuery('tab', ['my_events'], 'With a member credential, restrict to events they attend.'),
          enumQuery('scope', ['upcoming', 'past'], 'Defaults to upcoming.'),
          enumQuery('when', ['today', 'weekend'], 'Upcoming only, in Swedish time. The weekend starts Friday at 17:00.'),
          enumQuery('free', ['1'], 'Only events that cost nothing.'),
          stringQuery('q', 'Case-insensitive title, Persian title or venue search (max 80 characters).'),
          intQuery('limit', { min: 1, max: 100, default: 50 }),
          listCursor,
        ],
        responses: { 200: json('Event cards with paging metadata.') },
        errors: [400],
      }),
      post: operation('Events', 'Create an event', {
        auth: 'member',
        body: 'CreateEventRequest',
        responses: { 201: json('Created event.') },
        errors: [400, 401, 403],
      }),
    },

    '/events/{id}': {
      get: operation('Events', 'Get an event by id', {
        auth: 'optional-member',
        params: [idParam],
        responses: { 200: json('Event detail, with private fields only for the host or an approved attendee.') },
        errors: [404],
      }),
      patch: operation('Events', 'Update an event the caller hosts', {
        auth: 'member',
        params: [idParam],
        body: 'UpdateEventRequest',
        responses: { 200: json('Updated event; attendees are notified of changed fields.') },
        errors: [400, 401, 403, 404, 409],
      }),
      delete: operation('Events', 'Cancel an event the caller hosts', {
        auth: 'member',
        params: [idParam],
        responses: { 200: json('Event cancelled and attendees notified.') },
        errors: [400, 401, 403, 404, 409],
      }),
    },

    '/events/{id}/attendees/{userId}/approve': {
      post: operation('Events', 'Approve a pending attendance request', {
        auth: 'member',
        description: 'Only the host may decide; capacity is re-checked under the event lock.',
        params: [idParam, userIdParam],
        body: 'AttendeeDecisionRequest',
        bodyRequired: false,
        responses: { 200: json('Attendance approved; the guest is notified.') },
        errors: [400, 401, 403, 404, 409],
      }),
    },

    '/events/{id}/attendees/{userId}/decline': {
      post: operation('Events', 'Decline a pending attendance request', {
        auth: 'member',
        params: [idParam, userIdParam],
        body: 'AttendeeDecisionRequest',
        bodyRequired: false,
        responses: { 200: json('Attendance declined; the guest is notified.') },
        errors: [400, 401, 403, 404, 409],
      }),
    },

    '/events/{id}/attendees/{userId}/checkin': {
      post: operation('Events', 'Toggle host check-in for an approved attendee', {
        auth: 'member',
        params: [idParam, userIdParam],
        responses: { 200: json('Updated check-in timestamp.') },
        errors: [401, 403, 404, 409],
      }),
    },

    '/events/{id}/attendees/{userId}/remove': {
      post: operation('Events', 'Remove an approved guest', {
        auth: 'member',
        description:
          'Host only. The guest loses the private details and the chat and cannot join again; the freed spot goes to the waitlist.',
        params: [idParam, userIdParam],
        body: 'AttendeeDecisionRequest',
        bodyRequired: false,
        responses: { 200: json('Guest removed and notified.') },
        errors: [400, 401, 403, 404, 409],
      }),
    },

    '/events/{id}/permanent': {
      delete: operation('Events', 'Permanently delete an event nobody joined', {
        auth: 'member',
        description:
          'Host only. Refused with EVENT_HAS_GUESTS once anyone joined or asked to join, and with EVENT_UNDER_MODERATION for a hidden or reported event.',
        params: [idParam],
        responses: { 200: json('Event deleted.') },
        errors: [401, 403, 404, 409],
      }),
    },

    '/events/mine': {
      get: operation('Events', "List the caller's own events", {
        auth: 'member',
        params: [
          enumQuery('tab', ['going', 'hosting', 'waiting', 'saved', 'past'], 'Required list.'),
          listCursor,
        ],
        responses: { 200: json('Event cards with the caller relation and paging metadata.') },
        errors: [400, 401],
      }),
    },

    '/events/bookmarks': {
      get: operation('Events', 'List events bookmarked by the caller', {
        auth: 'member',
        responses: { 200: json('Bookmarked event cards and IDs.') },
        errors: [401],
      }),
    },

    '/events/calendar.ics': {
      get: operation('Events', 'Public live WebCal/ICS calendar feed', {
        auth: 'public',
        params: [
          stringQuery('city', 'Optional Swedish city filter.'),
          enumQuery('lang', ['fa', 'sv', 'en'], 'Language for event links.'),
        ],
        responses: { 200: text('RFC 5545 multi-event calendar feed.', 'text/calendar') },
        errors: [],
      }),
    },

    '/events/my-calendar/link': {
      get: operation('Events', 'Get signed WebCal/HTTPS links for the caller’s events', {
        auth: 'member',
        params: [enumQuery('lang', ['fa', 'sv', 'en'], 'Language for event links.')],
        responses: { 200: json('Signed WebCal and HTTPS feed URLs.') },
        errors: [401],
      }),
    },

    '/events/my-calendar.ics': {
      get: operation('Events', 'Signed personal live WebCal/ICS calendar feed', {
        auth: 'capability',
        params: [enumQuery('lang', ['fa', 'sv', 'en'], 'Language for event links.')],
        responses: { 200: text('RFC 5545 personal calendar feed.', 'text/calendar') },
        errors: [401],
      }),
    },

    '/events/{id}/bookmark': {
      post: operation('Events', 'Bookmark an event', {
        auth: 'member',
        params: [idParam],
        responses: { 201: json('Event bookmarked.') },
        errors: [401, 404],
      }),
      delete: operation('Events', 'Remove an event bookmark', {
        auth: 'member',
        params: [idParam],
        responses: { 200: json('Bookmark removed.') },
        errors: [401],
      }),
    },

    '/events/{id}/waitlist': {
      post: operation('Events', 'Join the waitlist for a full event', {
        auth: 'member',
        params: [idParam],
        responses: { 201: json('Added to waitlist.') },
        errors: [401, 403, 404, 409],
      }),
      delete: operation('Events', 'Leave the waitlist for an event', {
        auth: 'member',
        params: [idParam],
        responses: { 200: json('Removed from waitlist.') },
        errors: [401],
      }),
    },

    '/events/{id}/calendar.ics': {
      get: operation('Events', 'Download an event calendar file', {
        auth: 'optional-member',
        params: [idParam],
        responses: {
          200: text('RFC 5545 calendar attachment.', 'text/calendar'),
        },
        errors: [404],
      }),
    },

    '/events/{id}/chat': {
      get: operation('Events', 'List messages in the event group chat', {
        auth: 'member',
        description:
          'Available only to the host and approved attendees. Becomes read-only 24 hours after the event ends or when cancelled.',
        params: [
          idParam,
          intQuery('limit', { min: 1, max: 100, default: 50 }),
          stringQuery('before', 'ISO timestamp cursor for older messages.'),
        ],
        responses: { 200: json('Event group chat messages and archive status.') },
        errors: [400, 401, 403, 404],
      }),
      post: operation('Events', 'Send a message to the event group chat', {
        auth: 'member',
        params: [idParam],
        body: 'SendEventMessageRequest',
        responses: { 201: json('Created event group chat message.') },
        errors: [400, 401, 403, 404, 409],
      }),
    },

    '/events/{id}/comments': {
      get: operation('Events', 'List public comments on an event', {
        auth: 'member',
        description: 'Open to every member who can see the event, before joining.',
        params: [
          idParam,
          intQuery('limit', { min: 1, max: 100, default: 50 }),
          stringQuery('before', 'ISO timestamp cursor for older comments.'),
        ],
        responses: { 200: json('Public comments and archive status.') },
        errors: [400, 401, 404],
      }),
      post: operation('Events', 'Post a public comment on an event', {
        auth: 'member',
        params: [idParam],
        body: 'SendEventMessageRequest',
        responses: { 201: json('Created comment.') },
        errors: [400, 401, 404, 409],
      }),
    },

    '/events/{id}/messages/{messageId}': {
      patch: operation('Events', 'Edit an own chat message or comment', {
        auth: 'member',
        description: 'Author only, within 15 minutes of sending.',
        params: [idParam, messageIdParam],
        body: 'EditEventMessageRequest',
        responses: { 200: json('Edited message.') },
        errors: [400, 401, 403, 404, 409],
      }),
      delete: operation('Events', 'Delete a chat message or comment', {
        auth: 'member',
        description: 'The author or the event host. A placeholder stays in the conversation.',
        params: [idParam, messageIdParam],
        responses: { 200: json('Deleted message placeholder.') },
        errors: [401, 404],
      }),
    },

    '/events/{id}/mute': {
      put: operation('Events', 'Mute message notifications for an event', {
        auth: 'member',
        params: [idParam],
        responses: { 200: json('Mute state.') },
        errors: [401, 404],
      }),
      delete: operation('Events', 'Unmute message notifications for an event', {
        auth: 'member',
        params: [idParam],
        responses: { 200: json('Mute state.') },
        errors: [401],
      }),
    },

    '/events/{id}/rsvp': {
      post: operation('Events', 'Join or leave an event (toggle RSVP)', {
        auth: 'member',
        description:
          'OPEN events approve immediately; APPROVAL events create a PENDING request; INVITE_ONLY events require an invitation.',
        params: [idParam],
        responses: { 200: json('New RSVP status.') },
        errors: [401, 403, 404, 409],
      }),
    },
};
