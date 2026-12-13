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

    '/auth/mfa': {
      get: operation('Auth', 'Read the member second-factor status', {
        auth: 'member',
        responses: {
          200: json(
            'Confirmed TOTP, remaining recovery codes and passkey metadata. Secrets and public keys are never returned.'
          ),
        },
        errors: [401],
      }),
    },

    '/auth/mfa/totp/start': {
      post: operation('Auth', 'Start or restart authenticator-app enrollment', {
        auth: 'member',
        description:
          'Returns the base32 secret, otpauth URI and ten recovery codes once. The secret is stored only as AES-GCM ciphertext; the factor is not active until a live code is confirmed.',
        responses: { 200: json('Pending secret, provisioning URI and one-time recovery codes.') },
        errors: [400, 401, 409, 429],
      }),
    },

    '/auth/mfa/totp/confirm': {
      post: operation('Auth', 'Confirm the pending authenticator with a live code', {
        auth: 'member',
        body: 'MfaTotpConfirmRequest',
        responses: { 200: json('TOTP is confirmed; the account now requires a second factor at login.') },
        errors: [400, 401, 409, 429],
      }),
    },

    '/auth/mfa/passkey/options': {
      post: operation('Auth', 'Create WebAuthn registration options', {
        auth: 'member',
        description:
          'Options are bound to a single-use server-side challenge. The RP id and origin come from WEBAUTHN_RP_ID/WEBAUTHN_ORIGIN.',
        responses: { 200: json('challengeId plus PublicKeyCredentialCreationOptions.') },
        errors: [401, 404, 409, 429],
      }),
    },

    '/auth/mfa/passkey': {
      post: operation('Auth', 'Verify a passkey attestation and store the credential', {
        auth: 'member',
        body: 'MfaPasskeyRegisterRequest',
        responses: { 200: json('Passkey registered; the returned state includes the public passkey metadata.') },
        errors: [400, 401, 429],
      }),
    },

    '/auth/mfa/disable': {
      post: operation('Auth', 'Disable second factors and delete their records', {
        auth: 'member',
        description:
          'Requires the password. When TOTP is confirmed it also requires a live authenticator or recovery code, so a stolen session alone cannot remove the factor. Other sessions are revoked.',
        body: 'MfaDisableRequest',
        responses: { 200: json('MFA is disabled; other sessions are revoked.') },
        errors: [400, 401, 404, 429],
      }),
    },

    '/auth/mfa/verify': {
      post: operation('Auth', 'Complete a password login with a TOTP or recovery code', {
        auth: 'public',
        description:
          'The challenge id is issued only after a correct password. The challenge is single-use, expires after five minutes and is locked after five wrong attempts. Success creates the first session; failure never does.',
        body: 'MfaCodeRequest',
        responses: {
          200: {
            description: 'Session created only after the factor is verified.',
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
        errors: [400, 401, 429],
      }),
    },

    '/auth/mfa/passkey/verify': {
      post: operation('Auth', 'Complete a password login with a passkey', {
        auth: 'public',
        description:
          'Verifies the assertion against the stored public key and counter, then consumes the single-use login challenge. No session exists before this succeeds.',
        body: 'MfaPasskeyVerifyRequest',
        responses: {
          200: {
            description: 'Session created only after the assertion is verified.',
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
        errors: [400, 401, 429],
      }),
    },

    '/auth/login': {
      post: operation('Auth', 'Sign in with email and password', {
        auth: 'public',
        body: 'LoginRequest',
        responses: {
          200: {
            description:
              'Access token and serialized member. When the account has a confirmed factor this is instead { mfaRequired, challengeId, expiresAt, methods, passkey? } with no token, user or refresh cookie; call POST /auth/mfa/verify or POST /auth/mfa/passkey/verify. Otherwise the rotating refresh token is in the JSON body on the legacy path, or only in the HttpOnly Set-Cookie when AUTH_REFRESH_COOKIE=1.',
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
