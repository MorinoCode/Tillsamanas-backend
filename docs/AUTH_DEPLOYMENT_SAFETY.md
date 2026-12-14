# Auth deployment safety: one runtime transport, one release gate

Status: **Implemented 2026-12-08 (stage 3 of the session-security plan).**
Scope: refresh-cookie transport selection, the SameSite boundary, credentialed
CORS and rollback. Rotation behaviour itself is in
[`REFRESH_ROTATION_ADR.md`](./REFRESH_ROTATION_ADR.md); storage in
[`TOKEN_STORAGE_ADR.md`](./TOKEN_STORAGE_ADR.md).

## Decision

`AUTH_REFRESH_COOKIE` on the API is the **only** owner of the decision to use
the HttpOnly refresh cookie. It is evaluated in the running process and
published at:

```
GET /api/v1/auth/capabilities
Cache-Control: no-store
{
  "refreshTransport": "cookie" | "body",
  "cookie": { "name", "path", "sameSite": "Strict", "secure", "httpOnly" } | null,
  "cors": { "credentials", "requestOriginAllowed", "allowedOrigins" }
}
```

The value comes from `src/config/authDeploymentPolicy.json`, the same policy
object that writes and clears the cookie. The endpoint therefore cannot
advertise a transport or attribute the API does not enforce. The site-boundary
decision comes from `src/services/authDeploymentBoundary.mjs`, the shared
implementation imported by the gate, the boot guard and `refreshCapability`.
The policy has two explicit lists for it: `sites` (registrable domains whose
subdomains are one site, such as `tillsamanas.se`) and
`multiLabelPublicSuffixes` (hosting boundaries such as `github.io`, where each
child is its own site). There is no last-two-labels fallback.

The website no longer reads `NEXT_PUBLIC_AUTH_REFRESH_COOKIE`. At boot
`ApiService` calls the capability with `credentials: 'omit'` (so discovery works
even when credentialed CORS is misconfigured), then:

- **cookie**: access token in memory only; refresh/logout use
  `credentials: 'include'`; legacy localStorage keys are removed; refresh uses
  the Web Lock/BroadcastChannel coordination and the server grace window.
- **body**: the existing localStorage access/refresh pair is used.

`NEXT_PUBLIC_AUTH_TRANSPORT_EXPECT=cookie|body` is an **assertion-only test
hook**, not a mode switch. When set and different from the API's answer, the
website refuses to resolve a transport and shows a persistent deployment banner
instead of guessing. Leave it unset in real deployments.

Failure is explicit in both directions:

| API | Website | Result |
| --- | --- | --- |
| cookie | runtime discovery (normal build) | works |
| body | runtime discovery (normal build) | works (legacy body path) |
| cookie | `EXPECT=body` (stale/old build) | boot banner, sign-in blocked |
| body | `EXPECT=cookie` | boot banner, sign-in blocked |
| cookie | capability unreachable / CORS rejects the origin | boot banner, sign-in blocked |

An unreachable capability never falls back to body tokens.

## Same-site and credentialed CORS

`SameSite=Strict` is a browser boundary. Cookie mode requires:

1. `PUBLIC_WEB_URL` is an exact origin (no path or trailing slash) and
   `PUBLIC_API_URL` does not end in an extra slash. They share a registrable
   site **proven** by an explicit policy entry. A path/BFF proxy on the web
   origin is the supported way to cross a site boundary. If an origin matches
   neither `sites` nor `multiLabelPublicSuffixes`, cookie mode fails closed and
   names the narrow candidate boundary to add; it never guesses from the last
   two labels.
2. `CORS_ORIGIN` contains exact browser origins including the web origin.
   Cookie mode also rejects any cross-site origin in that list, because
   SameSite=Strict would drop the cookie for it. A production list may contain
   only `https` origins. Body mode still needs the web origin in CORS; it only
   drops the cookie-specific same-site rule.
3. Production uses `https` for both public origins and every CORS origin.
4. The cookie stays `Secure; HttpOnly; SameSite=Strict; Path=/api/v1/auth`,
   host-only (no `Domain`).

These are checked twice, through **one implementation**:

- **At API boot (production).** `config` calls the shared
  `authDeploymentProblems` and throws `AUTH_DEPLOYMENT_REFUSED: ...` when cookie
  mode is enabled on a cross-site pair, an origin with no proven site boundary,
  a non-https origin, or a credentialed CORS list that omits the web origin or
  contains another site. The process does not start.
