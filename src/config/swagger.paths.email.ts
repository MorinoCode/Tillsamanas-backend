import { enumQuery, htmlOrJson, operation, stringQuery, text } from './swagger.helpers';

/** email operations. Values are unchanged from the single-file contract. */
export const emailPaths = {
    '/email/preferences': {
      get: operation('Email', 'Render email preferences from a capability link', {
        auth: 'capability',
        description: 'Answers HTML by default and JSON when Accept prefers application/json.',
        params: [
          stringQuery('token', 'Signed preferences token.'),
          enumQuery('lang', ['fa', 'sv', 'en']),
        ],
        responses: {
          200: htmlOrJson('Preferences page or the preferences JSON.'),
          404: { $ref: '#/components/responses/NotFoundHtml' },
        },
      }),
      post: operation('Email', 'Save email preferences', {
        auth: 'capability',
        params: [
          stringQuery('token', 'Capability token when the form/JSON body has no token.'),
          enumQuery('lang', ['fa', 'sv', 'en']),
        ],
        body: { schema: 'EmailPreferencesUpdate', media: ['application/json', 'application/x-www-form-urlencoded'] },
        bodyRequired: false,
        responses: {
          200: htmlOrJson('Saved preferences page or JSON.'),
          404: { $ref: '#/components/responses/NotFoundHtml' },
        },
      }),
    },

    '/email/unsubscribe': {
      get: operation('Email', 'Render the unsubscribe confirmation page', {
        auth: 'capability',
        description: 'Read-only: link scanners and prefetchers must not change state.',
        params: [
          stringQuery('token', 'Signed unsubscribe token.'),
          enumQuery('lang', ['fa', 'sv', 'en']),
        ],
        responses: {
          200: text('Unsubscribe confirmation page.', 'text/html'),
          404: { $ref: '#/components/responses/NotFoundHtml' },
        },
      }),
      post: operation('Email', 'One-click unsubscribe (RFC 8058)', {
        auth: 'capability',
        description:
          'Mail clients send List-Unsubscribe=One-Click here and require a 2xx. Unsubscribing twice is success.',
        params: [
          stringQuery('token', 'Signed unsubscribe token when the body has no form token.'),
          enumQuery('lang', ['fa', 'sv', 'en']),
        ],
        body: { schema: 'UnsubscribeRequest', media: ['application/json', 'application/x-www-form-urlencoded'] },
        bodyRequired: false,
        responses: {
          200: htmlOrJson('Unsubscribed page or JSON.'),
          404: { $ref: '#/components/responses/NotFoundHtml' },
        },
      }),
    },
};
