# Account security and identity

Phase 7 adds the member-owned controls for a compromised or changed account:
password rotation, session inventory/revocation, first-seen device alerts and a
two-sided email change. Moderator sessions remain a separate principal under
`/api/v1/moderation`; a member token is never accepted there.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/v1/auth/change-password` | member | Current password + new password; revokes every other session |
| `GET` | `/api/v1/users/me/sessions` | member | Active sessions with `id`, `createdAt`, `lastUsedAt`, `userAgent`, `current` |
| `DELETE` | `/api/v1/users/me/sessions/:id` | member | Revoke one owned session; another member's id is a 404 |
| `POST` | `/api/v1/users/me/sessions/revoke-others` | member | Revoke all active sessions except the caller's |
| `POST` | `/api/v1/users/me/email-change` | member | Start a two-sided change; always the same generic 200 after the password check |
| `POST` | `/api/v1/auth/confirm-email-change` | public token | Consume one side; both sides complete the change |
| `GET` | `/api/v1/auth/mfa` | member | Confirmed factors, remaining recovery codes and passkey metadata |
| `POST` | `/api/v1/auth/mfa/totp/start` | member | Start authenticator enrollment; secret, otpauth URI and recovery codes are returned once |
| `POST` | `/api/v1/auth/mfa/totp/confirm` | member | Confirm the pending secret with a live code |
| `POST` | `/api/v1/auth/mfa/passkey/options` | member | WebAuthn registration options; requires a confirmed authenticator |
| `POST` | `/api/v1/auth/mfa/passkey` | member | Verify attestation and store the passkey |
| `POST` | `/api/v1/auth/mfa/disable` | member | Password (+ live TOTP/recovery when TOTP is confirmed) removes all factors |
| `POST` | `/api/v1/auth/mfa/verify` | public challenge | Finish a password login with TOTP or a recovery code |
| `POST` | `/api/v1/auth/mfa/passkey/verify` | public challenge | Finish a password login with a passkey |

`x-device-id` is an optional stable client id (`[A-Za-z0-9._-]{8,128}`). Without
it the user-agent is used. The server stores only
`SHA-256(userId + device material)`, never the raw id or agent. The header is a
hint, not a security boundary: a first-seen device alert is a notification, not
an authentication factor.

## Password change

`change-password` verifies the current password with bcrypt, hashes the new one
with the same cost, and changes the password plus revokes every other active
session and deletes every pending email-change request in one transaction. The
calling session is kept, so its access token and refresh token continue to work;
every other access/refresh token becomes 401 immediately, and an old email-change
link stops working. A wrong current password or reusing the same password is a
400; the response never reveals whether the account exists. A password reset
applies the same pending-link invalidation in its own transaction.

## Member MFA

A member enables a second factor from the authenticated security settings. TOTP
enrollment returns the base32 secret, an `otpauth://` URI and ten recovery codes
exactly once. The secret is stored as AES-256-GCM ciphertext under
`MEMBER_MFA_KEY` (falling back to `MODERATOR_MFA_KEY` when unset); recovery codes
are keyed SHA-256 hashes and each is deleted when consumed. The factor is not
active until `POST /auth/mfa/totp/confirm` verifies a live code.

A passkey is registered only after the authenticator app is confirmed, so it is
an alternative second factor rather than a way to create a passkey-only account
that a stolen password could reduce to password-only. The server stores the
credential id, public key, signature counter and transports. The
relying party id and origin are `WEBAUTHN_RP_ID` and `WEBAUTHN_ORIGIN` (defaults:
the hostname and origin of `PUBLIC_WEB_URL`); both must match the deployment or
the browser will reject the credential.

Once `POST /auth/login` verifies the password, an account with a confirmed
factor gets a five-minute `challengeId` and the methods it can use, and no
access token, refresh token, cookie or `user` object. `POST /auth/mfa/verify`
accepts a TOTP or a single-use recovery code; `POST /auth/mfa/passkey/verify`
accepts a WebAuthn assertion. The challenge is consumed in one conditional
write, is locked after five wrong attempts, and the TOTP step is advanced
conditionally so a captured code cannot be replayed. Only after one of those
proofs succeeds does the server create a session, set the refresh cookie and
record `MFA_LOGIN_SUCCEEDED` (plus `RECOVERY_CODE_USED` for a recovery code).

