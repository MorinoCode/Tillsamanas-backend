# Auth & member email delivery runbook

## Delivery semantics: at-least-once, never exactly-once

Every message goes through the `EmailOutbox` table. The unique `dedupeKey`
guarantees **one queue row per logical message**, and a worker claims a row with
a conditional `UPDATE` so two replicas cannot both send it. That is not the same
as exactly-once delivery:

- The provider can accept a message and then time out before answering. The row
  stays retryable and the member may receive the same message twice.
- A crash between the provider call and the `SENT` update has the same effect.
- Mail clients can be retried by the provider after acceptance.

Treat every email as **at-least-once**. Do not build product behavior that
breaks on a duplicate (one-time links already fail closed on the second use), and
never claim exactly-once in copy or operations.

Account deletion removes queued mail, the suppression row **and** the complaint
and bounce event histories for the member's **current** address. Histories for
an address the member changed away from earlier are not reachable from the
current `User.email`; they age out under the retention policy in
[`DATA_RETENTION.md`](DATA_RETENTION.md#default-matrix). An erasure
request that must cover an old address needs a support-assisted review.

Retry budget: five attempts with exponential backoff, then `FAILED`,
`tillsamanas_email_outbox_failed` in `/api/metrics`, and an ops alert. The alert
is only as good as `OPS_ALERT_WEBHOOK_URL`; production requires it, while
empty keeps local development alerts in the logs.

## Provider and DNS

Set `MAIL_TRANSPORT=http`, `MAIL_PROVIDER=resend` (or `postmark`), and the
provider API key in the deployment secret store. Use a dedicated subdomain, for
example `mail.tillsamanas.se`, with the exact records the provider shows:

- **SPF**: one `TXT` record for the sending subdomain, for example
  `v=spf1 include:amazonses.com ~all` for Resend/SES. Never publish two SPF
  records for one name.
- **DKIM**: the provider's `CNAME`/`TXT` selector records. Wait for the provider
  dashboard to show `verified`.
- **DMARC**: `_dmarc.tillsamanas.se TXT "v=DMARC1; p=quarantine; rua=mailto:dmarc@tillsamanas.se; adkim=s; aspf=s"`.
  Start with `p=none` only during observation, then move to `quarantine` and
  finally `reject`.
- **Alignment**: the `From` domain must be the authenticated subdomain. A
  `noreply@tillsamanas.se` From while only `mail.tillsamanas.se` is
  authenticated fails DMARC alignment even when SPF and DKIM pass.
- Keep a human `Reply-To`/reply address that accepts mail.

`MAIL_FROM` must match what the provider verified. The API refuses to boot in
production without `MAIL_TRANSPORT=http` and a provider key, so a staging
deploy cannot silently drop password-reset mail.

## RFC 8058 one-click unsubscribe

Member-facing mail — invitations, join requests and their answers, event
changes, cancellations, 24-hour reminders and the opt-in weekly email — carries
both headers:

```
List-Unsubscribe: <https://api.tillsamanas.se/api/v1/email/unsubscribe?token=…>
List-Unsubscribe-Post: List-Unsubscribe=One-Click
```

- The URI is absolute, https in production (`PUBLIC_API_URL` is enforced to be
  https there) and identical for `List-Unsubscribe` and the POST target.
- `GET` on that URI **never changes state**. It renders a localized confirmation
  page, because link scanners, prefetchers and curious humans issue GETs.
- `POST` accepts the RFC 8058 body `List-Unsubscribe=One-Click` (or an empty
  body / the page form) and answers **200**. It turns `emailNotifications`,
  `eventReminders` and `weeklyDigest` off, clears queued member mail for that address, and is
  idempotent: repeating it is still 200.
- Security mail — verification, password reset, account-deletion receipt — and
  team alerts carry **no** `List-Unsubscribe` header, no preference link and no
  unsubscribe link. They are transactional and cannot be opted out of.
- Tokens are capability URLs with a purpose-bound HMAC scope:
  - `prefs` (90 days) opens the preference page and may change preferences.
  - `unsub` (one year) is the one-click target and can only turn member mail
    off. It cannot read or edit preferences, and a `prefs` token is rejected by
    the unsubscribe endpoint. Links issued before scopes existed verify as
    `prefs`, so already-delivered mail keeps working.
  - `EMAIL_PREFERENCES_SECRET` signs both. Rotating it invalidates every link in
    an inbox; do it only with the support window documented for the release.

### Manual acceptance (staging)

```bash
# 1. A member invite must contain both headers. MAIL_TRANSPORT=file writes the
#    exact message, headers included, into MAIL_DIR.
grep -E '^List-Unsubscribe(-Post)?:' "$MAIL_DIR"/*.eml | tail -4

# 2. The GET is read-only and must not change preferences.
curl -sS -o /dev/null -w '%{http_code}\n' "$UNSUB_URL"          # 200
# 3. The one-click POST must answer 2xx, twice.
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$UNSUB_URL" \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data 'List-Unsubscribe=One-Click'                            # 200
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$UNSUB_URL" \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data 'List-Unsubscribe=One-Click'                            # 200
# 4. A security email must have neither header.
grep -E '^List-Unsubscribe' "$MAIL_DIR"/<verify>.eml             # no match
```

Then repeat inside a real Gmail and Outlook mailbox: the provider's own
"Unsubscribe" affordance must disappear for verification/reset mail, and the
member-mail button must stop invitations and reminders.

## Bounce, complaint and canary signals

Provider bounce/complaint webhooks go to `/api/v1/webhooks/email` with
`x-webhook-secret: $MAIL_WEBHOOK_SECRET`. It accepts Postmark
(`Bounce`/`SpamComplaint`), Resend (`email.bounced`/`email.complained`),
SendGrid (`bounce`/`spamreport`) and a generic JSON shape. Three tables are
written:

- `EmailSuppression` is the **state**: one row per address, `type` = `bounce` or
  `complaint`, the free-text provider reason in `reason`.
- `EmailBounce` is the append-only **bounce event log**. A second bounce from the
  same address counts again; a provider webhook retry that carries the same
  `providerEventId` (Postmark `MessageID`, Resend `email_id`, SendGrid
  `sg_event_id`, or `eventId`/`id` on a generic payload) is deduplicated by the
  unique index. Generic payloads without an id are counted at-least-once, like
  delivery itself.
- `EmailComplaint` is the append-only **complaint event log**, with the same
  retry semantics. It is retained alongside the bounce log so one signal cannot
  hide the other.

Three independent signals:

1. **Every** bounce/complaint webhook posts an ops alert: a new bounce may mean
   the provider/domain configuration broke.
2. The ops monitor computes the trailing **24-hour complaint rate**
   (`complaint events / SENT`) every five minutes and alerts at
   `EMAIL_COMPLAINT_RATE_ALERT` (default `0.001`, i.e. 0.1%) once at least 100
   messages were sent in the window. The alert is **edge-triggered**: it fires
   when the complaint count rises above the last alerted count, and at most once
   per six hours while the breach continues — not every 15 minutes for the whole
   24-hour window, and not once per complaint during an incident. The timer is
   per API process, so N replicas can each page once per interval.
3. The same monitor computes the trailing **24-hour bounce rate**
   (`bounce events / SENT`), alerts at `EMAIL_BOUNCE_RATE_ALERT` (default
   `0.02`, i.e. 2%) once at least 100 messages were sent, and uses the same
   rising-count + six-hour re-alert policy. Two percent is a common
   hard-bounce threshold; one bounce in a tiny sample does not page.

Bounce and complaint events are pruned daily once they are outside the rate
window; the window is owned by
[`DATA_RETENTION.md`](DATA_RETENTION.md#default-matrix). `/api/metrics` exposes
`tillsamanas_email_bounces_24h`, `tillsamanas_email_bounce_rate`,
`tillsamanas_email_complaints_24h`, `tillsamanas_email_sent_24h` and
`tillsamanas_email_complaint_rate`.

### Daily canary

A configured `MAIL_CANARY_TO` inbox receives one canary per UTC day through the
ordinary outbox (`kind=canary`, `dedupeKey=email-canary:<YYYY-MM-DD>`). Production
refuses to boot without `MAIL_CANARY_TO`, so a deploy cannot silently disable the
only end-to-end delivery probe. It also refuses `EMAIL_WORKER=off` unless
`MAIL_CANARY_DISABLED=1` explicitly opts into a worker-off drill. A second
scheduler on another replica is safe:
the unique dedupe key permits one row for the day.

The ops monitor evaluates the newest canary row every five minutes:

- newest row is `PENDING` or `SENDING` for at most 30 minutes -> **pending**
  only when the newest accepted canary is still inside
  `MAIL_CANARY_MAX_AGE_HOURS` (a fresh queue row never masks an already-stale
  success);
- no canary has ever been `SENT` -> **missing**, and a pending row older than 30
  minutes with no accepted canary is also **missing**;
- newest row is `FAILED` -> **failed** (the outbox retry budget was exhausted);
- newest accepted canary is older than `MAIL_CANARY_MAX_AGE_HOURS` (default 26,
  range 24–168) -> **stale**, even while a fresh row is pending;
- a pending row older than 30 minutes while the last accepted canary is still
  recent -> **stuck**;
- otherwise healthy.

It alerts through `OPS_ALERT_WEBHOOK_URL` on the first failure, when the failure
reason changes, and at most every six hours while it continues. Every provider
failure also follows the normal outbox retry/FAILED alert path.
`tillsamanas_email_canary_age_seconds` is the age of the newest accepted canary,
or `-1` when none has ever been accepted. That sentinel is deliberate: a gauge
at zero cannot distinguish "just sent" from "never sent". The Prometheus rule
pages on that last-success age; `opsMonitor` additionally pages a **stuck**
pending row that the age metric cannot express.

Suppression applies to security mail too: repeatedly sending to a dead address
damages the domain. A suppressed member must contact support through another
channel; that is a deliberate trade-off, not an oversight.

## Preferences page

`GET /api/v1/email/preferences?token=…` renders in the member's stored locale
(`fa`, `sv`, `en`), with `?lang=` as an override, correct `dir="rtl"` for
Persian, and no-store/no-referrer/noindex headers. The member-mail footer uses
the same locale (persisted on the outbox row at enqueue). Re-enabling one kind
is possible after a one-click unsubscribe: the unsubscribe page links to a fresh
`prefs` capability.

## Staging verification checklist (external, not yet proven)

These steps need a real domain, DNS and provider credentials. Until they pass,
"verification and reset work" is a code claim, not an observed fact.

1. Deploy staging with the provider key, `MAIL_WEBHOOK_SECRET`,
   `METRICS_TOKEN`, `OPS_ALERT_WEBHOOK_URL` and the staging `PUBLIC_WEB_URL`.
2. Register a fresh Gmail and a fresh Outlook account; confirm the verification
   mail arrives in the **inbox** (not only spam) and the link verifies.
3. Request a password reset, confirm it arrives, complete it, and confirm every
   old session is signed out.
4. In the provider's message events, confirm `delivered` and Authentication
   Results `spf=pass`, `dkim=pass`, `dmarc=pass` for the aligned domain.
5. Let the daily canary run once. Confirm `MAIL_CANARY_TO` receives it,
   `tillsamanas_email_canary_age_seconds` is a small non-negative number, and
   no canary alert fires. Break the provider key on a canary deployment;
   confirm the outbox retries, reaches `FAILED`, `tillsamanas_email_outbox_failed`
   rises, the webhook receives "Email outbox permanently failed" and the next
   monitor tick reports the canary as FAILED.
6. Send a test complaint and a test bounce through the provider webhook. Confirm
   the suppression rows are typed correctly, `/api/metrics` shows both 24h
   rates, a repeated event id does not add a row, and an over-threshold rate
   alerts.
7. Register the same address twice and use "resend verification". Confirm a new
   token and a new dedupe key, that the older link is rejected, and that the new
   one verifies.
8. Use Gmail's and Outlook's native unsubscribe on a member email; confirm it
   stops invitations/reminders, that security mail still arrives, and that a
   second click is harmless.

## Automated coverage

`npm run test:mail` is self-contained: it starts a disposable PostgreSQL and
the real API with `MAIL_TRANSPORT=file`, then tears both down. It proves:

- verification and reset mail reach the file inbox and the links work;
- neither carries `List-Unsubscribe` or a preference/unsubscribe link;
- member mail carries both RFC 8058 headers and a footer in the member locale;
- GET is read-only, POST is 2xx and idempotent, and clears queued member mail;
- `prefs` and `unsub` tokens cannot be swapped;
- the pages render fa/sv/en with RTL for Persian;
- an unchanged preference save keeps queued mail, and each preference clears
  only its own kind;
- resend mints a new token and dedupe key and kills the old link;
- a daily canary is queued once per UTC day, reaches the file inbox and exposes
  a real age; pending is quiet while missing, stale and `FAILED` trigger the
  alert policy;
- complaints and bounces are typed, counted per event (provider retries
  deduped), expose real 24h rates and prune on the retention schedule;
- a genuinely failing provider call retries to 5 attempts, becomes `FAILED` and
  posts the ops alert.

It cannot prove DNS alignment, real mailbox placement or a real provider's
webhook delivery; those are the staging checklist above.
