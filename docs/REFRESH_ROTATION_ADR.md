# ADR: rotation grace, cross-tab refresh and reuse revocation

- Status: **Accepted; shipped behind `AUTH_REFRESH_COOKIE` (default off)**
- Date: 2026-12-08
- Scope: member refresh sessions (cookie and legacy body paths)
- Related: [`TOKEN_STORAGE_ADR.md`](./TOKEN_STORAGE_ADR.md)

## Context

Rotation was already single-writer: the API replaced `Session.tokenHash`
conditionally, so only one of two concurrent refreshes could win. That is the
right property against a stolen token, but it ignored how a browser works. All
tabs share one HttpOnly cookie. When two tabs refreshed at the same moment:

1. both sent the same token;
2. one rotated and received `Set-Cookie: <new>`;
3. the other received 401 and the cookie mode **cleared** the shared cookie;
4. the winner's next refresh failed, because the browser no longer held a
   credential.

The result was a self-inflicted sign-out, not an attack. The failing path also
made a legitimate retry indistinguishable from a replay, while a real replay
outside that race was merely rejected: the attacker's rotated token and the
active session stayed alive.

The first implementation of the grace stored an encrypted copy of the winning
token in the session row. Review found two problems: the database then held a
live bearer credential (encrypted, but decryptable with the application key),
and reuse was still recognised only one rotation deep. In `T0 → T1 → T2`, a
replay of `T0` was rejected without revoking anything. The deterministic scheme
below fixes both.

## Decision

Issue **deterministic, generation-tagged refresh tokens** and keep a
**short server-side grace** for the rotation that just happened. Client
coordination is an optimisation; the server is the source of truth.

### Token format

```
t1.<sessionId>.<generation>.<hmac>
```

- `sessionId` is the `Session` row id; `generation` starts at 0 and increments
  on every rotation.
- `hmac` is HMAC-SHA256 over `t1.<sessionId>.<generation>` with a key derived
  from `JWT_SECRET` and the fixed label `refresh-token-v1`. The derivation keeps
  refresh tokens independent from JWT signing.
- The row stores only `tokenHash = SHA-256(token)`, `tokenGeneration`, and the
  rotation metadata. There is no token, encrypted or not, at rest.
- `parseRefreshToken` verifies the MAC in constant time. A token from an older
  generation is therefore provably part of this session's rotation family even
  after many rotations, so reuse is detectable at any distance, not only one
  rotation back.
- A value with the deterministic shape whose MAC does not verify is `invalid`:
  it is rejected with 401 before any database lookup. Only values that do not
  match the shape at all are `legacy` and use the hash fallback.

### Transport policy

Grace exists for the **one shared browser cookie**, where two tabs can send the
same value at the same instant. `rotateSession` therefore takes an explicit
`graceMs` policy: the controller passes the configured window for `cookiePath`
and `0` for the body path. The legacy body/native path keeps its pre-grace
contract: a used body token is a quiet 401, never a second rotation and never a
revocation caused by a lost response. Family revocation applies to cookie
sessions; native clients need a client-side round-trip story before that
changes.

### Rotation

1. Conditional update (`where tokenHash = presented, revokedAt = null,
   expiresAt > now`) sets the next generation's hash, `tokenGeneration + 1`,
   `previousTokenHash`, `replayTokenUntil`, `lastUsedAt`, `expiresAt` and the
   user agent. Exactly one writer wins.
2. The winner returns the next deterministic token.
3. If the conditional update loses the race, the request re-reads the row. When
   it now holds generation N+1 with a live grace window and the presented token
   was generation N, it **recomputes** the current token and returns it. Both
   responses therefore carry an identical `Set-Cookie`; response ordering
   cannot leave a stale value in the shared jar.
4. `replayTokenUntil` is `now + REFRESH_ROTATION_GRACE_SECONDS` (default 30,
   allowed 0–300) on the cookie path, or `null` when grace is disabled or the
   request used the body token.

### Reuse

A parsed token with `generation < session.tokenGeneration` is a retired token.
When grace is disabled, or the request is not on the cookie path, it is a
quiet 401 with no revocation (the rollback / native contract). With grace
enabled on the cookie path:

- exactly one generation behind **and** inside the grace window → the
  concurrent-tab path above (`outcome: 'replayed'`);
- anything else → revoke the session row (the whole rotation family), write
  `SecurityEvent(REFRESH_REUSE_DETECTED)`, alert an operator, and answer the
  same generic 401 as an expired session. The alert is fire-and-forget so a slow
  webhook cannot delay the rejection.
- a parsed generation **ahead** of the row is impossible for this server; it is
  rejected without revocation.

Revocation clears `previousTokenHash` and `replayTokenUntil`, so a revoked row
cannot become a grace source. `revokeSessionByRefresh` also uses the MAC: a
valid old-generation token ends its family without a database hash lookup.

### Legacy tokens and key rotation

Sessions created before this change hold a random token and generation 0. The
parser classifies a value that does not match the deterministic shape as
`legacy`; the first successful rotation looks it up by hash (or
`previousTokenHash`), then writes the next deterministic token at generation 1.
Until that happens a legacy token cannot be attributed further back than the
immediately previous rotation; it gets the same grace and reuse behaviour for
that one step.

