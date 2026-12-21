/**
 * Unit tests run without Postgres/Redis. Every module that would touch them is
 * mocked per test file; this file only makes the process env deterministic so
 * importing `src/config` never depends on a developer's shell.
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-only-jwt-secret-that-is-long-enough-0001';
process.env.MODERATOR_JWT_SECRET = 'test-only-moderator-secret-that-is-long-enough';
process.env.MODERATOR_MFA_KEY = 'test-only-moderator-mfa-key-long-enough-0001';
process.env.APPEAL_SECRET = 'test-only-appeal-secret-that-is-long-enough-01';
process.env.EMAIL_PREFERENCES_SECRET = 'test-only-preferences-secret-long-enough-01';
process.env.PUBLIC_WEB_URL = 'https://web.example.test';
process.env.PUBLIC_API_URL = 'https://api.example.test/api/v1';
process.env.MAIL_TRANSPORT = 'log';
process.env.MAIL_PROVIDER = 'generic';
process.env.CORS_ORIGIN = 'https://web.example.test';
process.env.RATE_LIMITS_DISABLED = '1';
process.env.AUTH_REFRESH_COOKIE = '';
