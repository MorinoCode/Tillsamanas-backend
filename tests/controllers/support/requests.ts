import request from 'supertest';

import { app, config } from './context';

/** Build a signed email-provider callback against the real webhook router. */
export function signedWebhook(body: object): request.Test {
  return request(app)
    .post('/api/v1/webhooks/email')
    .set('x-webhook-secret', config.mail.webhookSecret)
    .send(body);
}
