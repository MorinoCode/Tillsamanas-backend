import { Router } from 'express';
import { ModerationController } from './moderation.controller';
import { authLimiter } from '../../middlewares/rateLimit';
import {
  moderatorLoginOriginGuard,
  moderatorNetworkGuard,
  requireModerator,
  requireRecentReauth,
} from '../../middlewares/moderatorAuth';

const router = Router();

// Network allowlist applies even to login. The route is intentionally separate
// from member auth and is not linked from the public web app.
router.use(moderatorNetworkGuard);
router.post('/auth/login', moderatorLoginOriginGuard as any, authLimiter, ModerationController.login as any);
// The password check only earns this short-lived challenge. It cannot create a
// session or return a moderator token.
router.post('/auth/mfa', moderatorLoginOriginGuard as any, authLimiter, ModerationController.mfa as any);

// The console shell is static and carries no data. It is still behind the
// network allowlist, but it must not require a moderator token: the shell is
// what a moderator signs in through, and the browser then calls this API
// directly from the operator's IP.
router.get('/console', ModerationController.consoleHtml as any);
router.get('/console.css', ModerationController.consoleCss as any);
router.get('/console.js', ModerationController.consoleScript as any);

router.use(requireModerator as any);
router.post('/auth/reauth', authLimiter, ModerationController.reauth as any);
router.post('/auth/logout', ModerationController.logout as any);
router.get('/auth/sessions', ModerationController.sessions as any);
router.post('/auth/sessions/revoke-others', ModerationController.revokeOtherSessions as any);
router.post('/auth/sessions/:id/revoke', ModerationController.revokeSession as any);
router.get('/me', ModerationController.me as any);
router.get('/reports', ModerationController.listReports as any);
router.get('/reports/:id', ModerationController.getReport as any);
router.get('/reports/:id/evidence', ModerationController.reportEvidence as any);
router.post('/reports/:id/read', ModerationController.readReport as any);
router.post('/reports/:id/resolve', requireRecentReauth as any, ModerationController.resolveReport as any);
router.post('/reports/:id/dismiss', requireRecentReauth as any, ModerationController.dismissReport as any);
router.get('/host-reviews', ModerationController.listHostReviews as any);
router.post('/host-reviews/:id/:decision(approve|reject)', requireRecentReauth as any, ModerationController.decideHostReview as any);
router.post('/messages/:id/hide', requireRecentReauth as any, ModerationController.hideMessage as any);
router.post('/messages/:id/restore', requireRecentReauth as any, ModerationController.restoreMessage as any);
router.post('/events/:id/hide', requireRecentReauth as any, ModerationController.hideEvent as any);
router.post('/events/:id/restore', requireRecentReauth as any, ModerationController.restoreEvent as any);
// Read-only lookup; the suspend/unsuspend routes below still require step-up.
router.get('/users', ModerationController.searchMembers as any);
router.post('/users/:id/suspend', requireRecentReauth as any, ModerationController.suspendUser as any);
router.post('/users/:id/unsuspend', requireRecentReauth as any, ModerationController.unsuspendUser as any);
router.get('/actions', ModerationController.actions as any);
router.get('/stats', ModerationController.stats as any);
router.get('/appeals', ModerationController.listAppeals as any);
router.get('/appeals/:id', ModerationController.getAppeal as any);
router.post('/appeals/:id/:decision(accept|reject)', requireRecentReauth as any, ModerationController.decideAppeal as any);
router.get('/auth-events', ModerationController.authEvents as any);

export const moderationRoutes = router;