# Tillsamanas Backend API & Real-time Engine
### Backend for the Tillsamanas web client · native clients planned

The **Tillsamanas Backend** provides a REST API and WebSocket real-time messaging gateway built with Node.js, TypeScript, Express, Prisma ORM, and Socket.IO. It currently powers:
1. **Web app** (`Tillsamanas-frontend` repository): the responsive landing and discovery portal.
2. **Native iOS and Android clients**: planned. No `iosApp/` or `androidApp/` source tree exists in this repository yet.

---

## ðŸ› Architecture & Key Features

- **Gated Direct Messaging Rule**: Direct chat is cryptographically locked until an `Invite` (either for an `EVENT` or a 1-on-1 `PLAN`) has been accepted by both parties (`ACCEPTED`). No uninvited spam or unsolicited DMs are permitted.
- **Geospatial Proximity Radar**: a controlled 30-city list supplies real centre coordinates; distances come from the viewer's stored city, and an unset city returns `locationUnknown` instead of inventing Stockholm.
- **Swedish Localization & Currency**: First-class support for Swedish Krona (`kr` / SEK) and `Free`, Swedish dates (`lÃ¶r 15 nov`), and trilingual support (`FA`, `SV`, `EN`).
- **Real-Time WebSockets**: Socket.IO gateway with JWT handshake authentication, active typing indicators, delivery/read receipts, and instant room messaging.
- **OpenAPI / Swagger Documentation**: a hand-maintained OpenAPI 3.0 contract served at `/api/docs` and `GET /api/openapi.json`; `contract:check` locks the documented surface against silent breaking changes.
- **Opt-in demo data**: the seed writes clearly labelled sample members, events and one chat only with `SEED_DEMO_DATA=1`; it never runs by default and refuses production.

---

## ðŸš€ Quick Start (Local Development)

### 1. Prerequisites
- Node.js 18+ (Node 20+ recommended)
- npm or yarn
- Docker (for the local PostgreSQL instance)

### 2. Installation & Setup
```bash
# Navigate to the backend directory
cd backend

# Install dependencies
npm install

# Create your env file (Postgres URL, JWT secret, allowed origins)
cp .env.example .env

# Start PostgreSQL (uses POSTGRES_PASSWORD from .env)
docker compose up -d postgres

# Apply database migrations
npm run db:deploy

# Seed demo data (Events, Users, Invites, Chats). Opt-in: without the
# variable the script writes nothing and never wipes the database.
SEED_DEMO_DATA=1 npm run db:seed
```

### 3. Start Server
```bash
# Start in watch mode with tsx
npm run dev
```

The server will be available at:
- **API Base URL**: `http://localhost:4000/api/v1`
- **Swagger Interactive Docs**: `http://localhost:4000/api/docs`
- **OpenAPI JSON**: `http://localhost:4000/api/openapi.json`
- **Health Check**: `http://localhost:4000/api/health`
- **WebSocket Endpoint**: `ws://localhost:4000` (Socket.IO)

### Current API contract (v1)

The machine-checked contract is `docs/openapi.snapshot.json`, generated from the
same object served at `/api/docs` and `GET /api/openapi.json`. Run `npm run
contract:update` after changing `src/config/swagger.ts`, then commit the snapshot
and `docs/openapi-coverage.json`; `npm run contract:check` rejects silent breaking
changes and stale route coverage. The route coverage report shows all 97 mounted
v1 operations documented (0 mounted-not-documented). See
`docs/API_VERSIONING.md` for the breaking-change, allowlist-expiry and 90-day
deprecation policy.


