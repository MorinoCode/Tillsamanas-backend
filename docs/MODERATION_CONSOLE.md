# Moderation queue and console

This is the operator runbook for reports (step 2a) and for reporter feedback and
appeals (step 2b). It is intentionally a thin console, not a full admin panel.

## Source layout

The shell is split by asset so a reviewer can read one concern at a time:
`src/services/moderationConsole/markup.ts` is the HTML, `styles.ts` is the CSS
served at `/moderation/console.css`, and `client.ts` is the browser behaviour
served at `/moderation/console.js`. `render.ts` resolves one locale per render
and substitutes that locale's copy table; `moderationConsole.ts` is the stable
import surface used by the controller.

## Access model

- `MODERATION_IP_ALLOWLIST` gates the whole router, including the console shell
  and `POST /moderation/auth/login`. Production refuses to boot without it.
- The console is served by the API itself at `MODERATION_CONSOLE_URL`
  (`/api/v1/moderation/console` by default). Do **not** render or proxy it
  through the web app's SSR: every API call would then come from the web
  server's IP, and the allowlist would either fail or have to allow the whole
  web tier.
- The HTML shell holds no data and no credentials. After the second factor,
  the moderator session is an `HttpOnly`, `SameSite=Strict` cookie scoped to
  `/api/v1/moderation` (`Secure` in production); page script cannot read it.
  Console mutations also send `X-Requested-With: fetch`, and a cookie-authenticated
  mutation must match the console's Origin/Host. Bearer tokens remain available
  to explicit non-browser clients, but the console never stores one.
  CSS and JS are separate same-origin routes with a strict CSP
  (`script-src 'self'`, no inline script, `connect-src 'self'`,
  `frame-ancestors 'none'`), plus `Cache-Control: no-store`,
  `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`.
- Moderator accounts are created with `npm run moderator:create`; they are a
  separate principal from members.
- The console UI is available in Persian, Swedish and English. `?lang=` wins,
  then the HttpOnly `tills_console_lang` preference cookie, the browser's
  `Accept-Language` (q-values respected), then English. An explicit choice is
  saved; the visible language switch keeps the current report/appeal/queue deep
  link. The page sets `lang`/`dir` to the active locale, so Persian is RTL.

## Queue ordering

`GET /moderation/reports` accepts:

| Parameter | Meaning |
| --- | --- |
| `queue=newest` | Newest first (default). |
| `queue=urgent` | Unread `SAFETY_RISK` reports older than the urgent window, oldest first. |
| `queue=overdue` | Pending, unread and older than the first-response window, oldest first. |
| `queue=unread` | Pending reports whose first response has not happened. |
| `status` | `PENDING` (default), `REVIEWED`, `DISMISSED` or `ALL`. |
| `limit` | 1–100; the response caps at 100. |
| `cursor` | Opaque keyset cursor from `nextCursor`; invalid values return 400. |

The response is `{ data, count, hasMore, nextCursor, queue }`. Keyset paging is
what keeps the newest and the overdue report visible when the queue holds 200
items and new reports keep arriving; an offset would repeat or skip rows.

## Evidence

Evidence snapshots are never part of the list or the report detail. Reading one
is explicit:

```
GET /api/v1/moderation/reports/:id/evidence
```

Every call writes a `ModerationAction` with `action=EVIDENCE_VIEWED`,
`targetType=REPORT`, the report id and the acting moderator. Viewing twice
leaves two rows. The snapshot includes the original target content even if the
message, event or profile was deleted afterwards.

## Console actions

The console supports: newest/unread/urgent/overdue report queues, report detail, mark read,
view evidence, resolve (optional note, optional hide), dismiss, host-review
approve/reject, the appeals queue, and the moderator sign-in audit.

Opening a report detail is read-only. `POST /moderation/reports/:id/read` is the
only transition that sets `readAt` and writes `REPORT_READ`, so the console's
Mark read button is what marks a report read and moves it out of Unread.
Resolving or dismissing a report, approving or rejecting a host review,
accepting or rejecting an appeal, and revoking a session all open a localized
confirmation dialog first. Cancel or Escape closes it without sending a
request; the confirm button names the action, not a generic “OK”.

