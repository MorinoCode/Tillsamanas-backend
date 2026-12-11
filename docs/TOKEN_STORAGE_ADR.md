# ADR: harden browser token storage

- Status: **Accepted; Phases 1–2 shipped behind the runtime
  `AUTH_REFRESH_COOKIE` capability (default off). The stage-3 deployment gate
  is shipped; default-on cleanup and native-client migration are still open.**
- Date: 2026-12-07
- Scope: member sessions in the Next.js web client
- Out of scope: the moderator console (separate principal, MFA, operator
  network), native clients, and the API's bearer-token contract

## Context

Before this change, the web client kept both member tokens in `localStorage`:

| Key | Token | Lifetime |
| --- | --- | --- |
| `tills_token` | access JWT | `JWT_ACCESS_EXPIRES_IN`, 15 minutes by default |
| `tills_refresh` | rotating refresh token | `REFRESH_TOKEN_TTL_DAYS`, 30 days by default |
| `Session.idleExpiresAt` | server-side inactive-session cap | `SESSION_IDLE_DAYS`, 7 days by default |
| `Session.absoluteExpiresAt` | server-side fixed cap from first sign-in | `SESSION_ABSOLUTE_DAYS`, 30 days by default |

`website/lib/api.ts` read them on boot, attached the access token as
`Authorization: Bearer`, and rotated the pair through `POST /auth/refresh`.
The API read credentials only from that header
(`backend/src/middlewares/auth.ts`); CORS was configured with an origin but
without `credentials: true` (`backend/src/app.ts`). The Socket.IO handshake
also carries the access token in `auth.token` (`website/lib/socket.ts`).

The CSP is deliberately permissive for scripts (`script-src 'self'
'unsafe-inline'`) because the App Router inlines the RSC payload into
statically generated HTML. A nonce cannot be matched to cached HTML. Therefore
CSP is not a reliable mitigation for an XSS in the app: any injected same-origin
script can read `localStorage` and exfiltrate a 30-day refresh token. The access
token is short-lived, but the refresh token is not.

## Decision

Adopt a **cookie-backed refresh session with an in-memory access token** for the
web client, behind a reversible feature flag, while preserving the existing
bearer request contract for native clients.

1. When `AUTH_REFRESH_COOKIE=1`, the API sets the refresh token in an
   `HttpOnly` cookie on login, registration and every successful refresh. The
   cookie is always `Secure`, `SameSite=Strict`, `Path=/api/v1/auth`, and has
   no `Domain` attribute (host-only). Chromium treats loopback `http://localhost`
   as a secure context, so local verification works without weakening the
   attribute. Flag off sets no cookie.
2. The web client keeps the access token **in memory only**. It no longer writes
   either token to `localStorage` and no longer reads the refresh token from
   JavaScript.
3. On boot, the client calls `POST /auth/refresh` with `credentials: 'include'`
   to recover a session from the cookie. A failed refresh is the signed-out
   state; a network failure keeps the in-memory state and retries later.
4. `POST /auth/refresh` and `POST /auth/logout` accept either the cookie or the
   legacy body token. If both are present they must identify the same session;
   otherwise the request is rejected without rotating anything.
5. Cookie-authenticated refresh and logout require an allowed `Origin` and a
   custom `X-Requested-With: fetch` header. `SameSite=Strict` is the primary
   CSRF control; the origin check is defense in depth. No state-changing GET is
   introduced.
6. Logout clears the cookie and revokes the session. Logout-all revokes every
   session and clears the cookie in the same response. Password reset and
   account deletion do the same.
7. Native clients keep the legacy body-token contract while the flag is off.
   With the flag on, login/registration intentionally omit the refresh token
   from JSON; a request that presents no cookie can still refresh with a body
   token it already holds. Native-client migration (or a separately negotiated
   login mode) is therefore required before the flag becomes the default.