Disabling requires the password. When TOTP is confirmed it also requires a live
authenticator or recovery code, so a stolen session cannot remove the factor;
disable deletes the factor rows, revokes other sessions and records
`MFA_DISABLED`. A reset is disable followed by a fresh enrollment, which
rotates the secret and the recovery codes.

Rate limits: login and both verification endpoints use `authLimiter` (20 per IP
per 15 minutes); enrollment and disable use the per-member `securityLimiter`
(10 per hour). Audit events are `MFA_ENABLED`, `MFA_DISABLED`,
`MFA_LOGIN_SUCCEEDED`, `MFA_FAILED`, `RECOVERY_CODE_USED` and `PASSKEY_ADDED`.

## Sessions

The list is active-only (`revokedAt IS NULL`, `expiresAt > now`,
`idleExpiresAt > now`, `absoluteExpiresAt > now`) and ordered by last use. It
never returns `tokenHash`. `DELETE` is ownership-scoped in the SQL predicate, so
another member's id cannot revoke it and looks like an unknown id (404).
Revoking the current session succeeds and invalidates it on the next request.
`revoke-others` leaves exactly the caller's session alive.

Every member session has two independent caps. `idleExpiresAt` moves forward
when the member is active (at most one write per five minutes), while
`absoluteExpiresAt` is fixed at the first sign-in and a refresh never extends
it. `SESSION_IDLE_DAYS` defaults to 7 and `SESSION_ABSOLUTE_DAYS` defaults to 30;
the idle value cannot exceed the absolute value. A capped session is rejected by
both the access-token middleware and refresh rotation; a cookie-path refresh
clears the cookie, so the browser signs out instead of retrying forever.

## Known devices

