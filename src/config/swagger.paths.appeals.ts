import { enumQuery, htmlOrJson, operation, stringQuery, text } from './swagger.helpers';

/** appeals operations. Values are unchanged from the single-file contract. */
export const appealsPaths = {
    '/appeals': {
      get: operation('Appeals', 'Render the suspension-appeal page from an email link', {
        auth: 'capability',
        description:
          'Public by design: suspension revokes every member session, so the signed token is the capability. Answers 409 with the not-suspended page when no active suspension exists.',
        params: [
          stringQuery('token', 'Signed appeal token.'),
          enumQuery('lang', ['fa', 'sv', 'en'], 'Page language; English when omitted.'),
        ],
        responses: {
          200: text('Appeal form page.', 'text/html'),
          404: text('The token is invalid or expired.', 'text/html'),
          409: text('The account is not currently suspended.', 'text/html'),
        },
      }),
      post: operation('Appeals', 'Submit a suspension appeal', {
        auth: 'capability',
        description:
          'Database-enforced limits: one appeal per member per 24 hours and three per seven days. JSON clients receive JSON errors; other clients receive the localized HTML page with the matching status.',
        params: [
          stringQuery('token', 'Signed suspension appeal token when the form body has no token.'),
          enumQuery('lang', ['fa', 'sv', 'en']),
        ],
        body: { schema: 'AppealSubmission', media: ['application/json', 'application/x-www-form-urlencoded'] },
        responses: {
          201: htmlOrJson('Appeal stored (or the submitted page).'),
        },
        errors: [400, 404, 409, 429],
      }),
    },
};