The refresh token is never returned in a response body to a request that used
the cookie path. This keeps a future XSS from replaying the refresh token even
if it can read the response JSON of a refresh call.

## Why not the alternatives

- **Status quo plus stricter CSP.** The App Router's inline RSC payload prevents
  a nonce-based `script-src` without giving up static/ISR rendering. CSP remains
  useful defense in depth, but it cannot be the control that protects a 30-day
  credential.
- **Same-origin BFF proxy in Next.js.** This is the strongest boundary: the
  browser talks only to the web origin, and the proxy holds the tokens. It also
  requires proxying Socket.IO (including WebSocket upgrades), changes the
  deployment topology, and makes every API call depend on the web tier. It is a
  reasonable later step, not the first one.
- **HttpOnly cookies for the access token too.** Every state-changing request
  then needs CSRF tokens, and the socket handshake needs a separate cookie
  design. The access token is short-lived and useful to JavaScript for
  `Authorization` and socket auth; keeping it in memory limits the change while
  removing the long-lived credential from JavaScript.

## Threat model

| Threat | Before | After |
| --- | --- | --- |
| XSS reads `localStorage` | 30-day refresh token and 15-minute access token stolen | No token in storage; at most the in-memory access token for the current document, not refreshable without the HttpOnly cookie |
| Malicious browser extension | Can read `localStorage` | Can read page memory/DOM, but not the HttpOnly cookie; residual risk remains |
| CSRF on refresh/logout | Body token required, so cross-site form posts cannot guess it | `SameSite=Strict` + Origin + custom header; cookie is not sent cross-site |
| Refresh-token replay | Rotating token; a stolen token can be replayed until the legitimate client rotates | Rotation plus a short idempotent grace for concurrent tabs on the cookie path. Replay outside the grace revokes the session family, writes a security event and alerts an operator; see [`REFRESH_ROTATION_ADR.md`](./REFRESH_ROTATION_ADR.md). The native body path keeps its stricter single-use contract (401 without revocation). |
| Shared device | Tokens survive until logout/expiry | Cookie survives, but access token is memory-only; logout clears both |
| Native client breakage | Body tokens | Unchanged; cookie is absent for native requests |

Residual risk after this ADR: an XSS can still act as the user for up to the
access-token lifetime, and a compromised browser/extension can read page
memory. The goal is to remove the long-lived credential from JavaScript, not to
claim XSS immunity.

## Rollout phases

Each phase is independently shippable and reversible.

### Phase 0 — approval and baseline (done)

- Decision owner: project owner; rollout is gated per deployment.
- Current token lifetimes and the CSP exception are recorded here.
- The browser test in `website/tests/e2e/auth-cookie.spec.ts` proves storage
  contains no member token after login and reload in the new mode.

### Phase 1 — backend dual mode (shipped behind `AUTH_REFRESH_COOKIE`)

- Sets the cookie on login, registration and refresh; the refresh token is not
  included in the body when the request presented the cookie.
- Accepts the cookie on refresh/logout; rejects a body/cookie session mismatch.
- Enforces the Origin and `X-Requested-With` checks on cookie-authenticated
  refresh/logout.
- Clears the cookie on logout, logout-all, password reset and account deletion.
- Keeps the body path for native clients and for the flag-off rollback.
- Tests are in `backend/tests/controllers/auth-cookie.test.ts` and cover cookie
  attributes, rotation, replay, mismatch, missing/invalid Origin, cross-origin
  POST, logout, logout-all, reset, deletion, the native body path and flag off.

### Phase 2 — web client memory-only (shipped, single runtime capability)

- The website no longer has a cookie build flag. It reads
  `GET /api/v1/auth/capabilities` at boot; cookie mode puts both tokens out of
  `localStorage`/`sessionStorage` and deletes stale legacy keys, while body mode
  keeps the legacy pair. `NEXT_PUBLIC_AUTH_TRANSPORT_EXPECT` is assertion-only.
