import { Router } from 'express';
import { EmailPreferencesController } from './email.controller';

const router = Router();

// Capability URLs: the signed token is the credential. No member session is
// required because the link must work from an email client.
router.get('/preferences', EmailPreferencesController.show);
router.post('/preferences', EmailPreferencesController.update);

// RFC 8058 one-click unsubscribe. GET only renders a confirmation page; the
// POST is what a mail client sends with `List-Unsubscribe=One-Click`.
router.get('/unsubscribe', EmailPreferencesController.showUnsubscribe);
router.post('/unsubscribe', EmailPreferencesController.unsubscribe);

export const emailRoutes = router;