| Area | Endpoints |
| :--- | :--- |
| Auth | `POST /auth/register` (name, email, password, age 16–99, `acceptGuidelines: true`, optional controlled `city`, `lang`) · `POST /auth/login` (returns `token`, plus `refreshToken` only on the legacy body path) · `POST /auth/refresh` (rotates the refresh token; cookie mode accepts the HttpOnly cookie) · `POST /auth/logout` · `POST /auth/logout-all` · `POST /auth/forgot-password` · `POST /auth/reset-password` (revokes every session) · `POST /auth/verify-email` · `POST /auth/resend-verification` · `POST /auth/accept-guidelines` |
| Events | `GET /events?scope=upcoming\|past` (cursor on `startsAt`; cancelled events stay visible with `cancelledAt`; upcoming by default) · `GET /events/:id` (guest list only when `isHost`) · `POST /events` (host must be verified or manually approved) · `PATCH /events/:id` and `DELETE /events/:id` (host only; DELETE is a cancellable soft state) · `POST /events/:id/rsvp` (409 once ended, cancelled or full; capacity is enforced atomically) · `GET /events/:id/calendar.ics` · `POST /events/:id/attendees/:userId/(approve\|decline)` (optional `{reason}`, max 500 chars, delivered to the guest) |
| Users | `GET /users/me` · `PUT /users/me` (controlled city + coordinates; notification/reminder prefs) · `GET /users/me/export` (JSON download) · `DELETE /users/me` (password-confirmed **anonymising soft delete**, receipt email) · `POST /users/me/host-review` (durable manual-review queue, idempotent while pending) · `GET /users/nearby` (viewer's stored city; `locationUnknown` when unset) · `GET /users/random` (members only) · `POST/DELETE /users/:id/block` · `GET /users/me/blocks` |
| Invites / Chat | Invite rules: no self, no private/demo recipient, one PENDING per pair, five per pair per 24h, host/attendee only for an event. Chat stays locked until an invite is accepted. |
| Safety | `GET /meta/guidelines` · `GET /meta/cities` · `POST /reports` (profile/message/event, DB queue + daily cap) · `GET /notifications` · `PATCH /notifications/:id/read` · `POST /notifications/read-all` · `POST /webhooks/email` (secret-protected bounce/complaint intake) |
| Email | `GET/POST /email/preferences?token=` (signed capability, fa/sv/en) · `GET /email/unsubscribe?token=` (read-only confirmation) · `POST /email/unsubscribe?token=` (RFC 8058 one-click, 2xx, idempotent) |

Host decision context (Event Access 3a phase 1) is host-only: for each
`PENDING` attendee, `GET /events/:id` adds `context` with `bio`, `interests`,
`languages`, `city`, `memberSince`, `hostedEventCount`, `approvedRsvpCount` and
up to five current `sharedEvents` where both members participate: the guest is
approved on the host's event, the guest hosts an event the host is approved on,
or both are approved on a third-party event. `sharedEventCount` reports the
total before the five-item display list, which is capped with `sharedEvents` so
the UI can say how many more exist. `hostedEventCount` excludes cancelled and
hidden events. The approved count is current attendance only: it excludes the
guest's own hosted events and past rows, so it is not an attendance-history
proxy. Phase 2a adds `context.attendance` for a pending guest, host only:
append-only join/cancel facts in `AttendanceRecord` (`joined`, `cancelled`,
`lateCancelled` under 24 hours before start, and up to five recent cancellations
with the event date, the recorded cancellation time and lead time only, never an
event title). Direct joins and host
approvals append `JOINED`, and so does accepting an event invite that yields an
approved place; a member cancelling an approved RSVP appends `CANCELLED`;
pending requests, declines, duplicate joins and a host leaving their own event
write nothing. The member's own rows appear in `GET /users/me/export`.
Attended/no-show needs host close-out (phase 2b) and is intentionally not
promised yet. The design, open product decisions and launch gate are in
[`docs/PHASE2_ATTENDANCE.md`](../docs/PHASE2_ATTENDANCE.md).
A decision reason is optional, kept on the current `EventAttendee` row as
`decisionReason`, and carried in the guest's
`EVENT_RSVP_APPROVED`/`REJECTED` notification; the host-review
`canHostOverride` flag is unrelated and is not changed by event attendance
decisions, including a rejection.

New accounts are **unverified** (`isVerified=false`) until the emailed one-time
link is used. Demo seed hosts are the only rows explicitly created verified.
Hosting additionally accepts `canHostOverride=true` for manually reviewed
accounts; the API returns `HOST_VERIFICATION_REQUIRED` otherwise. An unverified
member can request review from the profile page (`POST /users/me/host-review`);
the request row is durable, idempotent while PENDING, and alerts
`REPORT_NOTIFICATION_EMAIL`. Approval is still an operational action: set
`User.canHostOverride = true` after review.

Events in the reserved `EXCLUSIVE` category (shown as «ویژهٔ تیل‌ساماناس» /
Tillsamanas Exclusive / Tillsamanas exclusive) are the platform's own. Only
verified host accounts whose email domain is listed in `OFFICIAL_HOST_DOMAINS`
(default `tillsamanas.se`) can create events in it or move an existing event
into it; every other host gets `403 EXCLUSIVE_CATEGORY_RESERVED`. Self-profile
responses expose the derived `canHostExclusive` flag so the web create form only
offers the category to official accounts. An event already in `EXCLUSIVE` keeps
its category when edited by its host. Category codes are stored uppercase.

Account deletion is deliberately not a hard delete. The user row becomes an
anonymous tombstone, upcoming hosted events are cancelled and attendees are
notified, past events keep the “former member” host, own messages are removed
from shared threads, and accepted conversations remain readable by the other
participant. Pending invites and queued mail to the erased address are removed.

Treat the `Session` and `AuthToken` tables as part of the contract: refresh
rotation, logout and password reset all depend on them.

With `AUTH_REFRESH_COOKIE=1`, login and registration set the rotating refresh
token in a host-only `HttpOnly; Secure; SameSite=Strict` cookie scoped to
`/api/v1/auth` and always omit it from the JSON body. Refresh/logout accept that
cookie alone, reject a cookie/body mismatch, and require an allowed `Origin`
plus `X-Requested-With: fetch` for cookie calls. A native client that already
holds a body refresh token can still use the refresh endpoint without a cookie,
but it cannot obtain a new refresh token from flag-on login; native migration or
flag-off is required.
Logout, logout-all, password reset and account deletion clear the cookie and
revoke the session server-side. The default (flag unset) is unchanged for
native clients; see `docs/TOKEN_STORAGE_ADR.md` for rollout and rollback.

## Environment checklist (staging / production)

Copy `.env.example` and set:

| Variable | Required | Notes |
| :--- | :--- | :--- |
| `DATABASE_URL` | yes | Postgres; `prisma migrate deploy` runs before the API. |
| `JWT_SECRET` | yes | 32+ random characters; production refuses to boot without it. |
| `JWT_ACCESS_EXPIRES_IN` | no | Default `15m`. |
| `REFRESH_TOKEN_TTL_DAYS` | no | Default `30`; refresh tokens rotate. |
| `SESSION_IDLE_DAYS` | no | Default `7`; an inactive member session ends after this window. |
| `SESSION_ABSOLUTE_DAYS` | no | Default `30`; this cap never extends, even with regular refresh. Must be at least `SESSION_IDLE_DAYS`. |
| `AUTH_REFRESH_COOKIE` | no | Default off. `1`/`true`/`yes`/`on` issues the HttpOnly refresh cookie and enables cookie refresh/logout with CSRF checks. This is the only owner of the transport: the website reads `GET /api/v1/auth/capabilities` at runtime, so no web rebuild is needed when it changes. Cookie mode requires web/API origins whose site boundary is explicitly listed in `src/config/authDeploymentPolicy.json` (`sites` or `multiLabelPublicSuffixes`) and credentialed CORS; `npm run deploy:check` (also run by compose) refuses a bad or unproven pair with the policy entry to add. |
| `CORS_ORIGIN` | yes | Exact web origin(s), comma separated; `*` is rejected. |
| `PUBLIC_WEB_URL` | yes | Public **https** web origin used in email links. |
| `PUBLIC_API_URL` | yes | Public **https** API origin (including `/api/v1`) used in ICS and reminder links. |
| `INDEXNOW_KEY` | no | IndexNow key (8–128 characters from `a-z`, `A-Z`, `0-9`, `-`) for instant indexing on event create/update. Set the same value on the web app so `/<key>.txt` serves the key file. Empty disables submissions. |
| `MAIL_TRANSPORT` | yes | `http` in production; `log`/`file` are dev/test only and blocked when `NODE_ENV=production`. |
| `MAIL_PROVIDER` | no | `generic`, `resend` or `postmark`; Resend/Postmark derive their endpoint. |
| `MAIL_API_URL`, `MAIL_API_KEY` | yes (http) | Provider JSON endpoint + key. SPF/DKIM/DMARC are configured on the sending domain. |
| `MAIL_FROM` | no | Default `Tillsamanas <noreply@tillsamanas.se>`. |
| `MAIL_WEBHOOK_SECRET` | production | Enables `POST /webhooks/email`; compare with `x-webhook-secret`. Empty disables suppression intake. |
| `EMAIL_PREFERENCES_SECRET` | recommended | HMAC key for preference and one-click unsubscribe links; defaults to `JWT_SECRET`. Rotating it invalidates links already in inboxes. |
| `EMAIL_COMPLAINT_RATE_ALERT` | no | Default `0.001` (0.1%). The ops monitor alerts when the trailing 24h complaint rate reaches it, after at least 100 sends. |
| `OPS_ALERT_WEBHOOK_URL` | required in production | Slack-compatible webhook for FAILED outbox, complaint-rate, 5xx-rate/p95, socket, Redis and overdue-report alerts; production refuses to boot without it. |
| `METRICS_TOKEN` | recommended | Bearer token for `GET /api/metrics`; empty disables the endpoint. The endpoint stays 200 with `db_up 0` during a database outage; see `docs/OBSERVABILITY.md`. |
| `SENTRY_DSN` | required in production | Sentry error tracking for 5xx/unhandled/background errors. Request bodies, headers, cookies, query strings, breadcrumbs and exception messages are scrubbed. Leave empty locally. |
| `POSTGRES_BIND_IP`, `REDIS_BIND_IP` | compose | Loopback (`127.0.0.1`) by default. Override only to a private, firewalled interface; never a public/`0.0.0.0` bind. |
| `REPORT_NOTIFICATION_EMAIL` | production | Safety queue alert recipient; without it reports are stored but nobody is emailed. |
| `OFFICIAL_HOST_DOMAINS` | no | Comma-separated email domains whose verified host accounts may publish events in the reserved Tillsamanas-exclusive category. Default `tillsamanas.se`; matching uses the exact domain after the last `@`, so subdomains and lookalikes never match. A leading `@` is ignored. |
| `EMAIL_WORKER` | no | Default `on`; sends the outbox and scans the 24-hour reminder window every 30s. Dedupe keys are safe across replicas. |
| `WEB_SITE_URL`, `WEB_API_URL`, `WEB_API_ORIGIN`, `WEB_SENTRY_DSN`, `WEB_SENTRY_ENVIRONMENT`, `WEB_SENTRY_RELEASE` | compose | Build args of the web image; rebuild the image when they change. `WEB_SENTRY_DSN` empty disables browser error tracking; a DSN is also passed at runtime so the CSP allows its exact origin. |

Run `docker compose up --build -d` to start `web`, `lb`, `backend` (2 replicas),
`postgres` and `redis`. Only nginx publishes a public port; Postgres and Redis
are loopback-bound by default (override only to a private, firewalled
interface), and the backend is `expose`-only, so the database cannot bypass
moderator sessions or the allowlist.
The `migrate` service applies migrations first. Compose
passes `PUBLIC_WEB_URL`, `PUBLIC_API_URL`, `MAIL_PROVIDER`,
`MAIL_WEBHOOK_SECRET`, `REPORT_NOTIFICATION_EMAIL`, `EMAIL_WORKER`,
`EMAIL_PREFERENCES_SECRET`, `EMAIL_COMPLAINT_RATE_ALERT`,
`OPS_ALERT_WEBHOOK_URL`, `METRICS_TOKEN`, `MODERATOR_JWT_SECRET`,
`WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGIN`, `WEBAUTHN_RP_NAME`, `ANDROID_CERT_SHA256`
(web and backend), `APPLE_TEAM_ID` (web), `MODERATION_IP_ALLOWLIST`, `INDEXNOW_KEY`,
`MODERATION_TRUSTED_PROXY_IPS` and the moderator session/TTL/retention settings
explicitly; a missing or non-https public origin, a missing provider key, or a
missing moderator/operator configuration refuses to boot instead of sending
broken links or silently dropping alerts.
Pull requests run `.github/workflows/pr.yml` and gate five parallel jobs:
lint + source/test typechecks, unit coverage plus the coverage inventory check,
a production build with the migration safety checks, the OpenAPI contract, and
the authorization matrix plus its focused middleware and moderator auth tests.
Run the same checks locally: `npm run lint`, `npm run typecheck`,
`npm run test:typecheck`, `npm run test:coverage`, `npm run coverage:arms:check`,
`npm run build`, `npm run test:migrations`, `npm run contract:check` and
`npm run authorization:check`. Integration suites
(`test:regression`, `test:e2e:security`) still need real Postgres/Redis and stay
out of the fast pull-request gate.

A separate `.github/workflows/dependency-security.yml` workflow runs on every
pull request, merge-queue check, push to `main`, daily schedule and manual
dispatch. It installs the lockfile with `npm ci --ignore-scripts --no-audit
--no-fund`, fails on any `npm audit --audit-level=low` advisory, runs
OSV-Scanner v2.8.1 against `package-lock.json`, and on pull requests in public
repositories runs GitHub dependency review; any finding fails the
`Dependency audit and OSV scan` check. Keep that check required in branch
protection and require branches to be up to date or use a merge queue.

Frequent (15-minute) encrypted backups, the automated monthly restore drill,
stale-backup/drill alerts and the sensitive-data integrity checks are documented
in `docs/RUNBOOK.md` and `docs/PRODUCTION_RESILIENCE.md`. Correlation ids, the metrics/histogram
contract, multi-replica scrape rules and browser error tracking are documented
in `docs/OBSERVABILITY.md`. Sentry is the only telemetry enabled now; product
analytics is deferred until the event model is defined.

---

## ðŸ“¡ REST API Reference

All protected endpoints require the HTTP Header:
```http
Authorization: Bearer <jwt_token>
```

### Error responses

All failures use `{ "success": false, "message": string }`. Validation failures
return HTTP 400 with a stable `errors` array containing only
`{ "path": (string|number)[], "message": string }`. Internal validator fields
(`code`, `expected`, `pattern`, `origin`, `format`) are never exposed, so clients
can rely on this shape across dependency upgrades.

### Authentication (`/api/v1/auth`)

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/register` | Creates an unverified account; requires `acceptGuidelines: true`. |
| `POST` | `/login` · `/refresh` | JWT access token (15m) and rotating refresh token. With `AUTH_REFRESH_COOKIE=1`, login omits the refresh token from the body and sets an HttpOnly cookie; refresh still accepts a body token from a native client that already holds one. |
| `POST` | `/logout` · `/logout-all` | Revokes the current session or every session. |
| `POST` | `/forgot-password` · `/reset-password` | One-time reset link; reset revokes all sessions. |
| `POST` | `/verify-email` · `/resend-verification` | One-time 24h verification token. |
| `POST` | `/accept-guidelines` | Records a fresh acceptance when the public version changes. |
| `POST` | `/change-password` | Current + new password; revokes every other session and keeps the caller's. |
| `POST` | `/confirm-email-change` | Consumes one side of a two-sided email-change token. |

### Events (`/api/v1/events`)

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Upcoming/archive feed with city/category/search filters, cursor pagination, `isGoing`, `cancelledAt`. |
| `GET` | `/:id` | Detail; `attendees` is present only for the host. |
| `POST` | `/` | Create; requires verified email or manual `canHostOverride`. |
| `PATCH` | `/:id` | Host edits time, place, capacity or copy; material changes notify attendees. |
| `DELETE` | `/:id` | Host cancels; the row stays for history and stops all joins. |
| `POST` | `/:id/rsvp` | Toggle RSVP; 409 once cancelled or ended. |
| `GET` | `/:id/calendar.ics` | Downloadable ICS, including cancellation status. |

### Users, location and safety (`/api/v1/users`)

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/me` | Current profile, guidelines acceptance and preferences. |
| `PUT` | `/me` | Name, bio, interests, a city from the controlled list (coordinates derived server-side), notification and reminder prefs. |
| `GET` | `/me/export` | JSON download of the member's own data. |
| `GET` | `/me/sessions` | Active sessions with `current`; never exposes token hashes. |
| `DELETE` | `/me/sessions/:id` | Revoke one owned session (another member's id is 404). |
| `POST` | `/me/sessions/revoke-others` | Revoke every active session except the caller's. |
| `POST` | `/me/email-change` | Password-confirmed two-sided email change; password rotation invalidates pending links (see `docs/ACCOUNT_SECURITY.md`). |
| `DELETE` | `/me` | Password-confirmed anonymising soft delete with receipt email. |
| `GET` | `/nearby` | Real viewer origin; returns `locationUnknown: true` when no city is set. |
| `GET` | `/:id` | Public profile; blocked/private profiles are hidden. |
| `POST/DELETE` | `/:id/block` · `GET /me/blocks` | Mutual access block, undoable by the blocker. |

### Invites and chat (`/api/v1/invites`, `/api/v1/chat`)

`POST /invites` rejects self-invites, private/demo recipients, a second PENDING
invite per pair, more than five invites per pair per 24h, and event invites from
someone who is neither the host nor an attendee. Accepting an invite creates one
conversation per pair; chat stays locked until that acceptance. Blocking stops
messages in both directions, and a deleted member's thread is read-only.

### Reports, notifications and webhooks

`POST /reports` accepts `PROFILE`, `MESSAGE` or `EVENT` targets with a controlled
reason, stores a durable moderation row and queues an alert when
`REPORT_NOTIFICATION_EMAIL` is set. `GET /notifications` and
`PATCH /notifications/:id/read` and `POST /notifications/read-all` drive the in-app bell; lifecycle changes also emit
Socket.IO `event_notification` and `event_changed`. `POST /webhooks/email` accepts generic, Postmark, Resend or SendGrid bounce/complaint shapes when
`MAIL_WEBHOOK_SECRET` is configured.

### Member authentication and WebAuthn origins

Member login is password-only. Member MFA and passkey endpoints were removed on
2026-12-26, so no `/auth/mfa*` route is mounted and no passkey verification call
site exists at present.

The WebAuthn origin configuration remains in `config.webauthn`: `WEBAUTHN_RP_ID`,
`WEBAUTHN_ORIGIN` and `WEBAUTHN_RP_NAME` define the relying party (defaults from
`PUBLIC_WEB_URL`), and `expectedOrigins` is the deduplicated list of the web
origin plus every Android WebView origin
`android:apk-key-hash:<base64url(SHA-256 signing certificate)>` derived from the
comma-separated colon-hex fingerprints in `ANDROID_CERT_SHA256` (the same value
`assetlinks.json` uses). `src/services/webauthnOrigins.ts` owns that derivation
and a malformed fingerprint refuses boot. Unit tests verify the origin list with
the real `@simplewebauthn/server` verifier and a software authenticator; when
passkey routes return, both registration and assertion verification must pass
`config.webauthn.expectedOrigins` as `expectedOrigin`.

### Moderator operations

Moderation is a separate principal, not a member role. `POST /moderation/auth/login`
checks the password and creates a server-side `ModeratorSession` plus a
short-lived JWT bound to it (the token is returned to API clients and set as an
HttpOnly cookie for the browser console). Every route is also gated by
`MODERATION_IP_ALLOWLIST` (mandatory in production). Operator accounts are
created or rotated with `npm run moderator:create`. Sessions have idle and
absolute TTLs, record IP/device, and can be listed or revoked immediately.
Suspend/unsuspend, hide/restore, report decisions and host-review/appeal
decisions require a fresh password re-entry (`REAUTH_REQUIRED` otherwise).
`ModeratorAuthEvent` records password, re-auth, new-IP and session events with a
bounded `MODERATOR_AUTH_EVENT_RETENTION_DAYS` retention. The queue
supports list/read/resolve/dismiss, host-review approve/reject, event and message
hide/restore, user suspend/unsuspend, an append-only `ModerationAction` audit
with the acting moderator, and `/stats` for the 24-hour first-response SLA.
Report evidence is captured at report time and survives deletion of the target.
A suspended member loses existing access tokens, refresh and socket writes, but
can still browse the public feed as a guest.

The operator surface is a thin console served by this API on the same origin
(`GET /moderation/console`, see `docs/MODERATION_CONSOLE.md`). It is deliberately
not rendered by the web app: a Next.js proxy would make every request arrive
from the web server's IP and defeat the allowlist. The shell contains no data;
the moderator session lives in an `HttpOnly`, `SameSite=Strict` cookie scoped to
`/api/v1/moderation`, and every data call is authorised server-side. The compose backend is `expose`-only, so only nginx is published;
X-Forwarded-For is honoured only when the socket peer is in
`MODERATION_TRUSTED_PROXY_IPS`. A spoofed header on a direct backend connection
cannot become an allowlisted operator address.

The queue is multi-ordered (`?queue=newest|urgent|overdue|unread`) and pages with a
keyset cursor, so 200 pending reports never hide the newest item or the overdue
one. Evidence is excluded from both the list and the report detail: reading it
is `GET /moderation/reports/:id/evidence`, and **every** view writes an
`EVIDENCE_VIEWED` action naming the moderator. `ModeratorAuthEvent` records
successful and failed sign-ins, re-auth attempts, new-IP events and session
revocations.

Resolve and dismiss notify the reporter (in-app plus a generic email) without
naming the action taken or any other member. A suspension queues a transactional
notice with the reason, end date and a signed appeal link; because the link does
not use a member session it works while the account is suspended. Appeals are
rate-limited in the database, listed in the console, and every decision is
audited (`APPEAL_ACCEPTED`/`APPEAL_REJECTED`). Host-review decisions notify the
member too, and a rejection can only leave an existing hosting override in
place; it never clears one granted for an unrelated reason.

`SAFETY_SLA_OWNER`, `SAFETY_SLA_BACKUP`, `SAFETY_ESCALATION_EMAIL`,
`SAFETY_FIRST_RESPONSE_HOURS` and `SAFETY_URGENT_RESPONSE_HOURS` make the SLA
operational; owner and escalation address are mandatory in production.

### Hidden-event visibility guarantee

Moderation hides an Event without relying on Socket.IO delivery order. The
system-generated frames below are invalidation signals, not copies of the
event:

- `event_changed` carries only `{ eventId, kind }`.
- `notification` and `event_notification` carry only `{ id, type, createdAt }`.
- `invite_received` carries `{ inviteId, type, senderName, eventId, planType }`.
- `invite_accepted` carries `{ inviteId, acceptedByName, conversationId }`.
- `new_message_notification` carries `{ conversationId, senderId, messageId }`.

None of the frames listed above carries the event title, description, venue,
private details or message text. A client that acts on one re-fetches the
authoritative API (notifications, invites, event detail or thread). Event
serializers omit hidden events; private venue and details are returned only to
the host and approved attendees. Public serializers redact the current and every
recorded previous private venue, plus address-shaped strings when a private venue
exists, so a pre-fix row cannot leak an old address. Invite serializers omit hidden event content,
and moderation deletes event notification rows when it hides an Event. Hidden
messages are omitted from conversation previews, unread counts and chat history;
`message_hidden` and `message_restored` carry only `{ messageId, conversationId }`.
A re-fetched thread still contains non-hidden user-authored messages exactly as
authored. Older or native clients
that read `new_message_notification.text` must stop relying on it and re-fetch
the thread; the field is intentionally gone. Hide also scrubs the old
auto-greeting (identified by the server-owned `isSystem` flag, not a client
`clientMessageId` alone), the conversation context title, notification rows and
queued email. It cannot recall an email that a provider has already accepted.

**Pre-history limitation:** a private venue that was overwritten before
`Event.privateVenueHistory` existed cannot be reconstructed from the database.
The serializer still removes common address-shaped strings whenever a private
venue exists, but an arbitrary prose description of an old meeting point needs a
one-time operator review of legacy events with a private venue and non-empty
public copy. Every change made after this migration records the previous value,
so the exact guarantee applies to those rows.

`receive_message` is the authorized delivery of one participant's own text to
the conversation room. It carries that text even when it contains a hidden
Event title, description or venue typed by a participant, before or after hide.
That is user-authored content and is outside the scrub guarantee by design: a
member can always type a title into a private chat; rewriting that message would
destroy evidence and cannot be made reliable (case, translation, partial
titles, false positives). The same applies to history fetched after a hide. The
checked-in web client does not consume `new_message_notification`; it joins a
Socket.IO room for every conversation it loads (`ChatSession.applyConversations`)
and receives message text through `receive_message`. Report evidence keeps the
original title for moderators even when the live surface is scrubbed.

---

## âš¡ Real-Time WebSocket Engine (Socket.IO)

Clients connect to `ws://localhost:4000` passing the JWT token in auth handshake:

```javascript
import { io } from "socket.io-client";

const socket = io("http://localhost:4000", {
  auth: {
    token: "Bearer <jwt_token>"
  }
});

// Join conversation room
socket.emit("join_conversation", conversationId);

// Send message
socket.emit("send_message", {
  conversationId: "conv-123",
  text: "Hej! Ska vi fika pÃ¥ SÃ¶dermalm?"
});

// Listen for incoming messages. The server emits `receive_message`; the
// one-shot `server_instance` frame names the replica that owns the socket.
socket.on("receive_message", (message) => {
  console.log("New message received:", message);
});

// Typing indicator
socket.emit("typing", { conversationId: "conv-123", isTyping: true });
socket.on("user_typing", ({ userId, isTyping }) => {
  // Update UI typing state
});
```

---

## Client integration status

There is no iOS or Android app source in this repository; the current web client is the Next.js app in the separate `Tillsamanas-frontend` repository. Native clients remain planned and should be built against the machine-checked contract in `docs/openapi.snapshot.json` / `GET /api/openapi.json` when scheduled. The archived static site is history, not a supported client.

## ðŸ³ Docker Production Deployment

To run in production with PostgreSQL and Redis:
```bash
docker-compose up --build -d
```
This launches:
- `tillsamanas-backend` on `http://localhost:4000`
- `postgres` on `127.0.0.1:5432` by default with persistent storage
- `redis` on `127.0.0.1:6379` by default for socket clustering

PostgreSQL/Redis are internal-only by default. Override `POSTGRES_BIND_IP` or
`REDIS_BIND_IP` only for a private, firewalled interface; never publish them
publicly. See `docs/RUNBOOK.md` for the backup/drill procedure and `docs/PRODUCTION_RESILIENCE.md` for targets and alerts.



---

### Regression suite (chat)

`npm run test:regression` starts an isolated Postgres + Redis (compose project
`tillsamanas-regression`), applies migrations, boots the API and Socket.IO, and
runs the chat regression suite against real Postgres. See
`scripts/regression/README.md` for coverage, the external-database mode, and
`npm run test:typecheck` for the suite's typecheck.


---

### Local database without Docker

`docker compose up -d postgres` is the documented path, but a contributor
without a running Docker daemon still needs the real PostgreSQL the API
requires. `bash scripts/dev-db-init.sh` creates a project-local cluster in
`backend/.pgdata` (127.0.0.1 only, port 55432) and writes the matching URL to
`backend/.env.database-url`:

```bash
bash scripts/dev-db-init.sh        # create (first run) and start
# merge .env.database-url into .env, then:
npm run db:deploy && npm run db:seed
npm run dev                        # PORT=4000 npm run dev if your shell sets PORT=0
bash scripts/dev-db-init.sh stop   # stop the cluster
```

On Windows the script needs the PostgreSQL binaries on `PATH`, or `PGBIN`
pointing at their directory (for example `/c/Program Files/PostgreSQL/18/bin`).
It deliberately runs them with a cleaned `PATH`: Git Bash's MSYS2 DLLs make the
PostgreSQL server children crash with `0xC0000142` otherwise.

### Two-account end-to-end test

Start the API in explicit test mode so the two suites can run back-to-back from
one loopback address without sharing the production auth limiter budget:

```bash
NODE_ENV=test RATE_LIMITS_DISABLED=1 PORT=4000 node dist/server.js
```

```bash
npm run test:e2e           # against http://127.0.0.1:4000
E2E_ORIGIN=http://host:4000 npm run test:e2e
npm run test:safety        # the 40-check safety/access suite
npm run test:event-management  # my events, chat, comments, guest removal, delete
```

The two-replica gate brings up its own stack (two addressable API containers,
Redis, a sticky nginx LB and Postgres on ports 4210–4214) and runs the cross-replica Socket.IO checks (delivery, read receipt, hidden
suppression) plus a no-Redis negative control:

```bash
npm run test:two-replica                # exit 0: delivery across replicas proven
npm run test:two-replica -- --no-redis  # exit 1, expected: no cross-replica delivery
```

Use `npm run test:two-replica` (or `bash backend/scripts/ci/run.sh verify`)
after changing the Socket.IO adapter, the LB config or the chat gateway. See
`test/two-replica/run.sh` for ports and cleanup.

The email launch-gate suite is self-contained; it starts a disposable
PostgreSQL, applies migrations and starts the real API with the `file` mail
transport:

```bash
npm run test:mail
```

`test:mail` proves the RFC 8058 headers and POST, the localized preference and
unsubscribe pages, scoped capability tokens, fresh resend tokens, the daily
canary and its pending/missing/stale/FAILED alert policy, typed bounce/complaint events
with deduplicated retries and real 24h rates, the 30-day event prune, and a real
retry-to-FAILED-to-alert cycle against a closed provider port. SPF/DKIM/DMARC
and Gmail/Outlook inbox placement still need a real domain and are covered by
`docs/EMAIL_DELIVERABILITY.md`.

Unlike `test:regression` (in-process server, isolated compose database), this
script talks to the already-running API over HTTP and Socket.IO, the way the
website does, so it also covers CORS wiring and the configured `DATABASE_URL`.
It registers throwaway `@example.test` accounts (cleaning earlier runs at
start) and verifies the host through the real mail-file link. It checks: the
public feed, 401s, duplicate-email 409, refresh rotation under concurrent use,
guidelines acceptance, verified hosting, host-only guest lists, event edit and
cancel permissions, attendee notifications, cancelled RSVP blocking, ICS
status, invite rules (self/private/duplicate/unrelated sender), blocking,
report queueing, one conversation per pair, owner-only history, idempotent
messages, soft-delete tombstone + receipt, and realtime delivery before and
after a socket reconnect.

## Demo data

Everything the seed writes is sample content: five members, three events, two
invites and one unlocked chat. It is opt-in and off by default. Events carry
`isDemo`, and seeded members now carry the same flag so discovery never shows a
fixture as a real neighbour.

- `npm run db:seed` — prints how to enable it, **writes nothing**, wipes nothing.
- `SEED_DEMO_DATA=1 npm run db:seed` — empties the database, then inserts the
  sample rows. It refuses to run when `NODE_ENV=production` or when
  `DATABASE_URL` does not point at a local/compose database, unless
  `ALLOW_DESTRUCTIVE_SEED=1` is set explicitly.

Every seeded event is written with `Event.isDemo = true`. The API returns that
flag on the feed and on the detail endpoint, so a client can never mistake a
sample row for a real gathering — the web app turns it into a language-correct
"demo data" banner and a per-card badge. A user-created event is stored with
`isDemo = false` and is never labelled.

`npm run test:e2e` creates the event it needs, so it passes on an empty database
and on a demo-seeded one. It also fails if the seed ever creates an event
without `isDemo: true`, if a seeded row reaches the public feed unlabelled, or if
a conversation opened from a sample event loses its demo flag.