- A mismatch, unreachable capability or weakened cookie/CORS policy blocks
  sign-in with a persistent banner instead of guessing; see
  [`AUTH_DEPLOYMENT_SAFETY.md`](./AUTH_DEPLOYMENT_SAFETY.md).
- The access token lives in the `ApiService` instance. Existing `onTokenChange`
  consumers, including the Socket.IO handshake, receive it exactly as before.
- Boot performs a silent refresh with `credentials: 'include'`; a 401 is the
  signed-out state, while a network failure keeps the in-memory state.
- Auth calls send `credentials: 'include'`; refresh/logout also send
  `X-Requested-With: fetch`.
- A 401 triggers one silent cookie refresh and one retry, including when no
  refresh token is readable.
- Tests: `website/tests/unit/api.test.ts` cookie-mode cases, plus the real
  browser proof above.

### Phase 3 — deployment gate and default-on (gate shipped; default-on open)

- Remove the legacy storage shim after one release (or 30 days, whichever is
  longer).
- Turn the flag into the default; keep the body path only for clients that do
  not send a cookie.
- Decide whether the web/API deployment is same-site for every target
  environment. If an environment is cross-site, `SameSite=Strict` blocks the
  cookie and the BFF proxy is required there; do not flip that environment's
  flag until it is same-site.
- Add a CSP report-only rollout if a report collector is available. Do not
  claim CSP as the token control.

### Phase 4 — review (open)

- Re-run the XSS tabletop and the incident-response runbook.
- Decide whether the BFF proxy is still warranted. If it is, treat it as a new
  ADR; do not bolt it onto this migration.

## Acceptance criteria

- After a browser login, `localStorage` and `sessionStorage` contain no member
  access or refresh token.
- A page reload restores the session through the HttpOnly cookie.
- A cross-origin `POST /auth/refresh` or `/auth/logout` without a valid Origin
  is rejected even if a cookie is present.
- Refresh rotation has one writer per generation. On the cookie path,
  concurrent requests inside `REFRESH_ROTATION_GRACE_SECONDS` receive the
  identical, recomputed token (so the shared cookie cannot be clobbered).
  Replaying an older generation after that window returns 401, revokes the
  session family and records `REFRESH_REUSE_DETECTED`. The legacy body token
  path keeps its pre-grace contract: a used token is a quiet 401.
- Logout, logout-all, password reset and account deletion clear the cookie and
  invalidate the session immediately.
- A native-style request with body tokens and no cookie still works.
- With the flag off, the old body-token flow still works for one release.
- The existing 100% coverage gates and the safety suite remain green.
- No token value appears in logs, telemetry, error reports or the OpenAPI
  examples.

## Verification commands

The cookie browser proof is deliberately outside the default 51-test suite so
the flag-off contract stays unchanged. Run it against a disposable PostgreSQL
and Redis stack with the API built once and the web bundle built with **no
cookie flag** (the API capability selects the transport):

```bash
# API (terminal 1)
cd backend
npm run build
AUTH_REFRESH_COOKIE=1 REFRESH_ROTATION_GRACE_SECONDS=2 DATABASE_URL=... REDIS_URL=... \
  JWT_SECRET=... MODERATOR_MFA_KEY=... CORS_ORIGIN=http://localhost:3344 \
  PUBLIC_WEB_URL=http://localhost:3344 MAIL_TRANSPORT=file MAIL_DIR=... \
  NODE_ENV=test RATE_LIMITS_DISABLED=1 node dist/server.js

# web (terminal 2): no cookie build flag; the API capability selects the mode
cd website
ALLOW_LOCALHOST_SITE_URL=1 ALLOW_HTTP_LOCALHOST=1 \
  NEXT_PUBLIC_SITE_URL=http://localhost:3344 \
  NEXT_PUBLIC_API_URL=http://localhost:4000/api/v1 \
  NEXT_PUBLIC_API_ORIGIN=http://localhost:4000 npm run build
REFRESH_ROTATION_GRACE_SECONDS=2 \
  NEXT_PUBLIC_API_URL=http://localhost:4000/api/v1 \
  PLAYWRIGHT_BASE_URL=http://localhost:3344 npm run test:e2e:cookie
```

