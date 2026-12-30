import { idParam, intQuery, json, operation, query, stringQuery } from './swagger.helpers';

/** users operations. Values are unchanged from the single-file contract. */
export const usersPaths = {
    '/users/{id}': {
      get: operation('Users', 'Get a member profile', {
        auth: 'member',
        description:
          'Returns 404 when the profile is private to this caller or the other member blocked the caller, so the id is not confirmed.',
        params: [idParam],
        responses: { 200: json('Public profile fields, block state and latest shared event.') },
        errors: [401, 404],
      }),
    },

    '/users/{id}/block': {
      delete: operation('Users', 'Unblock a member', {
        auth: 'member',
        params: [idParam],
        responses: { 200: json('Member unblocked.') },
        errors: [401],
      }),
      post: operation('Users', 'Block a member', {
        auth: 'member',
        description:
          'Also removes shared upcoming attendance in both directions, so a block stops more than new chat.',
        params: [idParam],
        responses: { 201: json('Member blocked.') },
        errors: [400, 401, 404],
      }),
    },

    '/users/me': {
      get: operation('Users', 'Read the caller’s full profile', {
        auth: 'member',
        responses: {
          200: json(
            'Full profile with parsed photos/languages/interests, eventsJoinedCount, and canHostExclusive (true only for hosts on OFFICIAL_HOST_DOMAINS).'
          ),
        },
        errors: [401, 404],
      }),
      put: operation('Users', 'Update the caller’s profile', {
        auth: 'member',
        params: [],
        body: 'UpdateProfileRequest',
        responses: { 200: json('Updated serialized profile, including canHostExclusive.') },
        errors: [400, 401],
      }),
      delete: operation('Users', 'Delete the caller’s account (anonymous tombstone)', {
        auth: 'member',
        description:
          'Upcoming hosted events are cancelled first; shared conversations remain readable without this member’s messages.',
        body: 'DeleteAccountRequest',
        responses: { 200: json('Account deleted.') },
        errors: [400, 401, 403, 404, 503],
      }),
    },

    '/users/me/blocks': {
      get: operation('Users', 'List members the caller blocked', {
        auth: 'member',
        responses: { 200: json('Blocked member summaries with blockedAt.') },
        errors: [401],
      }),
    },

    '/users/me/following': {
      get: operation('Users', 'List hosts the caller follows', {
        auth: 'member',
        responses: { 200: json('Followed hosts and IDs.') },
        errors: [401],
      }),
    },

    '/users/{id}/follow': {
      post: operation('Users', 'Follow a host for new event alerts', {
        auth: 'member',
        params: [idParam],
        responses: { 201: json('Host followed.') },
        errors: [400, 401, 404],
      }),
      delete: operation('Users', 'Unfollow a host', {
        auth: 'member',
        params: [idParam],
        responses: { 200: json('Host unfollowed.') },
        errors: [401],
      }),
    },

    '/users/me/email-change': {
      post: operation('Users', 'Request a two-sided email change', {
        auth: 'member',
        description:
          'Always answers the same shape after the password is verified, so another address’s ownership is not observable.',
        body: 'EmailChangeRequest',
        responses: { 200: json('Confirmation links queued if the change can proceed.') },
        errors: [400, 401, 404, 429],
      }),
    },

    '/users/me/export': {
      get: operation('Users', 'Download a machine-readable account export', {
        auth: 'member',
        description: 'Returned as an attachment; the body is the member’s account, events, RSVPs, invites and conversations.',
        responses: {
          200: {
            description: 'JSON export attachment.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/JsonObject' } } },
          },
        },
        errors: [401, 404],
      }),
    },

    '/users/me/host-review': {
      post: operation('Users', 'Request a manual host review', {
        auth: 'member',
        description:
          'One request per member per 24 hours. A pending request returns 200 with its existing id; a new request returns 202.',
        body: 'HostReviewRequest',
        bodyRequired: false,
        responses: {
          200: json('A manual review is already pending.'),
          202: json('Review request queued.'),
        },
        errors: [400, 401, 409, 429],
      }),
    },

    '/users/me/sessions': {
      get: operation('Users', 'List the caller’s member sessions', {
        auth: 'member',
        responses: { 200: json('Session inventory with current-session marker.') },
        errors: [401],
      }),
    },

    '/users/me/sessions/{id}': {
      delete: operation('Users', 'Revoke one member session', {
        auth: 'member',
        description: 'Another member’s session id and an unknown id both return 404.',
        params: [idParam],
        responses: { 200: json('Session revoked and whether it was the current session.') },
        errors: [401, 404],
      }),
    },

    '/users/me/sessions/revoke-others': {
      post: operation('Users', 'Revoke every other member session', {
        auth: 'member',
        responses: { 200: json('Revoked count.') },
        errors: [401],
      }),
    },

    '/users/nearby': {
      get: operation('Users', 'Discover members nearby', {
        auth: 'member',
        description:
          'The viewer’s stored city is the default origin. Supplying only one coordinate falls back to the stored pair rather than inventing a point.',
        params: [
          query('lat', { type: 'number', minimum: -90, maximum: 90 }, 'Both lat and lng are required to override the origin.'),
          query('lng', { type: 'number', minimum: -180, maximum: 180 }),
          query('radius', { type: 'number', minimum: 1, maximum: 500, default: 50 }, 'Kilometres.'),
          intQuery('limit', { min: 1, max: 200, default: 24 }),
          intQuery('offset', { min: 0, default: 0 }),
          stringQuery('cursor', 'Opaque keyset cursor returned as nextCursor.'),
          stringQuery('city', 'City name, or All.'),
          query('going_only', { type: 'boolean', default: false }),
        ],
        responses: {
          200: json('Sorted member summaries with distanceKm; locationUnknown=true when the viewer has no stored origin.'),
        },
        errors: [401],
      }),
    },

    '/users/preview': {
      get: operation('Users', 'Member cards for guests', {
        description:
          'The newest members who are adults, have a city and are not in private mode, suspended, deleted or demo accounts. Only the fields printed on the card are returned; there is no id and no paging.',
        responses: { 200: json('Up to 12 cards: first name, avatarUrl, city and at most three interests.') },
      }),
    },

    '/users/random': {
      get: operation('Users', 'Sample members for signed-in discovery', {
        auth: 'member',
        params: [intQuery('limit', { min: 1, max: 20, default: 5 })],
        responses: { 200: json('Random non-private member summaries.') },
        errors: [401],
      }),
    },
};
