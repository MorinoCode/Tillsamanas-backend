/** Shared security schemes, schemas and error responses for the contract. */
export const swaggerComponents = {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          'Short-lived member access token. The server also checks the Session row, so sign-out and revocation take effect immediately.',
      },
      moderatorBearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          'Moderator session token issued after password verification. High-risk mutations additionally require a recent password re-authentication within MODERATOR_REAUTH_MINUTES.',
      },
      capabilityToken: {
        type: 'apiKey',
        in: 'query',
        name: 'token',
        description:
          'Signed, scoped capability token from an email link. It is the only credential these pages accept; no member session is required.',
      },
      webhookSecret: {
        type: 'apiKey',
        in: 'header',
        name: 'x-webhook-secret',
        description:
          'Shared provider secret compared in constant time. The endpoint is disabled (503) when no secret is configured.',
      },
    },
    schemas: {
      JsonObject: {
        type: 'object',
        additionalProperties: true,
        description: 'A JSON payload whose fields are described on the operation.',
      },
      Error: {
        type: 'object',
        required: ['success', 'message'],
        properties: {
          success: { type: 'boolean', enum: [false] },
          message: { type: 'string' },
          code: { type: 'string', description: 'Stable machine-readable reason when present.' },
        },
      },
      AuthSession: {
        type: 'object',
        required: ['token', 'refreshExpiresAt', 'user'],
        properties: {
          token: { type: 'string', description: 'Short-lived access token.' },
          refreshToken: {
            type: 'string',
            description:
              'Rotating refresh token. Present only on the legacy body path; with AUTH_REFRESH_COOKIE=1 the credential is an HttpOnly cookie and this field is omitted.',
          },
          refreshExpiresAt: { type: 'string', format: 'date-time' },
          user: { $ref: '#/components/schemas/JsonObject' },
        },
      },
      RegisterRequest: {
        type: 'object',
        required: ['email', 'password', 'acceptGuidelines'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 8 },
          name: { type: 'string', minLength: 2, maxLength: 80 },
          age: { type: 'integer', minimum: 16, maximum: 99 },
          acceptGuidelines: { type: 'boolean', enum: [true] },
          city: { type: 'string', minLength: 1, maxLength: 80, description: 'A city from GET /meta/cities.' },
          bio: { type: 'string', maxLength: 1000 },
          interests: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
          languages: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
          avatarUrl: { type: 'string', maxLength: 2000 },
          lang: { type: 'string', enum: ['fa', 'sv', 'en'] },
        },
      },
      LoginRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string' },
          lang: { type: 'string', enum: ['fa', 'sv', 'en'] },
        },
      },
      ForgotPasswordRequest: {
        type: 'object',
        required: ['email'],
        properties: {
          email: { type: 'string', format: 'email' },
          lang: { type: 'string', enum: ['fa', 'sv', 'en'] },
        },
      },
      ResetPasswordRequest: {
        type: 'object',
        required: ['token', 'password'],
        properties: {
          token: { type: 'string', minLength: 16, maxLength: 200 },
          password: { type: 'string', minLength: 8 },
        },
      },
      TokenRequest: {
        type: 'object',
        required: ['token'],
        properties: { token: { type: 'string', minLength: 16, maxLength: 200 } },
      },
      ChangePasswordRequest: {
        type: 'object',
        required: ['currentPassword', 'newPassword'],
        properties: {
          currentPassword: { type: 'string', minLength: 1, maxLength: 200 },
          newPassword: { type: 'string', minLength: 8, maxLength: 200 },
        },
      },
      AcceptGuidelinesRequest: {
        type: 'object',
        required: ['version'],
        properties: { version: { type: 'string', minLength: 1 } },
      },
      RefreshRequest: {
        type: 'object',
        properties: {
          refreshToken: {
            type: 'string',
            minLength: 16,
            maxLength: 500,
            description:
              'Required on the legacy body path. With AUTH_REFRESH_COOKIE=1 the request may instead carry the tills_refresh HttpOnly cookie; if both are present they must match.',
          },
          lang: { type: 'string', enum: ['fa', 'sv', 'en'] },
        },
      },
      LogoutRequest: {
        type: 'object',
        properties: {
          refreshToken: {
            type: 'string',
            description: 'Optional; lets an expired-access-token client revoke its refresh session.',
          },
        },
      },
      ResendVerificationRequest: {
        type: 'object',
        properties: { lang: { type: 'string', enum: ['fa', 'sv', 'en'] } },
      },
      UpdateProfileRequest: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 2, maxLength: 80 },
          city: {
            type: 'string',
            maxLength: 80,
            description: 'An empty string clears the stored city and coordinates.',
          },
          age: { type: 'integer', minimum: 16, maximum: 99 },
          bio: { type: 'string', maxLength: 1000 },
          interests: {
            oneOf: [
              { type: 'string', maxLength: 500 },
              { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 50 } },
            ],
          },
          languages: {
            oneOf: [
              { type: 'string', maxLength: 100 },
              { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 10 } },
            ],
          },
          isPrivateMode: { type: 'boolean' },
          isHosting: { type: 'boolean' },
          emailNotifications: { type: 'boolean' },
          eventReminders: { type: 'boolean' },
          weeklyDigest: { type: 'boolean' },
          locale: { type: 'string', enum: ['fa', 'sv', 'en'] },
          avatarUrl: { type: 'string', minLength: 1, maxLength: 2000 },
        },
      },
      EmailChangeRequest: {
        type: 'object',
        required: ['newEmail', 'currentPassword'],
        properties: {
          newEmail: { type: 'string', format: 'email' },
          currentPassword: { type: 'string', minLength: 1, maxLength: 200 },
          lang: { type: 'string', enum: ['fa', 'sv', 'en'] },
        },
      },
      HostReviewRequest: {
        type: 'object',
        properties: { note: { type: 'string', maxLength: 1000 } },
      },
      DeleteAccountRequest: {
        type: 'object',
        required: ['password'],
        properties: {
          password: { type: 'string', minLength: 1 },
          lang: { type: 'string' },
        },
      },
      CreateEventRequest: {
        type: 'object',
        required: ['title', 'startsAt', 'city', 'venue', 'imageUrl', 'description'],
        properties: {
          title: { type: 'string', minLength: 3, maxLength: 180 },
          persianTitle: { type: 'string', maxLength: 180 },
          category: {
            type: 'string',
            minLength: 1,
            maxLength: 40,
            default: 'CULTURE',
            description: 'Category code. EXCLUSIVE is reserved for hosts on OFFICIAL_HOST_DOMAINS.',
          },
          startsAt: { type: 'string', format: 'date-time', description: 'Must be at least 60 seconds in the future.' },
          endsAt: {
            type: 'string',
            format: 'date-time',
            nullable: true,
            description: 'Must be after startsAt when supplied.',
          },
          city: { type: 'string', minLength: 1, maxLength: 80, description: 'A city from GET /meta/cities.' },
          venue: { type: 'string', minLength: 1, maxLength: 180 },
          priceSEK: { type: 'integer', minimum: 0, maximum: 100000, default: 0 },
          imageUrl: {
            type: 'string',
            minLength: 1,
            maxLength: 2000,
            description: 'An http(s) URL or a local path beginning with /.',
          },
          spotsLeft: { type: 'integer', minimum: 1, maximum: 10000, nullable: true },
          description: { type: 'string', minLength: 1, maxLength: 5000 },
          publicArea: { type: 'string', maxLength: 180 },
          privateVenue: { type: 'string', maxLength: 180, nullable: true },
          privateDetails: { type: 'string', maxLength: 2000, nullable: true },
          joinPolicy: { type: 'string', enum: ['OPEN', 'APPROVAL', 'INVITE_ONLY'], default: 'OPEN' },
        },
      },
      UpdateEventRequest: {
        type: 'object',
        description: 'Every create field is optional; supplied fields replace the stored value.',
        properties: {
          title: { type: 'string', minLength: 3, maxLength: 180 },
          persianTitle: { type: 'string', maxLength: 180 },
          category: {
            type: 'string',
            minLength: 1,
            maxLength: 40,
            description: 'Category code. EXCLUSIVE is reserved for hosts on OFFICIAL_HOST_DOMAINS.',
          },
          startsAt: { type: 'string', format: 'date-time' },
          endsAt: { type: 'string', format: 'date-time', nullable: true },
          city: { type: 'string', minLength: 1, maxLength: 80 },
          venue: { type: 'string', minLength: 1, maxLength: 180 },
          priceSEK: { type: 'integer', minimum: 0, maximum: 100000 },
          imageUrl: { type: 'string', minLength: 1, maxLength: 2000 },
          spotsLeft: { type: 'integer', minimum: 1, maximum: 10000, nullable: true },
          description: { type: 'string', minLength: 1, maxLength: 5000 },
          publicArea: { type: 'string', maxLength: 180 },
          privateVenue: { type: 'string', maxLength: 180, nullable: true },
          privateDetails: { type: 'string', maxLength: 2000, nullable: true },
          joinPolicy: { type: 'string', enum: ['OPEN', 'APPROVAL', 'INVITE_ONLY'] },
        },
      },
      AttendeeDecisionRequest: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            maxLength: 500,
            description: 'Shared with the guest in the decision notification; never public.',
          },
        },
      },
      SendInviteRequest: {
        type: 'object',
        required: ['recipientId', 'type'],
        properties: {
          recipientId: { type: 'string', minLength: 1 },
          type: { type: 'string', enum: ['EVENT', 'PLAN'] },
          eventId: { type: 'string', minLength: 1, description: 'Required when type is EVENT.' },
          planType: { type: 'string', maxLength: 80 },
          planWhen: { type: 'string', maxLength: 80 },
          planLocation: { type: 'string', maxLength: 160 },
          planNote: { type: 'string', maxLength: 1000 },
        },
      },
      SendEventMessageRequest: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 2000 },
          clientMessageId: {
            type: 'string',
            minLength: 1,
            maxLength: 100,
            description: 'Idempotency key: retries return the existing message.',
          },
          replyToId: {
            type: 'string',
            maxLength: 100,
            description: 'Message being quoted; it must be in the same conversation.',
          },
        },
      },
      EditEventMessageRequest: {
        type: 'object',
        required: ['text'],
        properties: { text: { type: 'string', minLength: 1, maxLength: 2000 } },
      },
      SendMessageRequest: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 4000 },
          clientMessageId: {
            type: 'string',
            minLength: 1,
            maxLength: 100,
            description: 'Idempotency key: retries return the existing message.',
          },
        },
      },
      EmailPreferencesUpdate: {
        type: 'object',
        properties: {
          token: { type: 'string', description: 'Capability token from the email footer; may instead be the query parameter.' },
          emailNotifications: { type: 'boolean' },
          eventReminders: { type: 'boolean' },
          weeklyDigest: { type: 'boolean' },
        },
      },
      UnsubscribeRequest: {
        type: 'object',
        properties: {
          token: { type: 'string', description: 'May instead be supplied as the query parameter.' },
          'List-Unsubscribe': {
            type: 'string',
            description: 'RFC 8058 One-Click form value; accepted but not read by the controller.',
          },
        },
      },
      AppealSubmission: {
        type: 'object',
        required: ['message'],
        properties: {
          token: { type: 'string', description: 'Signed suspension appeal token; may instead be the query parameter.' },
          message: { type: 'string', minLength: 10, maxLength: 2000 },
        },
      },
      CreateReportRequest: {
        type: 'object',
        required: ['targetType', 'targetId', 'reason'],
        properties: {
          targetType: { type: 'string', enum: ['PROFILE', 'MESSAGE', 'EVENT'] },
          targetId: { type: 'string', minLength: 1, maxLength: 80 },
          reason: {
            type: 'string',
            description: 'One of the report reasons returned by GET /meta/guidelines.',
          },
          details: { type: 'string', maxLength: 2000 },
        },
      },
      ModeratorLoginRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
      ModeratorReauthRequest: {
        type: 'object',
        required: ['password'],
        properties: {
          password: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
      ModerationReasonRequest: {
        type: 'object',
        properties: { reason: { type: 'string', maxLength: 500 } },
      },
      ModerationResolutionRequest: {
        type: 'object',
        properties: {
          note: { type: 'string', maxLength: 2000 },
          hideTarget: { type: 'boolean' },
          suspendUserId: { type: 'string', minLength: 1 },
          suspensionDays: { type: 'integer', minimum: 1, maximum: 3650 },
          suspensionReason: { type: 'string', maxLength: 500 },
        },
      },
      ModerationSuspensionRequest: {
        type: 'object',
        required: ['reason'],
        properties: {
          days: { type: 'integer', minimum: 1, maximum: 3650, default: 7 },
          reason: { type: 'string', minLength: 3, maxLength: 500 },
        },
      },
      HomeCardText: {
        type: 'object',
        required: ['title', 'buttonLabel'],
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 120 },
          subtitle: { type: 'string', maxLength: 120 },
          description: { type: 'string', maxLength: 600 },
          buttonLabel: { type: 'string', minLength: 1, maxLength: 40 },
          stats: {
            type: 'array',
            maxItems: 4,
            items: {
              type: 'object',
              required: ['value'],
              properties: {
                value: { type: 'string', minLength: 1, maxLength: 24 },
                label: { type: 'string', maxLength: 24 },
              },
            },
          },
        },
      },
      HomeCardRequest: {
        type: 'object',
        required: ['isActive', 'imageUrl', 'linkUrl', 'content'],
        properties: {
          isActive: { type: 'boolean' },
          imageUrl: { type: 'string', maxLength: 2000 },
          linkUrl: { type: 'string', maxLength: 2000 },
          content: {
            type: 'object',
            required: ['fa', 'sv', 'en'],
            properties: {
              fa: { $ref: '#/components/schemas/HomeCardText' },
              sv: { $ref: '#/components/schemas/HomeCardText' },
              en: { $ref: '#/components/schemas/HomeCardText' },
            },
          },
        },
      },
      HomeCardOrderRequest: {
        type: 'object',
        required: ['ids'],
        properties: { ids: { type: 'array', items: { type: 'string' } } },
      },
      HomeMemberText: {
        type: 'object',
        required: ['name', 'city'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 60 },
          city: { type: 'string', minLength: 1, maxLength: 60 },
          bio: { type: 'string', maxLength: 300 },
          interests: {
            type: 'array',
            maxItems: 3,
            items: { type: 'string', minLength: 1, maxLength: 30 },
          },
        },
      },
      HomeMemberRequest: {
        type: 'object',
        required: ['isActive', 'imageUrl', 'age', 'content'],
        properties: {
          isActive: { type: 'boolean' },
          imageUrl: { type: 'string', maxLength: 2000 },
          age: { type: 'integer', minimum: 18, maximum: 120, nullable: true },
          content: {
            type: 'object',
            required: ['fa', 'sv', 'en'],
            properties: {
              fa: { $ref: '#/components/schemas/HomeMemberText' },
              sv: { $ref: '#/components/schemas/HomeMemberText' },
              en: { $ref: '#/components/schemas/HomeMemberText' },
            },
          },
        },
      },
      ModerationAppealDecisionRequest: {
        type: 'object',
        properties: { note: { type: 'string', maxLength: 2000 } },
      },
      WebhookEmailEvent: {
        description:
          'Accepts the generic event shape, Postmark RecordType payloads, and Resend/SendGrid event payloads. Unknown delivery receipts are acknowledged with 200.',
        oneOf: [
          {
            type: 'object',
            required: ['type', 'email'],
            properties: {
              type: { type: 'string', enum: ['bounce', 'complaint', 'delivered'] },
              email: { type: 'string', format: 'email' },
              reason: { type: 'string', maxLength: 200 },
              eventId: { type: 'string', maxLength: 200 },
            },
          },
          {
            type: 'object',
            required: ['RecordType', 'Email'],
            properties: {
              RecordType: { type: 'string', enum: ['Bounce', 'SpamComplaint'] },
              Email: { type: 'string', format: 'email' },
              Description: { type: 'string' },
              Type: { type: 'string' },
              MessageID: { type: 'string' },
            },
          },
          {
            type: 'object',
            additionalProperties: true,
            description:
              'Provider-shaped event such as Resend `email.complained` or SendGrid `bounce`/`spamreport`.',
            properties: {
              type: { type: 'string' },
              event: { type: 'string' },
              data: { type: 'object', additionalProperties: true },
              reason: { type: 'string' },
            },
          },
        ],
      },
    },
    responses: {
      BadRequest: {
        description: 'The request body, query or path failed validation.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      Unauthorized: {
        description: 'Missing, invalid, expired or revoked credential.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      Forbidden: {
        description:
          'The credential is valid but the caller is not allowed (role, block, moderation network allowlist, or a required recent re-authentication).',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      NotFound: {
        description: 'The resource does not exist or is intentionally hidden from this caller.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      Conflict: {
        description: 'The request conflicts with the current state of the resource.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      Gone: {
        description: 'The resource is permanently unavailable (for example a deleted member or removed message).',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      TooManyRequests: {
        description: 'A rate limit rejected the request; retry later.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      ServiceUnavailable: {
        description: 'A required dependency is not configured or could not complete the operation.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      NotFoundHtml: {
        description: 'The capability token is invalid/expired, or the linked member no longer exists.',
        content: { 'text/html': { schema: { type: 'string' } } },
      },
    },
};