The header shows the signed-in moderator and a localized Sign out button. It
calls `POST /moderation/auth/logout`, revokes the session server-side, clears
the cookie and returns to the sign-in shell. If the request fails, the console
stays signed in and shows the localized failure; it never hides a live session
without revoking it.

Useful deep links (also used by alert emails):

- `?report=<id>` opens a report.
- `?appeal=<id>` opens an appeal.
- `?hostReview=<id>` opens the host-review tab.

## Reporter outcomes (2b)

`POST /moderation/reports/:id/resolve` and `/dismiss` create an in-app
notification (`REPORT_RESOLVED` / `REPORT_DISMISSED`) and a transactional email
(`report_outcome`). Both carry only the report id; the resolution note and any
action taken against another member stay internal. This mail is a direct reply
to the reporter, so it is sent even when lifecycle email is turned off, and it
carries no unsubscribe headers.

## Suspension and appeals (2b)

Suspending a member queues `account_suspended` mail with the reason, the end
date and a signed appeal link. `suspensionEmail` is transactional and is sent
for every suspension path (report resolution and the direct endpoint).

The link points at `GET /api/v1/appeals?token=...`, which does not require a
member session (suspension revokes all of them). The token is HMAC-signed with `APPEAL_SECRET` and expires after 30 days, or
seven days after a longer suspension ends, whichever is later; it proves only
which member the notice was sent to.

Submitting an appeal:

- only while a suspension is active;
- at most one appeal per member per 24 hours and three per seven days
  (database-enforced; the edge limiter is an additional bound);
- snapshots the suspension reason and end date into `ModerationAppeal`, so a
  later change to the user row cannot rewrite what was reviewed;
- queues `safety_appeal` to the safety address with a console deep link.

Decision: `POST /moderation/appeals/:id/accept|reject` with an optional note.
Accepting also lifts the suspension in the same transaction, writes
`USER_UNSUSPENDED` and `APPEAL_ACCEPTED`; rejecting writes `APPEAL_REJECTED`.
Either way the member receives `appeal_outcome` mail. Accept returns `409` if
the member was suspended again after the appeal was filed, so an old appeal can
never lift a newer, unrelated suspension.

## Host reviews

Approving sets `canHostOverride` and notifies the member
(`HOST_REVIEW_APPROVED` + email). Rejecting writes the audit row and notifies
(`HOST_REVIEW_REJECTED`), but it does not clear `canHostOverride`: the request
never owned that flag, so a rejection must not revoke an override granted for an
unrelated reason.

## Sign-in audit and MFA

Moderator access requires a password **and** TOTP (RFC 6238). A successful
password check returns only a five-minute MFA challenge, never an access token.
The challenge is a database row: single-use, attempt-limited to five wrong
codes, and consumed atomically before a session is created, so a replayed token
cannot mint a second session. `POST /moderation/auth/mfa` accepts a six-digit
authenticator code or a one-time recovery code and creates a server-side
`ModeratorSession`.

Enrollment is operator-only, deliberately: a stolen password must not be able
to replace the second factor. Run `npm run moderator:create` (or re-run it with
`MODERATOR_ROTATE_MFA=1`) with `MODERATOR_EMAIL` and `MODERATOR_PASSWORD`
present. The command prints the `otpauth://` URI and the ten recovery codes
once; store them offline. `MODERATOR_MFA_KEY` (at least 32 characters in
production) encrypts the TOTP secret with AES-256-GCM. Recovery codes are stored
as one-way keyed hashes and are removed when used. An existing moderator with
`mfaEnabled=false` is locked out until an operator enrolls it.