A value that matches the deterministic shape but fails the MAC is `invalid`, not
legacy: it is rejected with 401 and no rotation. Rotating `JWT_SECRET` therefore
invalidates outstanding deterministic cookies immediately (fail closed) rather
than letting an old-key token rotate into a new-key value.

### Client

In the browser, `ApiService` serialises `POST /auth/refresh` with
`navigator.locks` (`tills:auth-refresh`), shares the resulting access token over
`BroadcastChannel` (`tills:auth`), and aborts a stalled refresh after 10 seconds
so a hung request cannot hold the cross-tab lock. These are not security
controls; they avoid a needless second rotation and let a waiting tab adopt the
winner's token. The server grace is what makes the cookie race safe when Web
Locks are unavailable.

## Sequence (two tabs)

```
tab A ── POST /refresh (cookie T0) ─┐
tab B ── POST /refresh (cookie T0) ─┤
                                    ├─ A: CAS T0→T1, previous=T0, grace 30s
                                    ├─ B: CAS fails, re-read: gen 1, grace live
                                    └─ B: 200 + Set-Cookie T1 (identical, recomputed)
browser jar: T1 (whichever response arrives last writes the same value)
```

Outside the window:

```
tab A ── POST /refresh (cookie T0) ── 200 T1
attacker ── POST /refresh (T0) ────── 401, family revoked, audit + alert
tab A ── POST /refresh (cookie T1) ── 401 (family revoked)
```

Reuse after several rotations:

```
T0 → T1 → T2 (current)
attacker replays T0 ── generation 0 < 2 ── 401, family revoked, audit + alert
```

## Why not the alternatives

- **Client-only Web Locks.** Not available in every embedded browser or older
  Safari, does not cover a native client retrying a lost response, and cannot
  protect a request already in flight when a tab is suspended. Useful, but not
  sufficient.
- **A second rotation for the loser.** The loser's `Set-Cookie` can arrive last,
  leaving the jar holding the token that was just replaced. Idempotency (same
  token) is what makes the cookie race safe.
- **An encrypted copy of the next token (first attempt).** Live credential at
  rest for the grace window, and attribution only one rotation deep. Replaced.
- **Storing the raw next token.** A database read yields a live credential.
- **Longer sessions / disabling rotation.** Removes the detection signal and
  extends the value of a stolen token. Rejected.

## Configuration and rollback

| Variable | Default | Meaning |
| --- | --- | --- |
| `REFRESH_ROTATION_GRACE_SECONDS` | `30` | 0–300. Applies to cookie-authenticated rotations. `0` is the incident rollback: a retired token is a quiet 401 with no revocation or alert. |

`0` is the incident rollback switch: the schema and token format stay
compatible; a concurrent loser receives 401 and nothing is revoked. Prefer
disabling the cookie transport entirely (`AUTH_REFRESH_COOKIE=0`) for a full
rollback. The website resolves that at runtime from
`GET /api/v1/auth/capabilities`, so no web rebuild is needed; see the
token-storage ADR and [`AUTH_DEPLOYMENT_SAFETY.md`](./AUTH_DEPLOYMENT_SAFETY.md).

## Tests

- `backend/tests/unit/sessions-devices.test.ts` — derived rotation, identical
  concurrent answer inside grace, reuse two generations back, post-grace replay,
  disabled grace as a no-revoke rollback, body/native strict rejection, lost
  conditional update (with and without a live window), key-rotation fail-closed,
  legacy-token upgrade, invalid MAC, future generation, failing ops alert,
  family revocation, and token-shape classification.
- `backend/tests/controllers/auth-cookie.test.ts` — two cookie refreshes with
  one token return the same `Set-Cookie`; a post-grace replay returns 401,
  revokes and writes `REFRESH_REUSE_DETECTED`.
- `website/tests/unit/api.test.ts` — Web Lock serialisation, BroadcastChannel
  adoption/sign-out, stalled-refresh abort, and fallbacks without either API.
- `website/tests/e2e/auth-cross-tab.spec.ts` — two real pages, barrier-held
  refresh requests, both stay signed in, the cookie survives and still works
  after the grace window; replaying the pre-race token (two generations old)
  then returns 401 and the live cookie stops working.

## Residual risk

- Inside the grace window a stolen token can still be replayed and receive the
  current token. The window is deliberately short and only one generation
  behind is accepted.
- A database dump does not yield a usable token: only hashes are stored, and the
  MAC cannot be minted without `JWT_SECRET`. Rotating `JWT_SECRET` makes every
  deterministic-format token `invalid`, so it cannot rotate; a grace row whose
  recomputed hash no longer matches also fails closed without revocation.
- A legacy random token that has never rotated is still only attributable by its
  hash, so it has the one-step grace behaviour until its next rotation; its
  current value can still rotate by hash after a key rotation.
- The body/native path has no grace and no family revocation: a stolen body
  token is rejected after the legitimate rotation but does not end the session.
  Closing that requires a client round-trip story (or moving native clients to
  the cookie contract).
- An access token is still a bearer token until it expires (15 minutes by
  default); the grace does not change that.
