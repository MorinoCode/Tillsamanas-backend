import { idParam, json, operation } from './swagger.helpers';

/** notifications operations. Values are unchanged from the single-file contract. */
export const notificationsPaths = {
    '/notifications': {
      get: operation('Notifications', 'List the caller’s notifications', {
        auth: 'member',
        responses: { 200: json('The 50 newest notifications plus unreadCount.') },
        errors: [401],
      }),
    },

    '/notifications/{id}/read': {
      patch: operation('Notifications', 'Mark one notification read', {
        auth: 'member',
        params: [idParam],
        responses: { 200: json('Notification marked read.') },
        errors: [401, 404],
      }),
    },

    '/notifications/read-all': {
      post: operation('Notifications', 'Mark every notification read', {
        auth: 'member',
        responses: { 200: json('All notifications marked read.') },
        errors: [401],
      }),
    },
};