The specs use the member login page, so they need no moderator/MFA fixture.
Their teardown removes reserved `@example.test` accounts when `DATABASE_URL` is
set. `auth-cross-tab.spec.ts` also needs `REFRESH_ROTATION_GRACE_SECONDS` in the
Playwright environment with the same value the API runs with, so it can wait
past the grace window and prove the cookie holds the current token.
Use the same host (`localhost`) for the API and web origins; `SameSite=Strict`
is the control being tested. The test fails if the API was built or run
flag-off, because no refresh cookie is set and the login body still contains a
refresh token.

## Rollback

1. Unset `AUTH_REFRESH_COOKIE` (or set it to `0`) on the API and deploy. The
   body path returns immediately; no migration is needed.
2. No web rebuild is needed. The next page load reads
   `refreshTransport: "body"` from `GET /api/v1/auth/capabilities` and returns to
   the body-token flow. This is why the old paired build flag was removed.
3. Existing refresh cookies stop being written. Flag-off code **ignores** them;
   it does not expire them. Until it expires or a later login overwrites it,
   the cookie stays valid server-side and re-enabling the flag can revive it if
   that session was not revoked. Revoke sessions during rollback if that is not
   acceptable.
4. Revoke all member sessions if a cookie-handling defect is suspected. This is
   the existing logout-all primitive, not a new one.

## What shipped and what remains

| Piece | State |
| --- | --- |
| Cookie issuance, rotation, mismatch/CSRF rejection, cookie clearing | Shipped, flag-on |
| Browser memory-only access token and silent refresh | Shipped, runtime capability |
| Real-browser proof of storage/reload/logout | Shipped (`auth-cookie.spec.ts`) |
| Flag-off body flow, backend 100% coverage, Playwright 51 | Preserved and verified |
| Native-client cookie migration | Open; native clients use the flag-off body contract |
| Refresh-token family revocation on replay | Shipped on the cookie path; replay outside the grace window revokes the session family and audits it. Native body tokens keep the strict 401-without-revocation contract. |
| Cross-tab concurrent refresh | Shipped; server-side idempotent grace plus Web Locks/BroadcastChannel |
| BFF/same-origin proxy decision | Open; only required if web/API are cross-site |
| Default-on flip and legacy-shim removal | Open (Phase 3) |

## Open questions for the decision owner

- Confirm the production web/API origins are same-site (for example
  `app.example` and `api.example`). If they are not, `SameSite=Strict` would
  block the cookie and the BFF proxy becomes the only correct option there.
- Confirm whether the native clients can tolerate a short dual-mode window and
  whether they need a version header for telemetry.
- Confirm the maximum acceptable access-token lifetime if the refresh cookie is
  unavailable (for example in private browsing or a blocked-cookie context).
- Decide whether to add a CSRF token in addition to `SameSite=Strict` and the
  Origin check. The recommendation is to start without a second token and add
  one if the threat model changes.

## Non-goals

- No default-on flag change in this delivery. The feature is reversible and the
  legacy body path is exercised by the existing suites.
- The moderator console now receives its session as an `HttpOnly`,
  `SameSite=Strict` cookie scoped to `/api/v1/moderation`; its JavaScript sends
  `X-Requested-With: fetch` and no longer stores or sends a bearer token. The
  console remains a separate principal with MFA, an operator IP allowlist, an
  eight-hour absolute session limit and server-side revocation. Bearer tokens
  remain for explicit non-browser clients.
- No claim of XSS immunity. The measurable improvement is that neither the
  member refresh credential nor the moderator session is readable by page
  script; a script that runs in the page can still act while it runs.