Registration seeds the registration device without an alert. A successful
login creates a row for an unknown device and enqueues one
`security_new_device` outbox row to the member's current email. A device row is
treated as new again when its `lastSeenAt` is outside the retention window; a
scheduled maintenance sweep (every five minutes) also deletes those rows. The
window is owned by [`DATA_RETENTION.md`](DATA_RETENTION.md#default-matrix). The
alert contains only the detection time and a bounded user-agent label, never
the raw device id.

## Two-sided email change

`email-change` requires the current password. It normalizes the new address to
lowercase but keeps the **exact stored old address** (legacy rows can contain
uppercase) so the final conditional swap matches; it rejects an address owned by
another account with the same generic 200,
and creates one `EmailChangeRequest` with two independent 32-byte tokens:

* old-address token — proves control of the current mailbox;
* new-address token — proves control of the new mailbox.

Only hashes are stored. Each side is single-use (`oldConfirmedAt` /
`newConfirmedAt` conditional update); the final claim is a conditional
`deleteMany`, so a concurrent confirmation or password change becomes a clean
400 rather than an uncaught P2025. Password reset removes the pending request
in the same reset transaction; that path is proven sequentially, not as a
second paused race. A new request rotates the previous one
under a per-user PostgreSQL advisory lock, so concurrent starts cannot leave two
pending rows. The email is swapped only when both are
confirmed and the account still has `oldEmail`; the unique `newEmail` constraint
is the final race guard. A successful change sets `isVerified` for the new
address, revokes **every** session (the confirmation link normally has no
access token), deletes the request, and queues a notice to the old address. The
link expires after 1 hour. Expired requests are pruned under the policy in
[`DATA_RETENTION.md`](DATA_RETENTION.md#default-matrix).

If the new address is taken between request and confirmation, the change fails
with the generic "request a new link" message and the request is removed; no
detail about the other account is exposed.

## Audit and retention

`SecurityEvent` is append-only: password change, device alert, one/two-sided
confirmation, email changed/conflict, and session revocation. It stores the
user, event, session id, bounded IP/user-agent and small metadata; never a
password, token or email body. Events are pruned by the five-minute
maintenance pass. `KnownDevice` has its own sweep and `EmailChangeRequest` has
an expiry sweep. Windows and predicates are owned by
[`DATA_RETENTION.md`](DATA_RETENTION.md#default-matrix).

## Abuse controls

`securityLimiter` is per member (10/hour) on password and email-change starts;
the public confirmation endpoint uses the auth limiter. API payloads are the
existing 100 KB JSON limit. Email change starts require bcrypt verification, so
a stolen access token alone cannot redirect account mail.

## Verification

```bash
cd backend
npm run test:e2e:security
```

The wrapper starts a disposable PostgreSQL (`tillsamanas_security_test`), applies
every migration, boots the real Express app in-process and uses `MAIL_TRANSPORT=file`.
It proves 128 checks in the main process plus 3 limiter checks in a second process
with `RATE_LIMITS_DISABLED=0`, including:

* change-password keeps the current session and revokes the other two;
* wrong/reused current password is rejected;
* session list fields/current flag, single revoke, ownership 404, revoke-others;
* first new device enqueues exactly one alert; registration does not;
* old/new sides are independently single-use; one side leaves the email
  unchanged; both sides change it and revoke every session;
* an owned target returns the generic 200 with no mail; expiry is rejected;
* a device outside the retention window is pruned and its return alerts again;
* member/moderation route isolation: no-auth member is 401, member token on
  moderation is 401, and the moderator MFA/session flow still returns 200;
* the security audit contains the expected events and its retention prune
removes exactly the old row;
* the email-change prune removes exactly the expired row and keeps a fresh one;
* a stale device alerts on read even before the sweep, then the sweep removes
exactly that row;
* a legacy mixed-case stored email completes a two-sided change;
* the 11th password-change request is 429; a correct password does not bypass it;
* a password reset invalidates a pending email-change link and removes its row;
* an address taken between request and confirmation returns the documented clean
  400 conflict and leaves the original email unchanged;
* a confirmation paused before its final transaction, followed by a real password
  change, returns 400 (never P2025/500) and removes the raced request;
* two concurrent email-change starts leave exactly one pending request;
* the link sent by the backend is `/auth/email-change?token=…`, and the website
  route renders a page that posts the token and shows pending/changed/invalid.

Mutation controls used during acceptance (each fails and is then restored):
revoking the current session in password change, completing an email change
after one side, ignoring `userId` in session revocation, disabling the
new-device alert, lowercasing the stored old address, keeping pending links
after password change, setting the limiter to 100/hour, making the prune a
no-op, removing the reset cleanup, disabling the taken-address P2002 branch, and
reverting the final claim to a non-idempotent delete. The repair was re-run to
green after each restore; the last three controls were applied to the 128-check
suite and failed at checks 105, 113, and 124 respectively, then the restored
suite passed 128/128 + 3 limiter checks.

## Limits

* A client-supplied `x-device-id` can be rotated; the alert is informational.
  No member passkey/WebAuthn, TOTP or step-up challenge is claimed in v0.1.
  Optional member MFA remains blocked on the risk-acceptance decision in
  `EXECUTION_MAP.md`.
* The idle cap is enforced on every authenticated request and refresh. The
  activity write is throttled to one per five minutes, so the stored
  `lastUsedAt` can lag by up to five minutes; the cap check itself is exact.
* The limiter proof uses the in-process store; production uses Redis when it is
  configured, so the 10/hour budget is shared across replicas there.
* The public confirmation endpoint intentionally signs out every session; the
  browser must sign in again with the new address.
* Mail delivery itself is still the Staging-day provider/DNS gate. This phase
  proves the durable outbox rows and links, not inbox placement.
* Audit retention follows
  [`DATA_RETENTION.md`](DATA_RETENTION.md#default-matrix); no external
  SIEM/log shipping is configured.
* The confirm-vs-lifecycle race is exercised against a password change. The
  reset path is proven to remove the pending row sequentially; a second paused
  reset race is not separately exercised.
