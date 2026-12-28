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
| `requireAuth` | Bearer JWT plus a live `Session` row; deleted users and revoked/expired sessions are rejected. Suspended users fail here, and a member without a name, an age of 16-99, a city and interests gets 403 `ONBOARDING_REQUIRED`. |
| `requireAccount` | The same session check without the onboarding rule, for the member's own account routes and the profile photo upload. |
| `optionalAuth` | Public route; a valid session adds per-user fields. A present-but-invalid token gets 401 instead of silently degrading to guest. Suspended and not-yet-onboarded members are served as guests. |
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
| `e2e` | Exercised by another acceptance script (`two-account-flow.ts`, `account-security.ts`, `email-launch-gate.ts`, `event-management.ts`); not duplicated in the safety suite. |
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
| POST | `/auth/resend-verification` | Member | `requireAccount`; per-user throttle and fresh token | safety |
| POST | `/auth/accept-guidelines` | Member | `requireAccount`; writes only `req.user.id` | e2e |
| POST | `/auth/change-password` | Member | `requireAccount`; `securityLimiter`; current password required | e2e |
| POST | `/auth/logout-all` | Member | `requireAccount`; revokes every live session, including the caller, and closes its sockets | e2e |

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
| GET | `/events/{id}/chat` | Member, host or approved attendee | `requireAuth`; `authorizeEventChannel` enforces host/approved status and block checks | e2e |
| POST | `/events/{id}/chat` | Member, host or approved attendee | `requireAuth`; `messageLimiter`; enforces host/approved status, archive lock (409) and block filtering | e2e |
| GET | `/events/mine` | Member, self scope | `requireAuth`; every tab filters by `req.user.id`; private copy only for host or approved guest | e2e |
| GET | `/events/{id}/comments` | Member who can see the event | `requireAuth`; `authorizeEventChannel` answers 404 for hidden events and host blocks | e2e |
| POST | `/events/{id}/comments` | Member who can see the event | `requireAuth`; `messageLimiter`; same check, archive lock (409), private address refused from host and guests | e2e |
| PATCH | `/events/{id}/messages/{messageId}` | Member, author only | `requireAuth`; author check returns 403 `MESSAGE_NOT_YOURS`; 15-minute window repeated in the update | e2e |
| DELETE | `/events/{id}/messages/{messageId}` | Member, author or event host | `requireAuth`; anyone else gets the same 404 as a missing id | e2e |
| PUT | `/events/{id}/mute` | Member, self scope | `requireAuth`; writes the caller's own `EventMute` row for a visible event | e2e |
| DELETE | `/events/{id}/mute` | Member, self scope | `requireAuth`; deletes the caller's own `EventMute` row | e2e |
| DELETE | `/events/{id}/permanent` | Member, host only | `requireAuth`; host predicate returns 403; refused after any join, request or report | e2e |
| POST | `/events/{id}/attendees/{userId}/remove` | Member, host only | `requireAuth`; host predicate returns 403; approved guests only, inside the event lock | e2e |
| POST | `/events/{id}/waitlist` | Member | `requireAuth`; enforces full capped OPEN event, non-blocked and non-pending rules | gap |
| DELETE | `/events/{id}/waitlist` | Member, self scope | `requireAuth`; deletes caller's own `WAITLISTED` row | gap |
| GET | `/events/calendar.ics` | Public | Upcoming public non-demo, non-invite-only events with private copy redacted | n/a |
| GET | `/events/my-calendar/link` | Member, self scope | `requireAuth`; signs HMAC capability URL scoped to `req.user.id` | gap |
| GET | `/events/my-calendar.ics` | Public capability | Verifies HMAC token, rejects deleted/suspended users and excludes blocked hosts | gap |
| GET | `/events/{id}/calendar.ics` | Public / optional member | `optionalAuth`; private venue only for host or approved attendee | safety |
| POST | `/events/{id}/rsvp` | Member | `requireAuth`; visibility, join policy, capacity and suspension checks | safety |

### Home cards

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/home-cards` | Public | Active home page cards only; public content written by moderators | gap |

### Home members

| Method | Route | Audience | Enforcement point | Coverage |
| --- | --- | --- | --- | --- |
| GET | `/home-members` | Public | Active home page member cards only; editorial content written by moderators, never `User` rows | gap |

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
| GET | `/moderation/home-cards` | Moderator session | `requireModerator`; every home page card, inactive ones included | gap |
| POST | `/moderation/home-cards` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; writes `HOME_CARD_CREATED` | gap |
| POST | `/moderation/home-cards/image` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; raw image bytes, 5 MB cap, re-encoded to WebP | gap |
| POST | `/moderation/home-cards/order` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; must name every card once; writes `HOME_CARD_UPDATED` | gap |
| POST | `/moderation/home-cards/{id}` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; writes `HOME_CARD_UPDATED` | gap |
| POST | `/moderation/home-cards/{id}/delete` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; writes `HOME_CARD_DELETED` | gap |
| GET | `/moderation/home-members` | Moderator session | `requireModerator`; every home page member card, inactive ones included | gap |
| POST | `/moderation/home-members` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; writes `HOME_MEMBER_CREATED` | gap |
| POST | `/moderation/home-members/{id}` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; writes `HOME_MEMBER_UPDATED` | gap |
| POST | `/moderation/home-members/{id}/delete` | Moderator session + step-up | `requireModerator` + `requireRecentReauth`; writes `HOME_MEMBER_DELETED` | gap |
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
| GET | `/users/preview` | Public | At most 12 cards with first name, photo, city and three interests; excludes private, minor or age-less, suspended, demo, test and deleted accounts. A guest has no identity, so blocks cannot apply. Asserted in `tests/controllers/users.test.ts` | gap |
| GET | `/users/random` | Member | `requireAuth`; excludes self, deleted users and either direction of a block | safety |
| GET | `/users/me` | Member, self | `requireAccount`; `req.user.id` only | safety |
| PUT | `/users/me` | Member, self | `requireAccount`; `req.user.id` only; validation | e2e |
| GET | `/users/me/export` | Member, self | `requireAccount`; every query filters by `req.user.id` | safety |
| GET | `/users/me/sessions` | Member, self | `requireAccount`; `listSessions(req.user.id, current session)` | safety |
| DELETE | `/users/me/sessions/{id}` | Member, owner | `requireAccount`; `revokeUserSession` includes `userId`; foreign id returns 404 | safety |
| POST | `/users/me/sessions/revoke-others` | Member, self | `requireAccount`; keeps the caller's current session | e2e |
| POST | `/users/me/email-change` | Member, self | `requireAccount`; current password required; same response for taken/free address | e2e |
| POST | `/users/me/host-review` | Member, self | `requireAuth`; request is created for `req.user.id` | safety |
| DELETE | `/users/me` | Member, self | `requireAccount`; current password required; soft-deletes only the caller | safety |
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
| POST | `/uploads/image` | Member | `requireAccount`; `eventLimiter`; verifies image magic bytes, 5 MB cap, strips EXIF to WebP | gap |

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
3. **Home page cards (low).** The `/moderation/home-cards` and
   `/moderation/home-members` routes and the public `GET /home-cards` and
   `GET /home-members` are asserted through the HTTP app in
   `tests/controllers/homeCards.test.ts` and `homeMembers.test.ts` (no session, missing step-up, inactive
   cards hidden), but not in the live safety suite.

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
