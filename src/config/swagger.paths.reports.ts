import { json, operation } from './swagger.helpers';

/** reports operations. Values are unchanged from the single-file contract. */
export const reportsPaths = {
    '/reports': {
      post: operation('Reports', 'Report a profile, message or event', {
        auth: 'member',
        description:
          'Limited to 10 reports per member per rolling 24 hours. A message can only be reported by a conversation participant.',
        body: 'CreateReportRequest',
        responses: { 201: json('Report id and status.') },
        errors: [400, 401, 404, 429],
      }),
    },
};
