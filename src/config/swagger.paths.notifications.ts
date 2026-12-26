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

    '/notifications/push/vapid-key': {
      get: operation('Notifications', 'Get VAPID public key for Web Push subscriptions', {
        auth: 'member',
        responses: { 200: json('Push enabled status and VAPID public key.') },
        errors: [401],
      }),
    },

    '/notifications/push/subscribe': {
      post: operation('Notifications', 'Register a Web Push or FCM device subscription', {
        auth: 'member',
        body: 'JsonObject',
        responses: { 201: json('Push subscription saved.') },
        errors: [400, 401],
      }),
      delete: operation('Notifications', 'Remove a Web Push or FCM device subscription', {
        auth: 'member',
        body: 'JsonObject',
        responses: { 200: json('Push subscription removed.') },
        errors: [400, 401],
      }),
    },
};