`ModeratorAuthEvent` stores the full trail: `LOGIN_SUCCEEDED`, `LOGIN_FAILED`,
`MFA_CHALLENGE_ISSUED`, `MFA_SUCCEEDED`, `MFA_FAILED`, `RECOVERY_CODE_USED`,
`REAUTH_SUCCEEDED`, `REAUTH_FAILED`, `SESSION_REVOKED` and `NEW_IP`, with email,
moderator id when known, session id, IP, user agent, internal reason and
optional metadata. Responses stay identical for unknown email, disabled account
and bad password, so the audit does not become an account oracle. Rows carry an
`expiresAt` from `MODERATOR_AUTH_EVENT_RETENTION_DAYS` and are pruned by the
ops monitor. The window is owned by
[`DATA_RETENTION.md`](DATA_RETENTION.md#default-matrix); `GET
/moderation/auth-events` shows only live rows.

### Sessions and re-authentication

`ModeratorSession` is authoritative. Every request checks it, so revoking a row
(through sign-out, the console Sessions tab, or an operator disable) takes
effect on the next request instead of waiting for the JWT. Sessions record IP,
user agent, `lastSeenAt`, idle expiry (`MODERATOR_SESSION_IDLE_MINUTES`, default
30) and absolute expiry (`MODERATOR_SESSION_ABSOLUTE_HOURS`, default 8). The
console lists that inventory and can revoke another session; a login from an
unseen IP triggers an alert, and using a valid session from a different
recorded IP/device writes a one-time `NEW_IP` drift audit row plus a
`session_drift` security alert; the request is still allowed. The address is
not a hard session binding because an allowlisted operator may legitimately
roam between approved networks.

`POST /moderation/auth/reauth` requires the password and a fresh authenticator
or recovery code. Suspend/unsuspend, event/message hide/restore, report
resolve/dismiss and host-review/appeal decisions are rejected with
`REAUTH_REQUIRED` unless the current session re-authenticated within
`MODERATOR_REAUTH_MINUTES` (default 5). A fresh MFA login establishes the
session but **does not** authorize a destructive action by itself; the first
such action must explicitly call `/auth/reauth`.

A new-IP login, a failed moderator password and a failed MFA check queue a
`moderator_security` alert email to the moderator and an operations webhook
(not the code, secret or token). Failed alerts are throttled to avoid becoming
a mail bomb.

### Client IP and X-Forwarded-For

The moderation allowlist never reads `X-Forwarded-For` unless the TCP peer is
listed in `MODERATION_TRUSTED_PROXY_IPS`. A direct backend request uses the
socket address even if it supplies a spoofed header. In production the API
refuses to boot without a trusted-proxy list, and the compose backend is
`expose`-only (not published): only nginx is reachable from outside. Update
`MODERATION_TRUSTED_PROXY_IPS` to the exact proxy CIDR rather than relying on
the broad private-network default.

## SLA

The console banner and `/moderation/stats` show `sla`:

- `SAFETY_SLA_OWNER` and `SAFETY_SLA_BACKUP` (named people, exchanged weekly);
- `SAFETY_ESCALATION_EMAIL` (paged for imminent-risk reports);
- `SAFETY_FIRST_RESPONSE_HOURS` (default 24) and
  `SAFETY_URGENT_RESPONSE_HOURS` (default 4, never larger than the first).

Production requires the owner and escalation address. Overdue alerts in
`startOpsMonitor()` include the console URL and these contacts.

## Manual verification

With the API running in test mode (`RATE_LIMITS_DISABLED=1`,
`MAIL_TRANSPORT=file`):

1. `GET /api/v1/moderation/console` returns HTML from the API and is reachable
   only from an allowlisted IP; a direct request with a spoofed
   `X-Forwarded-For` is not treated as an allowlisted client.
2. Run `moderator:create`, open the console, complete TOTP, review the Sessions
   tab, then use the header Sign out button. Confirm the sign-in shell returns,
   the cookie is gone, the old token is rejected immediately and the auth trail
   contains challenge/MFA/session rows.
3. Open the overdue queue, view evidence, and confirm one
   `EVIDENCE_VIEWED` row per view in `/moderation/actions`.
4. Immediately try to resolve a report: confirm the localized action dialog,
   then the first destructive action must open the password + code form.
   Re-authenticate (the current TOTP step is accepted), resolve it, and confirm
   the reporter has a `REPORT_RESOLVED` notification and a `report_outcome`
   outbox row. After five minutes the same action must require re-authentication
   again. Cancel the dialog once and verify no request is sent.
5. Suspend an account, take the appeal link from `account_suspended` mail,
   submit an appeal with no session, confirm it is in `/moderation/appeals`, and
   decide it; confirm the audit row.
6. Approve a host review, then reject a second request; `canHostOverride` stays
   true.

The acceptance suite (`npm run test:safety`) covers the sign-in/MFA/session,
re-auth, spoofed X-Forwarded-For and queue checks, plus 200 pending reports
keeping both the newest and overdue queues visible through cursors.
