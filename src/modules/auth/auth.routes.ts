import { Router } from 'express';
import { AuthController } from './auth.controller';
import {
  authLimiter,
  emailLimiter,
  messageLimiter,
  securityLimiter,
  sessionLimiter,
} from '../../middlewares/rateLimit';
import { requireAccount } from '../../middlewares/auth';
import { memberAuthOriginGuard } from '../../middlewares/moderatorAuth';

const router = Router();

// Public, cache-free capability probe. The website reads this once at boot to
// select cookie or body refresh; the value is the API's own enforced policy.
router.get('/capabilities', AuthController.capabilities);

// bcrypt is intentionally expensive, so unauthenticated auth endpoints are
// throttled per IP before they ever reach the controller.
router.post('/register', memberAuthOriginGuard, authLimiter, AuthController.register);
router.post('/login', memberAuthOriginGuard, authLimiter, AuthController.login);
router.post('/google', memberAuthOriginGuard, authLimiter, AuthController.googleLogin);
router.post('/apple', memberAuthOriginGuard, authLimiter, AuthController.appleLogin);
// Sending mail is the expensive part; these are throttled tighter than sign-in.
router.post('/forgot-password', emailLimiter, AuthController.forgotPassword);
router.post('/reset-password', authLimiter, AuthController.resetPassword);
router.post('/verify-email', authLimiter, AuthController.verifyEmail);
router.post('/resend-verification', emailLimiter, requireAccount as any, AuthController.resendVerification as any);
router.post('/accept-guidelines', requireAccount as any, messageLimiter, AuthController.acceptGuidelines as any);
// Authenticated account security. Per-user, not per-IP: a shared NAT must not
// turn one member's password changes into a lockout for everyone else.
router.post(
  '/change-password',
  requireAccount as any,
  securityLimiter,
  AuthController.changePassword as any
);
// The link is public; the one-time token is the capability.
router.post('/confirm-email-change', authLimiter, AuthController.confirmEmailChange as any);
// Sessions: the short-lived access token is renewed with the rotating refresh token.
router.post('/refresh', sessionLimiter, AuthController.refresh);
// Logout is deliberately public: it authenticates with the refresh token, so a
// user whose 15-minute access token already expired can still revoke the
// session. It is idempotent and leaks nothing about whether the token existed.
router.post('/logout', sessionLimiter, AuthController.logout as any);
router.post('/logout-all', requireAccount as any, securityLimiter, AuthController.logoutAll as any);

export const authRoutes = router;
