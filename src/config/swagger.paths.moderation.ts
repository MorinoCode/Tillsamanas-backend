import { decision, enumQuery, idParam, intQuery, json, listCursor, listLimit, moderationNetworkNote, operation, query, text } from './swagger.helpers';

/** moderation operations. Values are unchanged from the single-file contract. */
export const moderationPaths = {
    '/moderation/actions': {
      get: operation('Moderation', 'List the latest moderation audit actions', {
        auth: 'moderator',
        description: moderationNetworkNote,
        responses: { 200: json('The 100 most recent ModerationAction rows with moderator name/email.') },
        errors: [401, 403],
      }),
    },

    '/moderation/appeals': {
      get: operation('Moderation', 'List suspension appeals', {
        auth: 'moderator',
        description: moderationNetworkNote,
        params: [
          enumQuery('status', ['PENDING', 'ACCEPTED', 'REJECTED', 'ALL'], 'Defaults to PENDING.'),
          listLimit,
          listCursor,
        ],
        responses: { 200: json('Appeal queue page.') },
        errors: [400, 401, 403],
      }),
    },

    '/moderation/appeals/{id}': {
      get: operation('Moderation', 'Get one suspension appeal', {
        auth: 'moderator',
        description: moderationNetworkNote,
        params: [idParam],
        responses: { 200: json('Appeal with the member and suspension snapshot.') },
        errors: [401, 403, 404],
      }),
    },

    '/moderation/appeals/{id}/{decision}': {
      post: operation('Moderation', 'Accept or reject a suspension appeal', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Accepting lifts the suspension in the same transaction.`,
        params: [idParam, decision('accept', 'reject')],
        body: 'ModerationAppealDecisionRequest',
        bodyRequired: false,
        responses: { 200: json('Decision recorded and the member notified.') },
        errors: [400, 401, 403, 404, 409],
      }),
    },

    '/moderation/auth-events': {
      get: operation('Moderation', 'Read the moderator authentication audit trail', {
        auth: 'moderator',
        description: moderationNetworkNote,
        params: [intQuery('limit', { min: 1, max: 200, default: 100 })],
        responses: { 200: json('Live ModeratorAuthEvent rows, newest first.') },
        errors: [401, 403],
      }),
    },

    '/moderation/auth/login': {
      post: operation('Moderation', 'Verify a moderator password and issue an MFA challenge', {
        description: `${moderationNetworkNote} A password alone never creates a session or returns a moderator token.`,
        body: 'ModeratorLoginRequest',
        responses: { 200: json('mfaRequired, challengeToken and expiresInSeconds.') },
        errors: [400, 401, 403, 429],
      }),
    },

    '/moderation/auth/logout': {
      post: operation('Moderation', 'Revoke the current moderator session', {
        auth: 'moderator',
        description: moderationNetworkNote,
        responses: { 200: json('Signed out; the session row is revoked immediately.') },
        errors: [401, 403],
      }),
    },

    '/moderation/auth/mfa': {
      post: operation('Moderation', 'Complete moderator sign-in with TOTP or a recovery code', {
        description: `${moderationNetworkNote} The challenge row is single-use and attempt-limited; it is consumed before the session is created.`,
        body: 'ModeratorMfaRequest',
        responses: { 200: json('Moderator session token, moderator identity and session expiry.') },
        errors: [400, 401, 403, 429],
      }),
    },

    '/moderation/auth/reauth': {
      post: operation('Moderation', 'Step up the current session for high-risk actions', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Required within MODERATOR_REAUTH_MINUTES before destructive moderation mutations.`,
        body: 'ModeratorReauthRequest',
        responses: { 200: json('reauthenticatedAt and validUntil timestamps.') },
        errors: [400, 401, 403, 429],
      }),
    },

    '/moderation/auth/sessions': {
      get: operation('Moderation', 'List the caller’s moderator sessions', {
        auth: 'moderator',
        description: moderationNetworkNote,
        responses: { 200: json('Session inventory with idle and absolute expiry.') },
        errors: [401, 403],
      }),
    },

    '/moderation/auth/sessions/{id}/revoke': {
      post: operation('Moderation', 'Revoke one moderator session', {
        auth: 'moderator',
        description: moderationNetworkNote,
        params: [idParam],
        responses: { 200: json('Session revoked.') },
        errors: [401, 403, 404],
      }),
    },

    '/moderation/auth/sessions/revoke-others': {
      post: operation('Moderation', 'Revoke every other moderator session', {
        auth: 'moderator',
        description: moderationNetworkNote,
        responses: { 200: json('Revoked count.') },
        errors: [401, 403],
      }),
    },

    '/moderation/console': {
      get: operation('Moderation', 'Serve the moderation console HTML shell', {
        description: `${moderationNetworkNote} The shell carries no data or token and is behind the same allowlist as the API.`,
        responses: { 200: text('Console HTML shell with a strict CSP.', 'text/html') },
        errors: [403],
      }),
    },

    '/moderation/console.css': {
      get: operation('Moderation', 'Serve the moderation console stylesheet', {
        description: moderationNetworkNote,
        responses: { 200: text('Console CSS.', 'text/css') },
        errors: [403],
      }),
    },

    '/moderation/console.js': {
      get: operation('Moderation', 'Serve the moderation console browser script', {
        description: moderationNetworkNote,
        responses: { 200: text('Console JavaScript.', 'application/javascript') },
        errors: [403],
      }),
    },

    '/moderation/events/{id}/hide': {
      post: operation('Moderation', 'Hide an event and scrub its private copy', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Requires a recent re-authentication (403 REAUTH_REQUIRED).`,
        params: [idParam],
        body: 'ModerationReasonRequest',
        bodyRequired: false,
        responses: { 200: json('Event hidden.') },
        errors: [400, 401, 403, 404],
      }),
    },

    '/moderation/events/{id}/restore': {
      post: operation('Moderation', 'Restore a hidden event', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Requires a recent re-authentication (403 REAUTH_REQUIRED).`,
        params: [idParam],
        responses: { 200: json('Event restored.') },
        errors: [401, 403, 404],
      }),
    },

    '/moderation/host-reviews': {
      get: operation('Moderation', 'List manual host-review requests', {
        auth: 'moderator',
        description: moderationNetworkNote,
        params: [enumQuery('status', ['PENDING', 'ALL'], 'Defaults to PENDING; any other value also means PENDING.')],
        responses: { 200: json('Host-review queue with member summary.') },
        errors: [401, 403],
      }),
    },

    '/moderation/host-reviews/{id}/{decision}': {
      post: operation('Moderation', 'Approve or reject a host-review request', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Requires a recent re-authentication (403 REAUTH_REQUIRED). Approval sets canHostOverride; rejection never clears it.`,
        params: [idParam, decision('approve', 'reject')],
        responses: { 200: json('Decision recorded and the member notified.') },
        errors: [401, 403, 404, 409],
      }),
    },

    '/moderation/me': {
      get: operation('Moderation', 'Read the signed-in moderator and session state', {
        auth: 'moderator',
        description: moderationNetworkNote,
        responses: { 200: json('Moderator identity and current session expiry state.') },
        errors: [401, 403],
      }),
    },

    '/moderation/messages/{id}/hide': {
      post: operation('Moderation', 'Hide a chat message', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Requires a recent re-authentication (403 REAUTH_REQUIRED).`,
        params: [idParam],
        body: 'ModerationReasonRequest',
        bodyRequired: false,
        responses: { 200: json('Message hidden and participants notified.') },
        errors: [400, 401, 403, 404],
      }),
    },

    '/moderation/messages/{id}/restore': {
      post: operation('Moderation', 'Restore a hidden chat message', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Requires a recent re-authentication (403 REAUTH_REQUIRED).`,
        params: [idParam],
        responses: { 200: json('Message restored.') },
        errors: [401, 403, 404],
      }),
    },

    '/moderation/reports': {
      get: operation('Moderation', 'List the report queue', {
        auth: 'moderator',
        description: moderationNetworkNote,
        params: [
          enumQuery('status', ['PENDING', 'REVIEWED', 'DISMISSED', 'ALL'], 'Defaults to PENDING.'),
          intQuery('limit', { min: 1, max: 100, default: 50 }),
          enumQuery('queue', ['newest', 'overdue', 'urgent', 'unread'], 'Defaults to newest.'),
          query('cursor', { type: 'string', maxLength: 600 }, 'Opaque keyset cursor.'),
        ],
        responses: { 200: json('Report queue with count, hasMore and nextCursor.') },
        errors: [400, 401, 403],
      }),
    },

    '/moderation/reports/{id}': {
      get: operation('Moderation', 'Get one report without its evidence snapshot', {
        auth: 'moderator',
        description: moderationNetworkNote,
        params: [idParam],
        responses: { 200: json('Report detail. Evidence is a separate audited request.') },
        errors: [401, 403, 404],
      }),
    },

    '/moderation/reports/{id}/dismiss': {
      post: operation('Moderation', 'Dismiss a report', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Requires a recent re-authentication (403 REAUTH_REQUIRED). The reporter receives an outcome notification and email.`,
        params: [idParam],
        body: 'ModerationResolutionRequest',
        bodyRequired: false,
        responses: { 200: json('Report dismissed.') },
        errors: [400, 401, 403, 404, 409],
      }),
    },

    '/moderation/reports/{id}/evidence': {
      get: operation('Moderation', 'Read a report evidence snapshot', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Every read writes an EVIDENCE_VIEWED audit action.`,
        params: [idParam],
        responses: { 200: json('Original target snapshot, even if the target was later deleted.') },
        errors: [401, 403, 404],
      }),
    },

    '/moderation/reports/{id}/read': {
      post: operation('Moderation', 'Mark a report as read', {
        auth: 'moderator',
        description: `${moderationNetworkNote} This is the only transition that sets readAt and leaves the unread queue.`,
        params: [idParam],
        responses: { 200: json('Report marked read.') },
        errors: [401, 403, 404],
      }),
    },

    '/moderation/reports/{id}/resolve': {
      post: operation('Moderation', 'Resolve a report', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Requires a recent re-authentication (403 REAUTH_REQUIRED). Optional hide/suspend actions run in the same transaction.`,
        params: [idParam],
        body: 'ModerationResolutionRequest',
        bodyRequired: false,
        responses: { 200: json('Report resolved.') },
        errors: [400, 401, 403, 404, 409],
      }),
    },

    '/moderation/stats': {
      get: operation('Moderation', 'Read queue and SLA counters', {
        auth: 'moderator',
        description: moderationNetworkNote,
        responses: { 200: json('Pending/unread/overdue/urgent counts, host reviews, appeals and SLA configuration.') },
        errors: [401, 403],
      }),
    },

    '/moderation/users': {
      get: operation('Moderation', 'Search members by name, email or exact id', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Read-only identity and suspension summary; no private profile fields and no audit write. Suspending or unsuspending still requires step-up.`,
        params: [
          {
            name: 'q',
            in: 'query',
            required: true,
            schema: { type: 'string', minLength: 2, maxLength: 100 },
            description: 'Case-insensitive name or email fragment, or an exact member id.',
          },
          intQuery('limit', { min: 1, max: 25, default: 10 }),
          listCursor,
        ],
        responses: { 200: json('Member search page with count, hasMore and nextCursor. Only safe summary fields are returned.') },
        errors: [400, 401, 403],
      }),
    },

    '/moderation/users/{id}/suspend': {
      post: operation('Moderation', 'Suspend a member', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Requires a recent re-authentication (403 REAUTH_REQUIRED). Suspension revokes sessions and queues the appeal-link email.`,
        params: [idParam],
        body: 'ModerationSuspensionRequest',
        responses: { 200: json('Member suspended.') },
        errors: [400, 401, 403, 404],
      }),
    },

    '/moderation/users/{id}/unsuspend': {
      post: operation('Moderation', 'Lift a member suspension', {
        auth: 'moderator',
        description: `${moderationNetworkNote} Requires a recent re-authentication (403 REAUTH_REQUIRED).`,
        params: [idParam],
        responses: { 200: json('Suspension lifted.') },
        errors: [401, 403, 404],
      }),
    },
};
