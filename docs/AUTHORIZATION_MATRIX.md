# Authorization and IDOR matrix

Updated after member MFA and passkey endpoints were removed on 2026-12-26. The
route inventory comes from `docs/openapi-coverage.json` (88 operations) and was
checked against `src/app.ts`, each `*.routes.ts` module and the controllers that
own the resource relation. This is an authorization map, not a claim that every
route has a dedicated browser test.

Executable security coverage lives in `scripts/e2e/account-security.ts` and
`scripts/e2e/safety-access.ts`; the remaining account-security flows are
described in [`ACCOUNT_SECURITY.md`](ACCOUNT_SECURITY.md).

## Enforcement primitives

| Primitive | What it proves |
| --- | --- |
| `requireAuth` | Bearer JWT plus a live `Session` row; deleted users and revoked/expired sessions are rejected. Suspended users fail here. |
| `optionalAuth` | Public route; a valid session adds per-user fields. A present-but-invalid token gets 401 instead of silently degrading to guest. |
| `moderatorNetworkGuard` | The request peer is inside `MODERATION_IP_ALLOWLIST` (loopback only in non-production). `X-Forwarded-For` is read only from a configured trusted proxy. |
| `requireModerator` | Network guard plus a moderator JWT (Bearer, or the console's HttpOnly cookie) whose `ModeratorSession` is live and belongs to an active moderator. Cookie mutations also require a matching Origin/Host and `X-Requested-With: fetch`. Member tokens cannot satisfy it. |
| `requireRecentReauth` | The moderator session re-entered the current password inside `MODERATOR_REAUTH_MINUTES`. |
| Controller predicate | The specific owner/participant/recipient rule for the resource (host, conversation participant, invitation recipient, session owner, notification owner, blocker). |
| Capability token | A signed, expiring token in the URL/body is the credential (appeal, email preferences/unsubscribe, email change). No member session is expected. |
| Shared secret | The provider webhook compares `x-webhook-secret` in constant time; the endpoint is disabled when no secret is configured. |

## Coverage legend

| Mark | Meaning |
| --- | --- |
| `safety` | Exercised by `scripts/e2e/safety-access.ts` (existing or added in this pass). |
| `e2e` | Exercised by another acceptance script (`two-account-flow.ts`, `account-security.ts`, `email-launch-gate.ts`); not duplicated in the safety suite. |
| `gap` | No dedicated check for this operation in the safety suite. Most are self-only routes with no id parameter or read-only operator routes; see the gap list. |
| `n/a` | Public constant metadata with no private resource behind it. |

## Route matrix

### Appeals

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/appeals` | Public capability | HMAC appeal token in query; `appeals.controller.show`; no session by design because suspension revokes sessions | safety |
| POST | `/appeals` | Public capability + rate limit | `appealLimiter`, token in body, active suspension and 24h/7d database limits | safety |

### Auth

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/auth/capabilities` | Public | Derives transport and cookie attributes from the runtime flag; exposes no secrets or member data | n/a |
| POST | `/auth/register` | Public | `authLimiter`; Zod validation; guidelines accepted at creation | safety |
| POST | `/auth/login` | Public | `authLimiter`; bcrypt; suspended accounts refused; creates the session directly (MFA removed) | e2e |
| POST | `/auth/google` | Public | `authLimiter`; verifies Google ID token (`aud`, `iss`, `email_verified`) and links/creates account inside erasure lock | gap |
| POST | `/auth/apple` | Public | `authLimiter`; verifies Apple RS256 ID token against Apple JWKS (`aud`, `iss`, `exp`) and links/creates account inside erasure lock | gap |
| POST | `/auth/forgot-password` | Public | `emailLimiter`; same response for known and unknown addresses | e2e |
| POST | `/auth/reset-password` | Public capability | `authLimiter`; one-time token | e2e |
| POST | `/auth/verify-email` | Public capability | `authLimiter`; one-time token | e2e |
| POST | `/auth/confirm-email-change` | Public capability | `authLimiter`; one-time token bound to both inboxes | e2e |
| POST | `/auth/refresh` | Public refresh-token capability | Rotating refresh token plus live session state | safety |
| POST | `/auth/logout` | Public refresh-token capability | Idempotent revoke by refresh token; leaks nothing about existence | e2e |
| POST | `/auth/resend-verification` | Member | `requireAuth`; per-user throttle and fresh token | safety |
| POST | `/auth/accept-guidelines` | Member | `requireAuth`; writes only `req.user.id` | e2e |
| POST | `/auth/change-password` | Member | `requireAuth`; `securityLimiter`; current password required | e2e |
| POST | `/auth/logout-all` | Member | `requireAuth`; revokes every live session, including the caller, and closes its sockets | e2e |

### Chat

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/chat/conversations` | Member, self scope | `requireAuth`; query filters `user1Id`/`user2Id` to the caller | safety |
| GET | `/chat/conversations/{id}/messages` | Member, participant | `requireAuth`; controller returns 403 when the caller is neither participant | safety |
| POST | `/chat/conversations/{id}/messages` | Member, participant | `requireAuth`; participant check, accepted-invite gate, block gate, deleted-recipient 410 | safety |

### Email

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/email/preferences` | Capability | Signed email token; renders only that recipient's preference | e2e |
| POST | `/email/preferences` | Capability | Signed email token; updates only that recipient | e2e |
| GET | `/email/unsubscribe` | Capability | Signed token; confirmation page only | e2e |
| POST | `/email/unsubscribe` | Capability | Signed token; RFC 8058 one-click unsubscribe | e2e |

### Events

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/events` | Public / optional member | `optionalAuth`; public feed redacts private venue and details | safety |
| POST | `/events` | Member, verified host | `requireAuth`; `eventLimiter`; host verification/override check returns 403 `HOST_VERIFICATION_REQUIRED` | safety |
| DELETE | `/events/{id}` | Member, host only | `requireAuth`; `existing.hostId !== req.user.id` returns 403 | safety |
| GET | `/events/{id}` | Public / optional member | `optionalAuth`; viewer relation decides private fields; pending guests see public copy only | safety |
| PATCH | `/events/{id}` | Member, host only | `requireAuth`; `eventLimiter`; host predicate returns 403; hidden/cancelled/ended states return 409 | safety |
| POST | `/events/{id}/attendees/{userId}/approve` | Member, host only | `requireAuth`; host predicate returns 403; status/capacity rules in the event lock | safety |
| POST | `/events/{id}/attendees/{userId}/decline` | Member, host only | `requireAuth`; host predicate returns 403; durable decision reason | safety |
| POST | `/events/{id}/attendees/{userId}/checkin` | Member, host only | `requireAuth`; host predicate returns 403; toggles `checkedInAt` on approved attendee | gap |
| GET | `/events/bookmarks` | Member, self scope | `requireAuth`; filters by `userId` and excludes hidden/blocked hosts | gap |
| POST | `/events/{id}/bookmark` | Member | `requireAuth`; checks event visibility and host block before bookmarking | gap |
| DELETE | `/events/{id}/bookmark` | Member, self scope | `requireAuth`; deletes caller's own bookmark row | gap |
| GET | `/events/{id}/chat` | Member, host or approved attendee | `requireAuth`; `authorizeEventChatMember` enforces host/approved status and block checks | gap |
| POST | `/events/{id}/chat` | Member, host or approved attendee | `requireAuth`; `messageLimiter`; enforces host/approved status, archive lock (409) and block filtering | gap |
| POST | `/events/{id}/waitlist` | Member | `requireAuth`; enforces full capped OPEN event, non-blocked and non-pending rules | gap |
| DELETE | `/events/{id}/waitlist` | Member, self scope | `requireAuth`; deletes caller's own `WAITLISTED` row | gap |
| GET | `/events/calendar.ics` | Public | Upcoming public non-demo, non-invite-only events with private copy redacted | n/a |
| GET | `/events/my-calendar/link` | Member, self scope | `requireAuth`; signs HMAC capability URL scoped to `req.user.id` | gap |
| GET | `/events/my-calendar.ics` | Public capability | Verifies HMAC token, rejects deleted/suspended users and excludes blocked hosts | gap |
| GET | `/events/{id}/calendar.ics` | Public / optional member | `optionalAuth`; private venue only for host or approved attendee | safety |
| POST | `/events/{id}/rsvp` | Member | `requireAuth`; visibility, join policy, capacity and suspension checks | safety |

### Invites

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/invites` | Member, self inbox | `requireAuth`; query filters `senderId` or `recipientId` to the caller and hides blocked pairs | safety |
| POST | `/invites` | Member | `requireAuth`; event eligibility (403 for pending/rejected guests), duplicate and self checks | safety |
| PATCH | `/invites/{id}/accept` | Member, recipient only | `requireAuth`; `invite.recipientId !== req.user.id` returns 403; event lock/visibility/capacity rules | safety |
| PATCH | `/invites/{id}/decline` | Member, recipient only | `requireAuth`; update predicate includes `recipientId` and `PENDING`; otherwise 404/409 | safety |

### Meta

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/meta/cities` | Public | Static metadata | n/a |
| GET | `/meta/guidelines` | Public | Static metadata | n/a |

### Moderation

The router applies `moderatorNetworkGuard` to every route. Sign-in and the
static console shell are the only routes without a moderator token; every other
route applies `requireModerator` to the whole suffix. The destructive subset
also applies `requireRecentReauth`.

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| POST | `/moderation/auth/login` | Operator network | Network guard; `authLimiter`; password creates the moderator session (JWT or console cookie) | safety |
| GET | `/moderation/console` | Operator network | Network guard; static shell, no data or token | safety |
| GET | `/moderation/console.css` | Operator network | Network guard; static asset | gap |
| GET | `/moderation/console.js` | Operator network | Network guard; static asset; CSP `script-src 'self'` | safety |
| POST | `/moderation/auth/reauth` | Moderator session | `requireModerator`; password re-entry; marks the session re-authenticated | safety |
| POST | `/moderation/auth/logout` | Moderator session | `requireModerator`; revokes the current moderator session | safety |
| GET | `/moderation/auth/sessions` | Moderator session | `requireModerator`; lists only that moderator's sessions | safety |
| POST | `/moderation/auth/sessions/revoke-others` | Moderator session | `requireModerator`; revokes only other sessions of the caller | gap |
| POST | `/moderation/auth/sessions/{id}/revoke` | Moderator session | `requireModerator`; revoke is scoped to the moderator and returns 404 otherwise | safety |
| GET | `/moderation/me` | Moderator session | `requireModerator` | safety |
| GET | `/moderation/reports` | Moderator session | `requireModerator`; queue filters and keyset cursor | safety |
| GET | `/moderation/reports/{id}` | Moderator session | `requireModerator`; evidence deliberately excluded from detail | safety |
| GET | `/moderation/reports/{id}/evidence` | Moderator session | `requireModerator`; every view writes an `EVIDENCE_VIEWED` audit row | safety |
| POST | `/moderation/reports/{id}/read` | Moderator session | `requireModerator`; marks unread reports read (`REPORT_READ`) | safety |
| POST | `/moderation/reports/{id}/resolve` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; sets `readAt` when unset and writes `REPORT_RESOLVED` | safety |
| POST | `/moderation/reports/{id}/dismiss` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; sets `readAt` when unset and writes `REPORT_DISMISSED` | safety |
| GET | `/moderation/host-reviews` | Moderator session | `requireModerator` | safety |
| POST | `/moderation/host-reviews/{id}/{decision}` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; decision constrained to approve/reject | safety |
| POST | `/moderation/messages/{id}/hide` | Moderator session + step-up | `requireModerator` + `requireRecentReauth` | safety |
| POST | `/moderation/messages/{id}/restore` | Moderator session + step-up | `requireModerator` + `requireRecentReauth` | safety |
| POST | `/moderation/events/{id}/hide` | Moderator session + step-up | `requireModerator` + `requireRecentReauth` | safety |
| POST | `/moderation/events/{id}/restore` | Moderator session + step-up | `requireModerator` + `requireRecentReauth` | safety |
| GET | `/moderation/users` | Moderator session | `requireModerator`; read-only name/email/id search with bounded summary fields; no step-up and no audit write | safety |
| POST | `/moderation/users/{id}/suspend` | Moderator session + step-up | `requireModerator` + `requireRecentReauth` | safety |
| POST | `/moderation/users/{id}/unsuspend` | Moderator session + step-up | `requireModerator` + `requireRecentReauth` | safety |
| GET | `/moderation/actions` | Moderator session | `requireModerator`; global audit trail | gap |
| GET | `/moderation/stats` | Moderator session | `requireModerator`; queue and SLA counts | safety |
| GET | `/moderation/analytics` | Moderator session | `requireModerator`; `Cache-Control: private, no-store`; aggregate community health KPIs | gap |
| GET | `/moderation/appeals` | Moderator session | `requireModerator` | safety |
| GET | `/moderation/appeals/{id}` | Moderator session | `requireModerator` | gap |
| POST | `/moderation/appeals/{id}/{decision}` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; decision constrained to accept/reject | safety |
| GET | `/moderation/auth-events` | Moderator session | `requireModerator`; live (unexpired) audit rows only | safety |

### Notifications

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/notifications` | Member, self | `requireAuth`; query filters `userId` to the caller | safety |
| PATCH | `/notifications/{id}/read` | Member, owner | `requireAuth`; `updateMany` predicate includes `userId`; foreign id returns 404 | safety |
| POST | `/notifications/read-all` | Member, self | `requireAuth`; update predicate includes `userId` | safety |
| GET | `/notifications/push/vapid-key` | Member | `requireAuth`; returns public VAPID key and enabled state | n/a |
| POST | `/notifications/push/subscribe` | Member, self | `requireAuth`; validates public `https://` endpoint, platform keys and 10-device cap | gap |
| DELETE | `/notifications/push/subscribe` | Member, self | `requireAuth`; deletes caller's subscription by `userId` and `endpoint` | gap |

### Reports

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| POST | `/reports` | Member | `requireAuth`; rejects reporting your own profile/event/message; snapshots evidence | safety |

### Users

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/users/random` | Member | `requireAuth`; excludes self, deleted users and either direction of a block | safety |
| GET | `/users/me` | Member, self | `requireAuth`; `req.user.id` only | safety |
| PUT | `/users/me` | Member, self | `requireAuth`; `req.user.id` only; validation | e2e |
| GET | `/users/me/export` | Member, self | `requireAuth`; every query filters by `req.user.id` | safety |
| GET | `/users/me/sessions` | Member, self | `requireAuth`; `listSessions(req.user.id, current session)` | safety |
| DELETE | `/users/me/sessions/{id}` | Member, owner | `requireAuth`; `revokeUserSession` includes `userId`; foreign id returns 404 | safety |
| POST | `/users/me/sessions/revoke-others` | Member, self | `requireAuth`; keeps the caller's current session | e2e |
| POST | `/users/me/email-change` | Member, self | `requireAuth`; current password required; same response for taken/free address | e2e |
| POST | `/users/me/host-review` | Member, self | `requireAuth`; request is created for `req.user.id` | safety |
| DELETE | `/users/me` | Member, self | `requireAuth`; current password required; soft-deletes only the caller | safety |
| GET | `/users/nearby` | Member | `requireAuth`; excludes self and either direction of a block | safety |
| GET | `/users/me/blocks` | Member, self | `requireAuth`; query filters `blockerId` to the caller | safety |
| GET | `/users/me/following` | Member, self | `requireAuth`; filters by `followerId` and excludes deleted/blocked hosts | gap |
| POST | `/users/{id}/follow` | Member | `requireAuth`; rejects self-follow, deleted and blocked hosts | gap |
| DELETE | `/users/{id}/follow` | Member, self | `requireAuth`; deletes caller's own follow row | gap |
| POST | `/users/{id}/block` | Member, self as blocker | `requireAuth`; block row is written with `blockerId = req.user.id` | safety |
| DELETE | `/users/{id}/block` | Member, blocker only | `requireAuth`; delete predicate is `{ blockerId: req.user.id, blockedId: id }` | safety |
| GET | `/users/{id}` | Member | `requireAuth`; deleted/private profiles 404; a block in either direction controls visibility | safety |

### Uploads

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| POST | `/uploads/image` | Member | `requireAuth`; `eventLimiter`; verifies image magic bytes, 5 MB cap, strips EXIF to WebP | gap |

### Webhooks

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| POST | `/webhooks/email` | Mail provider | Shared secret compared in constant time; 503 when unconfigured; unsigned requests never write a suppression row | safety |

## Gap list

No confirmed authorization defect was found while tracing the 88 operations.
The remaining gaps are missing negative coverage, ordered by value:

1. **Moderator self-service and read-only routes (low).**
   `POST /moderation/auth/sessions/revoke-others`, `GET /moderation/actions`,
   `GET /moderation/appeals/{id}` and `GET /moderation/console.css` are guarded
   by the same middleware but have no direct assertion. The risk is low because
   all are inside the operator network + moderator session boundary and expose
   no cross-tenant data (the moderator plane is intentionally global).
2. **Self-only member routes rely on other suites (low).** `PUT /users/me`,
   `POST /users/me/sessions/revoke-others`, `POST /users/me/email-change`,
   `POST /auth/change-password` and `POST /auth/logout-all` have no target id,
   so cross-user IDOR is structurally impossible; their ownership/lifecycle
   coverage lives in `account-security.ts` and `two-account-flow.ts`.

Deliberate scope notes:

- The moderator plane is global by design: any active moderator can inspect or
  act on any report, event, message, member or appeal. There is no per-moderator
  tenant boundary to test; the meaningful boundaries are network, moderator
  session and step-up re-authentication.
- Appeal and email-preference URLs are bearer capabilities. Anyone who obtains
  the signed link can act until it expires; that is the intended trade-off for
  working from a mail client after suspension revoked every session.
- The provider webhook is a shared-secret boundary. Production must configure
  the secret; when it is absent the endpoint correctly answers 503 rather than
  accepting unsigned events.

## Account-security and safety coverage

`scripts/e2e/account-security.ts` and `scripts/e2e/safety-access.ts` drive the
remaining account-security, session, email-change and moderation flows against
a disposable PostgreSQL and a real Express server. Member MFA, TOTP, recovery
code and passkey ceremony checks were removed with those endpoints on
2026-12-26. Member login is password-only; moderator login is password-only and
high-risk moderation actions require a fresh password re-entry.

## Coverage added in the safety pass

`scripts/e2e/safety-access.ts` gained seven labelled checks (the suite now reports
40, up from 33), all using fresh logins because earlier suspension flows
revoked the original sessions:

- Private routes reject anonymous callers; member and moderator principals do
  not cross into each other's route families.
- Member session revoke and notification mark-read/read-all are owner-scoped;
  foreign ids return 404 and leave the owner's row untouched.
- Chat history/write reject non-participants; invitation accept/decline reject
  non-recipients; event PATCH/DELETE reject non-hosts; self-reporting a profile
  or event returns 400.
- Every sampled destructive moderator route (suspend, report resolve, host
  review, appeal decision) returns 403 `REAUTH_REQUIRED` for a fresh moderator
  session, with no side effect.
- Blocking hides the blocker's profile from the blocked member, but only the
  blocker can remove the block.
- A block hides both members from each other's nearby discovery, and private
  mode returns 404 to a stranger while remaining visible to its owner.
- An unsigned provider webhook is rejected (401 or 503) without writing a
  suppression row.

Verify with:

```bash
cd backend
npx tsc --noEmit
npm run test:typecheck
# requires a running API + PostgreSQL
npm run test:safety
```
