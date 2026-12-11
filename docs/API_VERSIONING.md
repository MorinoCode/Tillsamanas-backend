# API contract and versioning

The product version of the backend and web packages is `0.1.0`. The API contract
version stays `1.0.0` because `/api/v1` is the current published contract; the
two numbers serve different purposes and must not be merged.

The machine-checked contract is `docs/openapi.snapshot.json`. It is generated
from the same `swaggerDocument` object that serves `/api/docs` and
`GET /api/openapi.json`; there is no second hand-written copy of the contract.

## What is locked

The snapshot contains the documented OpenAPI surface: all 88 mounted v1
operations, their request, parameter and response schemas. The route-coverage
report (`docs/openapi-coverage.json`, generated with the snapshot) compares the
real router stack with those operations:

```text
CONTRACT_COVERAGE documented=88 v1Routes=88 mountedNotDocumented=0 documentedNotMounted=0
```

`mountedNotDocumented` must stay zero, so a new route cannot be silently
undocumented. `documentedNotMounted` must also be zero: a documented operation
that no longer exists fails the gate. The synthetic coverage fixture in
`contract:check` proves both directions on every run: an undocumented mounted
route and a documented missing route are each flagged, and a stale coverage
snapshot is rejected. Add new public operations to `src/config/swagger.ts` and
run `npm run contract:update`; do not edit the snapshot by hand.

## Commands

```bash
cd backend
npm run contract:update   # write the snapshot and coverage report
npm run contract:check    # fail on a stale snapshot, stale coverage, a breaking diff, or a route-coverage gap; also runs both fixtures
npm run contract:fixture  # run only the negative controls: breaking diff and route-coverage gaps are rejected
```

`contract:check` runs inside the recorded `verify` gate; a missing npm script
fails the gate rather than being skipped.

## Breaking changes

A change is breaking when the snapshot diff finds any of:

- a path or HTTP method removed;
- a request/response field removed, or required status changed (including a
  newly required field or parameter);
- a schema `type` removed or changed (including arrays/items), or an `enum`
  value, `format`, `nullable`, `additionalProperties`, `oneOf`/`anyOf`/`allOf`
  branch changed;
- a response status code or response content type removed;
- a request body, content type or parameter removed;
- an existing parameter or request body becoming required.

Adding a new path, method, optional property or response code is safe. Adding a
new **required** field or parameter, or making an existing one required, is a
breaking change: it needs a version bump or an allowlist entry before clients
can start failing on the old contract.

Breaking changes require a version bump (normally `/api/v2`) or an allowlist
entry in `docs/openapi-allowlist.json` with a reason of at least 10 characters
and a future `YYYY-MM-DD` expiry date. Expired, missing-reason, malformed and
impossible dates fail the gate even when no diff currently uses them; matching
uses `kind` + `path` and any supplied `method`/`pointer`/`field`/`media` filters. An allowlist is a time-bounded
exception for an approved migration, never a way to make a red diff green
silently.

## Deprecation and notice

`/api/v1` is the current public contract. Deprecations are announced in release
notes and the OpenAPI description with the replacement path; the minimum notice
window for a breaking v1 removal is **90 days** after the announcement, unless a
security incident requires a faster emergency change. Response `Deprecation` and
`Sunset` headers are **not emitted yet**; clients must not infer a deprecation
date from headers until that work is implemented and documented.

The server version remains `1.0.0` while `/api/v1` is the only published
version. A future v2 is additive at the routing layer; v1 remains served for the
notice window unless a decision explicitly retires it.

## Known limits

- The OpenAPI document is hand-maintained. All 88 mounted v1 operations are
  documented; the route-coverage report fails if a new route is mounted without
  a contract entry.
- WebSocket frames are not part of OpenAPI. Their invalidation-only contract is
  documented in `backend/README.md`.
- The checker validates contract shape, not runtime behavior. Endpoint behavior
  remains covered by the e2e, safety, mail, metrics, retention, security and DR
  gates.
- Coverage counts mounted `/api/v1` Express routes. The Swagger UI `/api/docs`
  middleware is not an Express route and is intentionally absent from the
  route inventory.
