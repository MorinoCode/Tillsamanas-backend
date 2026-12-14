import { Router } from 'express';
import { AuthController } from './auth.controller';
import { MemberMfaController } from './memberMfa.controller';
import { authLimiter, emailLimiter, securityLimiter } from '../../middlewares/rateLimit';
import { requireAuth } from '../../middlewares/auth';

const router = Router();

// Public, cache-free capability probe. The website reads this once at boot to
// select cookie or body refresh; the value is the API's own enforced policy.
router.get('/capabilities', AuthController.capabilities);

// bcrypt is intentionally expensive, so unauthenticated auth endpoints are
// throttled per IP before they ever reach the controller.
router.post('/register', authLimiter, AuthController.register);
router.post('/login', authLimiter, AuthController.login);
// Second factor. Public only because the password-gated challenge id is the
// capability; no session exists until one of these proofs succeeds.
router.post('/mfa/verify', authLimiter, MemberMfaController.verifyTotpLogin as any);
router.post('/mfa/passkey/verify', authLimiter, MemberMfaController.verifyPasskeyLogin as any);
// Enrollment and status require a live member session.
router.get('/mfa', requireAuth as any, MemberMfaController.status as any);
router.post('/mfa/totp/start', requireAuth as any, securityLimiter, MemberMfaController.startTotp as any);
router.post('/mfa/totp/confirm', requireAuth as any, securityLimiter, MemberMfaController.confirmTotp as any);
router.post(
  '/mfa/passkey/options',
  requireAuth as any,
  securityLimiter,
  MemberMfaController.passkeyOptions as any
);
router.post('/mfa/passkey', requireAuth as any, securityLimiter, MemberMfaController.registerPasskey as any);
router.post('/mfa/disable', requireAuth as any, securityLimiter, MemberMfaController.disable as any);
// Sending mail is the expensive part; these are throttled tighter than sign-in.
router.post('/forgot-password', emailLimiter, AuthController.forgotPassword);
router.post('/reset-password', authLimiter, AuthController.resetPassword);
router.post('/verify-email', authLimiter, AuthController.verifyEmail);
router.post('/resend-verification', emailLimiter, requireAuth as any, AuthController.resendVerification as any);
router.post('/accept-guidelines', requireAuth as any, AuthController.acceptGuidelines as any);
// Authenticated account security. Per-user, not per-IP: a shared NAT must not
// turn one member's password changes into a lockout for everyone else.
router.post(
  '/change-password',
  requireAuth as any,
  securityLimiter,
  AuthController.changePassword as any
);
// The link is public; the one-time token is the capability.
router.post('/confirm-email-change', authLimiter, AuthController.confirmEmailChange as any);
// Sessions: the short-lived access token is renewed with the rotating refresh token.
router.post('/refresh', AuthController.refresh);
// Logout is deliberately public: it authenticates with the refresh token, so a
// user whose 15-minute access token already expired can still revoke the
// session. It is idempotent and leaks nothing about whether the token existed.
router.post('/logout', AuthController.logout as any);
router.post('/logout-all', requireAuth as any, AuthController.logoutAll as any);

export const authRoutes = router;
