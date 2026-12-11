import { enumQuery, idParam, json, operation } from './swagger.helpers';

/** invites operations. Values are unchanged from the single-file contract. */
export const invitesPaths = {
    '/invites': {
      get: operation('Invites', 'List invitations', {
        auth: 'member',
        params: [enumQuery('type', ['received', 'sent'], 'Defaults to received.')],
        responses: { 200: json('Invitations with participant and event summaries.') },
        errors: [401],
      }),
      post: operation('Invites', 'Send an event or plan invitation', {
        auth: 'member',
        description:
          'A pair is capped at five invitations per 24 hours in either direction; a pending invitation blocks duplicates.',
        body: 'SendInviteRequest',
        responses: { 201: json('Invitation created and the recipient notified.') },
        errors: [400, 401, 403, 404, 409, 429],
      }),
    },

    '/invites/{id}/accept': {
      patch: operation('Invites', 'Accept an invitation and unlock chat', {
        auth: 'member',
        params: [idParam],
        responses: { 200: json('Invitation accepted; the conversation is available.') },
        errors: [401, 409],
      }),
    },

    '/invites/{id}/decline': {
      patch: operation('Invites', 'Decline an invitation', {
        auth: 'member',
        params: [idParam],
        responses: { 200: json('Invitation declined.') },
        errors: [401, 404, 409],
      }),
    },
};