- **Before release.** `npm run deploy:check`
  (`scripts/deploy/check-auth-deployment.mjs`) is dependency-free, imports the
  same `authDeploymentBoundary.mjs`, and reads the same JSON policy plus the
  effective env. It exits non-zero with one line per problem. Compose runs it as
  the one-shot `auth-config-check` service and the API declares `depends_on:
  auth-config-check: service_completed_successfully`. Compose runs the gate in
  the deployment's own configuration. No CI workflow runs the negative cases;
  prove the fail path by running `npm run deploy:check` locally with each broken
  configuration before a release (see the evidence table below).

There is no separate gate rule set to drift: the gate, boot guard and runtime
capability call the same functions with the same policy object. CORS entries
must be exact browser origins (no path, query or trailing slash),
`PUBLIC_WEB_URL` must be an exact origin in every transport, `PUBLIC_API_URL`
must not end in a trailing slash, and the shared policy must still be
`SameSite=Strict; Secure; HttpOnly`. A normalized-but-different
origin is a false pass because Express' CORS middleware compares the request
`Origin` byte-for-byte. The capability's `requestOriginAllowed` is false when
the browser's site cannot be proven same-site with the API, so it cannot
advertise a cookie the browser will refuse.

The web and API images no longer share a build flag, so an independent web
build, a Kubernetes rollout or a half-finished rollback cannot silently pair
cookie mode with a body-only client.

### Gate examples

```bash
# Correct same-site cookie deployment: exit 0
AUTH_REFRESH_COOKIE=1 NODE_ENV=production \
  PUBLIC_WEB_URL=https://www.tillsamanas.se \
  PUBLIC_API_URL=https://api.tillsamanas.se/api/v1 \
  CORS_ORIGIN=https://www.tillsamanas.se \
  npm run deploy:check

# Cross-site SameSite=Strict pair: exit 1
AUTH_REFRESH_COOKIE=1 NODE_ENV=production \
  PUBLIC_WEB_URL=https://www.tillsamanas.se \
  PUBLIC_API_URL=https://api.example.test/api/v1 \
  CORS_ORIGIN=https://www.tillsamanas.se \
  npm run deploy:check

# Same-site pair but credentialed CORS omits the web origin: exit 1
AUTH_REFRESH_COOKIE=1 NODE_ENV=production \
  PUBLIC_WEB_URL=https://www.tillsamanas.se \
  PUBLIC_API_URL=https://api.tillsamanas.se/api/v1 \
  CORS_ORIGIN=https://admin.tillsamanas.se \
  npm run deploy:check

# Trailing slash/path is not an origin: exit 1 (the browser would reject it)
AUTH_REFRESH_COOKIE=1 NODE_ENV=production \
  PUBLIC_WEB_URL=https://www.tillsamanas.se \
  PUBLIC_API_URL=https://api.tillsamanas.se/api/v1 \
  CORS_ORIGIN=https://www.tillsamanas.se/ \
  npm run deploy:check

# The web origin is exact in body mode too: exit 1
AUTH_REFRESH_COOKIE=0 NODE_ENV=production \
  PUBLIC_WEB_URL=https://www.tillsamanas.se/ \
  PUBLIC_API_URL=https://api.tillsamanas.se/api/v1 \
  CORS_ORIGIN=https://www.tillsamanas.se \
  npm run deploy:check

# A production CORS list may not contain an http origin: exit 1
AUTH_REFRESH_COOKIE=1 NODE_ENV=production \
  PUBLIC_WEB_URL=https://www.tillsamanas.se \
  PUBLIC_API_URL=https://api.tillsamanas.se/api/v1 \
  CORS_ORIGIN=https://www.tillsamanas.se,http://evil.tillsamanas.se \
  npm run deploy:check

# Body mode is not a free pass: the web origin still needs CORS: exit 1
AUTH_REFRESH_COOKIE=0 NODE_ENV=production \
  PUBLIC_WEB_URL=https://www.tillsamanas.se \
  PUBLIC_API_URL=https://api.tillsamanas.se/api/v1 \
  CORS_ORIGIN=https://admin.tillsamanas.se \
  npm run deploy:check

# An unlisted private suffix has no proven site boundary: exit 1 with the
# exact policy entry an operator can add. It is never assumed to be same-site.
AUTH_REFRESH_COOKIE=1 NODE_ENV=production \
  PUBLIC_WEB_URL=https://a.unlisted.dev \
  PUBLIC_API_URL=https://b.unlisted.dev/api/v1 \
  CORS_ORIGIN=https://a.unlisted.dev \
  npm run deploy:check
```

## Proof matrix

The capability itself is proven by unit/controller tests. The deployment matrix
is exercised against a real running API over HTTP, with the web-side expectation
asserted the same way the browser build does:

