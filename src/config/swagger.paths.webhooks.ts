import { json, operation } from './swagger.helpers';

/** webhooks operations. Values are unchanged from the single-file contract. */
export const webhooksPaths = {
    '/webhooks/email': {
      post: operation('Webhooks', 'Accept a provider bounce, complaint or delivery receipt', {
        auth: 'webhook',
        description:
          'Disabled unless a webhook secret is configured. Bounces and complaints suppress the address permanently and alert operations; delivery receipts are acknowledged without state.',
        body: 'WebhookEmailEvent',
        responses: { 200: json('Event accepted, ignored or already recorded.') },
        errors: [400, 401, 503],
      }),
    },
};
