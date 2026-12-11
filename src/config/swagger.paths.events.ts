import { enumQuery, idParam, intQuery, json, listCursor, operation, stringQuery, text, userIdParam } from './swagger.helpers';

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