| Case | Real request | Required result |
| --- | --- | --- |
| API cookie-on, web body expectation | `GET /auth/capabilities` on a cookie-on API, compare with `body` | mismatch; browser shows the deployment banner, no login attempt is made |
| API cookie-off, web cookie expectation | `GET /auth/capabilities` on a body API, compare with `cookie` | mismatch; `cors.credentials=false`, so a cookie web would also fail CORS |
| API cookie-on, correct runtime web | `GET /auth/capabilities` + Playwright cookie suite | `200`, cookie login/reload/logout pass, no tokens in storage |
| API cookie-off, correct runtime web | flag-off `npm run test:e2e` | body-token baseline unchanged |

The deliberate mismatch browser runs build the web once with
`NEXT_PUBLIC_AUTH_TRANSPORT_EXPECT=body` and once with `=cookie`; the value is
inlined only for that proof and is not a deployment switch.

The matrix runs from `frontend/scripts/run-deployment-browser-proofs.sh` against
a real PostgreSQL and Redis supplied by `DATABASE_URL` and `REDIS_URL`; it builds
the backend and web, installs Chromium, and runs the proofs. No CI workflow runs
it, so it is a local or staging proof rather than a gate. It builds the web
three times, starts the real
API/web on 4000/3344, and runs: cookie suite; API-cookie/web-body mismatch;
API-body/web-cookie mismatch; CORS rejection with the API reachable; and the
same CORS spec with the API intentionally stopped, which must exit non-zero.
The CORS spec's first assertion is a successful capability request through
Playwright's request context; a stopped API therefore fails before the banner
assertion, so the test cannot pass for the wrong reason.

## Rollback

1. Set `AUTH_REFRESH_COOKIE=0` on the API and deploy. **No web rebuild is
   required**: the next page load reads `refreshTransport: "body"` and returns to
   the body-token flow. Run `npm run deploy:check` first; body mode ignores the
   cross-site SameSite rule, but it still requires the exact web origin in
   `CORS_ORIGIN`, explicit CORS in production, and https public URLs, so a
   half-configured environment cannot pass just because the cookie is off.
2. Existing refresh cookies are ignored by flag-off code, not expired. Revoke
   affected sessions if the rollback is suspicious; otherwise let them expire
   or be overwritten by a later cookie-mode login.
3. `REFRESH_ROTATION_GRACE_SECONDS=0` remains available for a rotation incident
   without changing the transport (see the rotation ADR).
4. A BFF/proxy rollout is the alternative when the product must use cookie mode
   across sites. Until then, leave cookie mode off for that environment.

## Tests and gate evidence

- `backend/tests/unit/auth-deployment.test.ts` — site-key calculation (subdomain,
  localhost, IP, multi-label and private suffix), exact-origin, policy syntax,
  all gate problems and the body-mode CORS baseline.
- `backend/tests/unit/config.test.ts` — production refuses a cross-site cookie
  pair and a CORS list without the web origin in both transports; same-site
  cookie mode boots.
- `backend/tests/controllers/auth-cookie.test.ts` — capability advertises the
  exact cookie attributes/credentials and `no-store`; `auth.test.ts` covers the
  flag-off body capability.
- `frontend/tests/unit/api.test.ts` — runtime discovery, cookie/body setup,
  assertion mismatch both ways, CORS/attribute refusal, unreachable API, timeout
  abort and single-flight.
- `frontend/tests/unit/app-context-edge.test.tsx` — persistent localized banner
  and retry after a mismatch.
- `backend/scripts/deploy/check-auth-deployment.mjs` — run by compose and before
  a deploy;
  matched config exits 0, cross-site, missing credentialed-CORS and unlisted
  site-boundary configs exit 1. It imports the shared boundary module.
- `frontend/scripts/run-deployment-browser-proofs.sh` — the local matrix for
  cookie, both mismatch directions and CORS reachable/unreachable.

### Executed evidence (2026-12-08)

