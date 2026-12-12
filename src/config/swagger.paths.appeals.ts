import { enumQuery, htmlOrJson, operation, stringQuery, text } from './swagger.helpers';

/** appeals operations. Values are unchanged from the single-file contract. */
export const appealsPaths = {
    '/appeals': {
      get: operation('Appeals', 'Render the suspension-appeal page from an email link', {
        auth: 'capability',
        description:
          'Public by design: suspension revokes every member session, so the signed token is the capability. Without a valid lang query the page uses the account locale, then English. Answers 409 with the not-suspended page when no active suspension exists; HTML failures get a localized 500 page.',
        params: [
          stringQuery('token', 'Signed appeal token.'),
          enumQuery('lang', ['fa', 'sv', 'en'], 'Page language; falls back to the account locale, then English.'),
        ],
        responses: {
          200: text('Appeal form, or the durable pending appeal when one exists.', 'text/html'),
          404: text('The token is invalid or expired.', 'text/html'),
          409: text('The account is not currently suspended.', 'text/html'),
          500: text('The localized retry page when storage fails.', 'text/html'),
        },
      }),
      post: operation('Appeals', 'Submit a suspension appeal', {
        auth: 'capability',
        description:
          'Database-enforced limits: one appeal per member per 24 hours and three per seven days. JSON clients receive 201 with the new id, or the matching JSON error. HTML clients use Post/Redirect/Get: a success returns 303 to the durable pending page, and a duplicate returns 303 to that page with a duplicate notice.',
        params: [
          stringQuery('token', 'Signed suspension appeal token when the form body has no token.'),
          enumQuery('lang', ['fa', 'sv', 'en']),
        ],
        body: { schema: 'AppealSubmission', media: ['application/json', 'application/x-www-form-urlencoded'] },
        responses: {
          201: htmlOrJson('Appeal stored for a JSON client.'),
          303: text('HTML success; follow to the durable pending page.', 'text/plain'),
        },
        errors: [400, 404, 409, 429],
      }),
    },
};
