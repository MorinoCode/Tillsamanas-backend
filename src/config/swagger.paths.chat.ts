import { idParam, intQuery, json, operation, query } from './swagger.helpers';

/** chat operations. Values are unchanged from the single-file contract. */
export const chatPaths = {
    '/chat/conversations': {
      get: operation('Chat', 'List the caller’s unlocked conversations', {
        auth: 'member',
        description:
          'Includes participant summary, unread count, last visible message, block state and event context. Limited to 100 conversations.',
        responses: { 200: json('Conversation summaries ordered by updatedAt descending.') },
        errors: [401],
      }),
    },

    '/chat/conversations/{id}/messages': {
      get: operation('Chat', 'Read a conversation page and mark incoming messages read', {
        auth: 'member',
        params: [
          idParam,
          intQuery('limit', { min: 1, max: 100, default: 50 }),
          query('before', { type: 'string', format: 'date-time' }, 'ISO-8601 cursor; returns messages older than this instant.'),
        ],
        responses: {
          200: json('Newest page in chronological order, with hasMore and nextCursor.'),
        },
        errors: [400, 401, 403, 404],
      }),
      post: operation('Chat', 'Send a message to an accepted conversation', {
        auth: 'member',
        description:
          'Locked until the invitation is ACCEPTED. A clientMessageId makes retries idempotent (200 instead of 201).',
        params: [idParam],
        body: 'SendMessageRequest',
        responses: {
          200: json('Existing message returned for an idempotent retry.'),
          201: json('Message created and broadcast to the conversation room.'),
        },
        errors: [400, 401, 403, 404, 410, 429],
      }),
    },
};