| Check | Result |
| --- | --- |
| `npm run deploy:check`, same-site cookie config | exit 0, `AUTH_DEPLOYMENT_CHECK=PASS transport=cookie` |
| same, cross-site web/API pair | exit 1, `PASS` not printed; names both site keys and the BFF/flag-off choices |
| same, same-site but `CORS_ORIGIN` omits the web origin | exit 1, actionable CORS message |
| same, `CORS_ORIGIN` has a trailing slash or path | exit 1, "exact http(s) origins" (no normalization false pass) |
| same, `PUBLIC_WEB_URL` has a trailing slash or path | exit 1 in both transports, "PUBLIC_WEB_URL must be an exact origin"; the gate and boot guard receive the raw value, not a normalized one |
| same, production `CORS_ORIGIN` contains an http origin | exit 1, "CORS_ORIGIN must contain only https origins in production" |
| same, `PUBLIC_API_URL` ends with a slash | exit 1, "PUBLIC_API_URL must not end with a trailing slash" |
| cookie mode on `a.foo.example.dev` / `b.foo.example.dev` | exit 1, the message names the narrow `"foo.example.dev"` boundary, never a two-label `"example.dev"` guess |
| same, body mode on a cross-site pair with the web origin in CORS and https | exit 0 (`transport=body`); rollback is not blocked |
| same, body mode with `CORS_ORIGIN` omitting the web origin | exit 1, browser CORS baseline is not cookie-only |
| same, body mode with no `CORS_ORIGIN` or an http public URL in production | exit 1, matching the API's boot validation |
| cookie mode on `a.github.io` / `b.github.io` | exit 1, listed private suffix is a site boundary |
| cookie mode on `a.repl.co` / `b.repl.co` | exit 1, `repl.co` is a listed boundary so the sites differ; no last-two-labels fallback |
| cookie mode on `a.unlisted.dev` / `b.unlisted.dev` | exit 1, `Cannot prove a site boundary ... add "unlisted.dev" to "multiLabelPublicSuffixes" ... or "sites" ...`; no last-two-labels fallback |
| unlisted three-label pair such as `a.foo.example.dev` | exit 1, guidance names `"foo.example.dev"` and explicitly warns against broadening to a two-label guess |
| real production boot with the same unlisted-suffix cookie env | exited 1 before listening: `AUTH_DEPLOYMENT_REFUSED: Cannot prove a site boundary ...` |
| real production config on the matched `tillsamanas.se` pair | config loaded successfully; same-site pair still boots |
| `docker compose config` with a correct cookie env | exit 0; `auth-config-check` is present and `backend` waits on `service_completed_successfully` |
| cookie Playwright suite, API `AUTH_REFRESH_COOKIE=1`, web built with no cookie flag | 2 passed (login/reload/logout and two-tab refresh) |
| deliberate mismatch, API cookie-on + web `EXPECT=body` | 1 passed; banner shown, no refresh cookie/token created |
| deliberate mismatch, API cookie-off + web `EXPECT=cookie` | 1 passed; banner shown, no refresh cookie/token created |
| real-browser credentialed-CORS rejection, API cookie-on with `CORS_ORIGIN` excluding the web origin | 1 passed; the spec proves reachability, `refreshTransport=cookie` and `cors.credentials=true`, then a browser fetch with `credentials: 'include'` is blocked, banner shown, no refresh cookie |
| same CORS spec with the API stopped | exits 1 at the readiness assertion, so it cannot pass for the wrong reason |
| flag-off backend e2e | 41/41 passed |
| default Playwright suite against body mode, seeded DB + file mail | 51 passed in the default parallel run; the `guest-data` failed-search check now compares the full card list so a concurrent host fixture cannot change its first-card assumption |
| `deployment-browser` proof script locally | cookie 2/2; mismatch both directions 1/1 each; CORS reachable 1/1; CORS with API stopped exited 1 at readiness; script printed `DEPLOYMENT_BROWSER_PROOFS=PASS` |
| backend coverage / arms | 100% all metrics (846 tests, including the shared `.mjs` module); inventory current |
| frontend coverage / arms / tsc / lint | 100% all metrics; inventory current; clean |

## Residual risk and limits

- The policy is an explicit, maintained site list rather than a full vendored
  PSL. A new registrable domain must be added to `sites` (or its private suffix
  to `multiLabelPublicSuffixes`) before cookie mode can use it. The shipped
  policy contains the real `tillsamanas.se` entry plus the reserved `example.test`
  TLD used by unit fixtures; it contains no other test domains. This is
  fail-closed, not a false pass: an unlisted origin is refused with an
  actionable message, so the release gate cannot silently accept a genuinely
  cross-site private-suffix pair. The trade-off is that a typo or a new
  provider is a deployment-time failure until the policy is updated; that is
  intentional to keep the gate dependency-free and auditable.
- The image now uses Node 22 (`node:22-alpine`) in the API and compose gate,
  matching CI, because the compiled CommonJS module requires the shared ESM
  boundary file. The Docker image build itself remains environment-dependent
  and is not claimed as executed here.
- The gate runs the same policy and code as the process, but it validates
  configuration, not a live `Set-Cookie` header. Controller tests and the
  cookie Playwright suite assert the header itself.
- CORS is checked for the browser web origin in both transports. Native clients
  do not rely on the cookie, but a body-mode web client still needs the origin
  in `CORS_ORIGIN`; native requests without an `Origin` header are unaffected by
  the browser CORS policy.
- Cookie mode still requires the API to be reachable on a same-site origin; a
  cross-site BFF must proxy the auth endpoints and set the cookie on the web
  origin, which is a separate deployment.
