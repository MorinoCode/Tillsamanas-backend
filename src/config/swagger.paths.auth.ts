import { json, operation } from './swagger.helpers';

/** auth operations. Values are unchanged from the single-file contract. */
export const authPaths = {
    '/auth/accept-guidelines': {
      post: operation('Auth', 'Record acceptance of the current community guidelines', {
        auth: 'member',
        body: 'AcceptGuidelinesRequest',
        responses: { 200: json('Guidelines accepted; returns the serialized member.') },
        errors: [400, 401, 409],
      }),
    },

    '/auth/change-password': {
      post: operation('Auth', 'Change the password and revoke every other session', {
        auth: 'member',
        body: 'ChangePasswordRequest',
        responses: {
          200: json('Password changed. The caller session is kept; other sessions are revoked.'),
        },
        errors: [400, 401, 404, 429],
      }),
    },

    '/auth/confirm-email-change': {
      post: operation('Auth', 'Confirm one side of a two-sided email change', {
        auth: 'public',
        description:
          'The one-time token is the capability. A completed change revokes every session, so the member signs in again with the new address.',
        body: 'TokenRequest',
        responses: {
          200: json('Either one side recorded (pending) or the change completed and sessions revoked.'),
        },
        errors: [400, 429],
      }),
    },

    '/auth/forgot-password': {
      post: operation('Auth', 'Request a password-reset email', {
        auth: 'public',
        description: 'Always answers 200 so the endpoint is not an account oracle.',
        body: 'ForgotPasswordRequest',
        responses: { 200: json('Reset link queued when the address has an account.') },
        errors: [400, 429],
      }),
    },

    '/auth/capabilities': {
      get: operation('Auth', 'Read the enforced refresh-transport capability', {
        auth: 'public',
        description:
          'The single runtime source of truth for cookie vs body refresh. The value is derived from the running API flag and the cookie policy it actually writes; the website must not decide this at build time.',
        responses: {
          200: {
            description: 'Refresh transport, cookie attributes when enabled, and CORS credential policy.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean' },
                    data: {
                      type: 'object',
                      required: ['refreshTransport', 'cookie', 'cors'],
                      properties: {
                        refreshTransport: { type: 'string', enum: ['cookie', 'body'] },
                        cookie: {
                          type: 'object',
                          nullable: true,
                          properties: {
                            name: { type: 'string' },
                            path: { type: 'string' },
                            sameSite: { type: 'string' },
                            secure: { type: 'boolean' },
                            httpOnly: { type: 'boolean' },
                          },
                        },
                        cors: {
                          type: 'object',
                          required: ['credentials', 'requestOriginAllowed', 'allowedOrigins'],
                          properties: {
                            credentials: { type: 'boolean' },
                            requestOriginAllowed: { type: 'boolean' },
                            allowedOrigins: { type: 'array', items: { type: 'string' } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
    },

    '/auth/login': {
      post: operation('Auth', 'Sign in with email and password', {
        auth: 'public',
        body: 'LoginRequest',
        responses: {
          200: {
            description:
              'Access token and serialized member. The rotating refresh token is in the JSON body on the legacy path, or only in the HttpOnly Set-Cookie when AUTH_REFRESH_COOKIE=1.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { data: { $ref: '#/components/schemas/AuthSession' } },
                },
              },
            },
          },
        },
        errors: [400, 401, 403, 429],
      }),
    },

    '/auth/google': {
      post: operation('Auth', 'Sign in or register with a Google ID token', {
        auth: 'public',
        body: 'JsonObject',
        responses: {
          200: {
            description: 'Access token and serialized member.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { data: { $ref: '#/components/schemas/AuthSession' } },
                },
              },
            },
          },
        },
        errors: [400, 401, 403, 409, 429, 503],
      }),
    },

    '/auth/apple': {
      post: operation('Auth', 'Sign in or register with an Apple ID token', {
        auth: 'public',
        body: 'JsonObject',
        responses: {
          200: {
            description: 'Access token and serialized member.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { data: { $ref: '#/components/schemas/AuthSession' } },
                },
              },
            },
          },
        },
        errors: [400, 401, 403, 409, 429, 503],
      }),
    },

    '/auth/logout': {
      post: operation('Auth', 'Revoke the current refresh session', {
        auth: 'public',
        description:
          'Deliberately public: it authenticates with the refresh token, so a client whose access token expired can still revoke. In cookie mode the tills_refresh cookie is accepted and cleared; cookie-authenticated calls require an allowed Origin and X-Requested-With: fetch. Idempotent.',
        body: 'LogoutRequest',
        bodyRequired: false,
        responses: { 200: json('Signed out (or already signed out).') },
      }),
    },

    '/auth/logout-all': {
      post: operation('Auth', 'Revoke every session for the member', {
        auth: 'member',
        responses: { 200: json('Signed out on all devices.') },
        errors: [401],
      }),
    },

    '/auth/refresh': {
      post: operation('Auth', 'Rotate the refresh token and mint a new access token', {
        auth: 'public',
        body: 'RefreshRequest',
        bodyRequired: false,
        description:
          'Legacy clients send refreshToken in the body. With AUTH_REFRESH_COOKIE=1 the tills_refresh HttpOnly cookie is accepted alone and the rotated token is returned only as a Set-Cookie. Cookie-authenticated calls require an allowed Origin and X-Requested-With: fetch; a cookie/body mismatch is rejected.',
        responses: {
          200: {
            description: 'A new access token and, on the body path, a rotated refresh token.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { data: { $ref: '#/components/schemas/AuthSession' } },
                },
              },
            },
          },
        },
        errors: [400, 401],
      }),
    },

    '/auth/register': {
      post: operation('Auth', 'Create an account', {
        auth: 'public',
        body: 'RegisterRequest',
        responses: {
          201: {
            description: 'Account, session tokens and the initial profile.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { data: { $ref: '#/components/schemas/AuthSession' } },
                },
              },
            },
          },
        },
        errors: [400, 409, 429],
      }),
    },

    '/auth/resend-verification': {
      post: operation('Auth', 'Resend the email-verification link', {
        auth: 'member',
        body: 'ResendVerificationRequest',
        bodyRequired: false,
        responses: { 200: json('Link queued, or alreadyVerified when the address is already verified.') },
        errors: [401, 404, 429],
      }),
    },

    '/auth/reset-password': {
      post: operation('Auth', 'Reset the password with a one-time token', {
        auth: 'public',
        description: 'A successful reset revokes every session and deletes pending email-change links.',
        body: 'ResetPasswordRequest',
        responses: { 200: json('Password updated.') },
        errors: [400, 429],
      }),
    },

    '/auth/verify-email': {
      post: operation('Auth', 'Verify an email address with a one-time token', {
        auth: 'public',
        body: 'TokenRequest',
        responses: { 200: json('Email verified.') },
        errors: [400, 429],
      }),
    },
};
