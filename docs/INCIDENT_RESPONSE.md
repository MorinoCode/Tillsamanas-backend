# Incident Response Runbook

This runbook covers the five incidents that can expose member data or take the
service down: member account takeover, moderator compromise, leaked application
secrets, a leaked backup encryption key and a GDPR-reportable personal-data
breach. It is the operational companion to `PRODUCTION_RESILIENCE.md` (backup,
restore drills, RPO/RTO) and `MIGRATIONS.md` (schema changes during an
incident).

It is deliberately command-oriented: during an incident nobody should have to
rediscover which endpoint revokes a session. Replace `<...>` placeholders with
values from the incident record; never paste tokens, passwords, message text,
evidence images or secret values into the incident channel.

## Authority, roles and channels

| Role | Owns | How it is staffed |
| --- | --- | --- |
| Incident commander (IC) | Declares severity, runs the timeline, approves destructive steps, owns the postmortem | On-call engineer; one person only |
| Safety owner | Member-safety decisions, urgent-risk reports, suspension/appeal calls | `SAFETY_SLA_OWNER` (backup: `SAFETY_SLA_BACKUP`) |
| Security lead | Scope, containment, secret rotation, evidence integrity | Engineering/security on-call |
| DPO / legal | GDPR assessment, 72-hour notification, member communication | Named DPO or external counsel |
| Communications | Member and public statements, status page | Product/comms owner |
| Scribe | UTC timeline, decisions, links to evidence; no secrets | Any responder |

Named people, phone numbers and the out-of-band bridge live in the secret
manager or the on-call rota, **not in this repository**. `SAFETY_SLA_OWNER`,
`SAFETY_SLA_BACKUP` and `SAFETY_ESCALATION_EMAIL` are mandatory in production
and must resolve to a real person and a monitored escalation address.
`OPS_ALERT_WEBHOOK_URL` is the machine alert channel; it is not sufficient for
a SEV1 because a compromised account or mail path may be the thing that failed.
Use a phone bridge as the primary channel for SEV1/SEV2 and the alert channel
only for paging.

Severity:

| Severity | Meaning | Examples |
| --- | --- | --- |
| SEV1 | Active harm or broad data exposure | Imminent-risk safety report, moderator account actively abusing tools, backup key plus archives exposed |
| SEV2 | Confirmed compromise, containment possible | One member account taken over, one application secret leaked, no confirmed abuse |
| SEV3 | Suspected or limited | Failed MFA burst, single suspicious session, lost laptop with no key material |

Two responders must approve any destructive action: revoking all member
sessions, rotating a secret that invalidates live links, deleting data, or
restoring a database over a live one. The IC records both approvals.

## First 15 minutes (all scenarios)

1. **Declare and assign.** Open the incident record with the detection time in
   UTC, the alert/report source, the IC and the severity. The 72-hour GDPR clock
   starts at awareness, not at confirmation.
2. **Freeze changes.** Stop deploys, image promotion and `prisma migrate
   deploy`. Do not run a migration to "fix" an incident until the database has
   been preserved.
3. **Preserve evidence before changing state.** Read-only where possible:
   - Copy the relevant container logs (API, nginx, Postgres) to the incident
     evidence store.
   - Export the sessions, auth tokens, moderator sessions and moderator auth
     events for the affected accounts and window. These tables are the audit
     trail; deleting a session removes the record of it.
   - Take an encrypted snapshot to a **separate** directory, not the normal
     backup rotation:
     ```bash
     BACKUP_DIR=/secure/incident-<id> \
       BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/tillsamanas-backup-key \
       bash backend/scripts/backup/backup-db.sh
     ```
   - Never run `docker compose down -v` against production. It removes the
     database volume and the evidence.
4. **Scope the blast radius.** Which account/secret, which time window, which
   data classes, how many people. Write down what you do **not** know yet.
5. **Contain first, then eradicate.** Rotating a secret or revoking sessions is
   reversible; deleting a row or a backup is not.
6. **Keep a single timeline.** Every action gets a UTC timestamp, an actor and
   a link to its evidence. Do not edit history; append corrections.

Useful read-only queries (run as the database owner, never from the web
process; values stay in the incident record, not chat):

```sql
-- Sessions for one member: user agent, creation/last use, revocation.
-- Member IP addresses are not stored in Session; use proxy/access logs if
-- they are enabled. Moderator sessions and auth events do carry an IP.
SELECT id, "userAgent", "createdAt", "lastUsedAt", "expiresAt", "revokedAt"
FROM "Session" WHERE "userId" = '<user-id>' ORDER BY "createdAt";

-- Unused reset/verification tokens for one member.
SELECT id, type, "createdAt", "expiresAt", "usedAt"
FROM "AuthToken" WHERE "userId" = '<user-id>' ORDER BY "createdAt" DESC;

-- Moderator sessions and recent authentication events.
SELECT id, ip, "userAgent", "createdAt", "lastSeenAt",
       "idleExpiresAt", "absoluteExpiresAt", "revokedAt", "revokedReason"
FROM "ModeratorSession" WHERE "moderatorId" = '<moderator-id>'
ORDER BY "createdAt" DESC;

SELECT event, email, ip, "userAgent", reason, metadata, "createdAt"
FROM "ModeratorAuthEvent" WHERE "moderatorId" = '<moderator-id>'
ORDER BY "createdAt" DESC LIMIT 200;

-- Every action taken by a moderator in the window.
SELECT action, "targetType", "targetId", reason, metadata, "createdAt"
FROM "ModerationAction" WHERE "moderatorId" = '<moderator-id>'
  AND "createdAt" >= '<start>' AND "createdAt" < '<end>'
ORDER BY "createdAt";
```

## Scenario 1 — Member account takeover

**Detection.** A member reports that they cannot sign in or that messages were
sent in their name; a burst of sessions from a new user agent/device (member
IPs are only visible in proxy/access logs, while moderator events carry IP);
password or email changes immediately followed by reports or invitations; a
reset email the member did not request.

**Contain.**

1. If the member still has a working session, revoke everything:
   `POST /api/v1/auth/logout-all` with their access token. Session checks are
   server-side, so revocation takes effect immediately, not when the access
   token expires.
2. If the attacker changed the password or the member cannot authenticate, a
   moderator or operator revokes sessions in one transaction (two-person
   approval):
   ```sql
   UPDATE "Session" SET "revokedAt" = now()
   WHERE "userId" = '<user-id>' AND "revokedAt" IS NULL;
   UPDATE "AuthToken" SET "usedAt" = now()
   WHERE "userId" = '<user-id>' AND "usedAt" IS NULL;
   ```
3. If the account is being used to harass or scam, suspend it through the
   console (`POST /api/v1/moderation/users/:id/suspend`, requires recent
   moderator reauthentication). Suspension revokes member sessions and blocks
   sign-in, chat, RSVP and hosting while leaving public browsing as a guest.
   Do not suspend before preserving the evidence if the account is the only
   record of the attacker's actions.
4. Verify the member's identity **out of band** (a phone number on file, not
   the possibly compromised email) before sending any reset link or restoring
   access.
5. If a reset link was already sent to a compromised mailbox, treat it as used:
   mark the `AuthToken` used, revoke sessions again, then issue a new reset only
   after identity verification. Password reset revokes all existing sessions.

**Eradicate.** Reset the password, revoke all sessions a second time, revoke
unused tokens, remove unauthorized blocks/reports, review messages sent during
the window for phishing links and notify recipients if needed. Check whether the
attacker added a phone number or changed profile details that could be used to
recover the account again.

**Recover.** The member signs in on a trusted device, confirms `GET
/api/v1/users/me`, and changes any reused password elsewhere. Monitor the
account for 7 days. If the attacker accessed another member's messages, treat it
as a personal-data breach (Scenario 5).

**Evidence.** Sessions (user agent/timestamps), tokens, reset emails in
`EmailOutbox`, messages and invites created in the window, blocks/reports, and
moderation actions. Member IPs, if needed, come from proxy/access logs, not the
database. Do not copy message bodies into the incident channel.

**Communications.** Tell the member what happened, what they should do and how
to reach the safety owner. Notify anyone the attacker contacted if there is a
phishing risk.

**Postmortem.** How was the credential obtained (reuse, phishing, leaked
device)? Member MFA is not implemented; document the compensating controls
(session revocation, email verification, rate limits) and whether the incident
justifies prioritising it.

## Scenario 2 — Moderator compromise

**Detection.** `ModeratorAuthEvent` shows failed MFA bursts, a new IP or user
agent, or a reauthentication failure; `ModerationAction` shows hides, restores,
suspensions or appeal decisions nobody claims; the console is reached from an
address outside `MODERATION_IP_ALLOWLIST`; a moderator session is active from
two locations.

**Contain.**

1. From a trusted moderator session, revoke every other session:
   `POST /api/v1/moderation/auth/sessions/revoke-others`, or revoke a specific
   row with `POST /api/v1/moderation/auth/sessions/:id/revoke`.
2. If no trusted console session exists, revoke in the database (two-person):
   ```sql
   UPDATE "ModeratorSession"
   SET "revokedAt" = now(), "revokedReason" = 'incident-<id>'
   WHERE "revokedAt" IS NULL;
   UPDATE "Moderator" SET "isActive" = false WHERE id = '<moderator-id>';
   ```
   `isActive = false` is enforced at login; it is not exposed by a console
   route, so this is an operator-only step. Record it.
3. Rotate `MODERATOR_JWT_SECRET` (invalidates every moderator token) and
   restart all API replicas. Existing `ModeratorSession` rows are already
   revoked, so both layers fail closed.
4. Rotate `MODERATOR_MFA_KEY`. It decrypts `Moderator.totpSecretEnc`; after the
   rotation every existing TOTP secret is unreadable, so each moderator must
   re-enroll MFA before the console is usable again. Do this only after the
   compromised moderator is disabled, and verify the enrollment CLI path.
5. Narrow `MODERATION_IP_ALLOWLIST` to the current operator network and confirm
   `MODERATION_TRUSTED_PROXY_IPS` names only the actual reverse proxy, never a
   whole bridge subnet. Restart the API after changing the environment.

**Eradicate.** Review every `ModerationAction` and `ModeratorAuthEvent` in the
window. Restore content hidden without justification and unsuspend members who
were suspended by the compromised account. Evidence views are audited
(`metadata.hasEvidence`); identify which reports were opened and treat their
contents as accessed. Reset the moderator password, re-enroll MFA, and require a
second moderator to review any remaining destructive action.

**Recover.** Re-enable only the verified moderator, confirm console access from
the allowlist, and run a two-person review of the queue for 24 hours. Run the
post-incident checks at the end of this document.

**Evidence.** Auth events, actions, session rows, IPs/user agents, console
request logs, the disable/rotation timestamps, and the list of reports whose
evidence was viewed.

**Communications.** The safety owner decides whether affected members must be
told (for example, if their report evidence was read or their account was
suspended). The DPO joins if personal data was accessed.

**Postmortem.** How was the moderator credential/phishing/MFA bypass obtained?
Were allowlist or reauthentication controls bypassed? Add the missing control
before restoring normal operations.

## Scenario 3 — Application secret leak

One leaked secret can be rotated without touching the database; several can
invalidate live links. Rotate in the secret store, restart every API replica,
and verify the old value is rejected. Record the rotation time and secret
version, never the value.

| Secret | What it protects | Immediate action | Member impact |
| --- | --- | --- | --- |
| `JWT_SECRET` | Member access-token signatures (15 min) | Rotate; restart API; revoke all sessions if the database may also be exposed | Signed-in members are logged out; refresh sessions remain valid unless revoked |
| `MODERATOR_JWT_SECRET` | Moderator access tokens (30 min) | Rotate; restart; revoke moderator sessions | Moderators sign in again |
| `MODERATOR_MFA_KEY` | TOTP secrets encrypted at rest | Rotate; revoke moderator sessions; force MFA re-enrollment | Every moderator must re-enroll before console use |
| `APPEAL_SECRET` | Signed suspension-appeal links | Rotate; restart | Every appeal link already in an inbox stops working; reissue only on request |
| `EMAIL_PREFERENCES_SECRET` | Signed unsubscribe/preferences links | Rotate; restart | Old unsubscribe links stop working; honor requests received by other channels |
| `MAIL_API_KEY` / `MAIL_WEBHOOK_SECRET` | Provider send and bounce/complaint webhook | Rotate at the provider and in the secret store; restart | Reset/verification mail may pause briefly; watch `EmailOutbox` FAILED |
| `METRICS_TOKEN` | `/api/metrics` bearer token | Rotate; restart; update the scraper | Metrics scrape fails until updated |

`JWT_SECRET` alone cannot impersonate a member without a matching unrevoked
`Session` row: `requireAuth` verifies the JWT **and** loads the session, and
checks revocation, expiry and suspension. Rotate it anyway, then revoke all
sessions if the attacker could also read the database. `MODERATION_MFA_KEY`
compromise is worse than a token leak because it exposes TOTP seeds from a
database dump; treat it as a moderator compromise (Scenario 2).

**Verification after rotation.** An old access token returns 401; a new login
works; a new moderator login requires MFA; a fresh backup and restore drill pass
(see the rotation section below). Do not close the incident until the old
credential has been proven dead in a request, not just removed from the store.

**Evidence.** Secret-manager audit logs, deployment/restart times, request logs
showing the old credential being rejected, session counts before/after, and the
list of links that were invalidated.

**GDPR.** A leaked signing key alone may not expose personal data, but it can
enable access. The DPO decides whether the incident is reportable; document the
decision either way.

## Scenario 4 — Backup encryption key leak

A backup key plus any archive gives full read access to the database and
uploads: member identities, password hashes, messages, reports and evidence
snapshots. The key does not include `JWT_SECRET` or `MODERATOR_MFA_KEY`, but if
the secret store itself was compromised, assume those are exposed too and run
Scenario 3 as well.

**Contain (in this order).**

1. **Stop using the old key for new backups without stopping backups.** Generate
   a new key in the secret store and deploy it as `BACKUP_ENCRYPTION_KEY_FILE`.
   Keep the old key available **only** as `BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS`
   for restores. If the old key is believed public, do not keep it longer than
   the time needed to make and verify one new backup.
2. **Make a new backup immediately** under the new key:
   ```bash
   BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/tillsamanas-backup-key \
     bash backend/scripts/backup/backup-db.sh
   ```
   Confirm the new archive's HMAC sidecars were written and that a restore with
   the new key passes (`npm run test:dr` with the new key, or the DR rehearsal).
3. **Revoke access to the backup store.** Rotate bucket credentials and any
   presigned-URL signer, restrict read access to the backup role, and inspect
   object-access logs for downloads. If the old key was also stored next to the
   archives, treat the whole store as public.
4. **Delete or quarantine old-key archives outside retention.** Keep the newest
   archive needed for the current RPO only if it can be re-encrypted safely;
   otherwise restore it into the disposable drill database and take a fresh
   backup under the new key, then delete the old objects. Never leave an
   old-key archive in a public bucket "for safety".
5. **Assume the worst for credentials in the archives.** Password hashes are
   bcrypt, but offline cracking is possible. Force password resets for
   moderators and the safety team, revoke all member sessions if the archive
   contained active session rows, and re-enroll moderator MFA if the secret
   store was also exposed.
6. **Keep the old key as previous only for the recovery window.** The rotation
   window is **35 days**: longer than the longest backup retention plus the
   monthly drill and the DR rehearsal. After that, remove
   `BACKUP_ENCRYPTION_KEY_FILE_PREVIOUS` and confirm a pre-rotation archive now
   fails closed (`backup_resolve_key` returns no key; the gate exits 1). This
   is exactly what `scripts/backup/test-key-rotation.sh` tests.

**Eradicate.** Find how the key left the secret store (repository, CI log,
laptop, over-broad IAM, backup of the key itself). Remove the pathway, rotate
the store's own access credentials, and move the key to a KMS/HSM or a
split-knowledge procedure if it was a plain file.

**Recover.** A new backup plus a passing `npm run test:dr` (which restores into
a fresh database, boots the recorded API image and runs login/feed/chat) proves
the new key is usable. Record the RPO gap created by the incident and whether
any backup was missed.

**GDPR.** If an archive and its key were both accessible, assume a personal-data
breach and start Scenario 5. Encrypted-at-rest is a mitigation only while the
key is secret.

**Evidence.** Secret-manager and bucket audit logs, download records, archive
inventory (names/timestamps, never contents), rotation timestamps, new-key HMAC
fingerprints, and the result of the post-rotation drill.

## Scenario 5 — GDPR personal-data breach (72 hours)

This is the umbrella procedure when any scenario exposes personal data:
account takeover with message access, moderator evidence views, a backup/key
leak, or a lost device with a session.

1. **Start the clock at awareness** and record it in UTC. The supervisory
   authority notification is due within 72 hours unless the breach is unlikely
   to result in a risk to people. Document the reasoning even when not
   notifying.
2. **The DPO/legal lead owns the decision.** The IC supplies facts:
   - data categories: identity/contact, location, messages, reports and
     evidence snapshots, moderation notes, password hashes, session metadata;
   - approximate number of members and whether any safety/urgent case is
     involved (special-category or high-risk data);
   - whether the data was encrypted and whether the key was also exposed;
   - containment status and what an attacker could still do.
3. **Assess risk.** Encryption without the key, one-way password hashes and
   short-lived sessions reduce risk; a key plus archive, or evidence snapshots,
   increase it. The DPO records likelihood and severity.
4. **Notify the supervisory authority** if required (in Sweden, IMY) within
   72 hours: nature of the breach, categories and approximate numbers, DPO
   contact, likely consequences, measures taken. If the deadline is missed,
   notify without further delay and explain the delay.
5. **Notify affected members** without undue delay if the breach is likely to
   result in a high risk: plain language, what happened, what was exposed, what
   was done, what they should do, and a monitored contact. Do not use a
   compromised mail path for the notification.
6. **Record every breach**, including non-notifiable ones, in the internal
   register: date/time of awareness, facts, effects, action taken, decision and
   decision-maker. Keep the incident evidence and the register entry together.
7. **Do not delete evidence to "clean up".** Retention of incident records is
   governed by legal obligations, not the normal log-retention job.

Breach record template:

| Field | Value |
| --- | --- |
| Incident ID / severity | |
| Awareness time (UTC) / detection source | |
| Data categories and approximate number of people | |
| Whether encrypted; key exposed? | |
| Likely consequences | |
| Containment and eradication actions (with times) | |
| DPO decision: notify IMY? member notification? | |
| Notification time / reference | |
| Member communication text and channel | |
| Evidence location | |
| Postmortem owner/date | |

The DPO and legal counsel make the final call; this section is an operational
checklist, not legal advice.

## Verify recovery after any incident

Run these before closing a SEV1/SEV2:

```bash
# The API and database agree, and a pending migration applies to restored data.
bash backend/scripts/ci/migrate-from-snapshot.sh

# Heartbeat, rotation and a full clean-environment rehearsal (fresh volume,
# restore from the encrypted artifact, boot the recorded image, login/feed/chat).
BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/tillsamanas-backup-key \
  bash backend/scripts/dr/rehearse-local.sh

# If the incident touched the deployable artifact, run the recorded gates.
bash backend/scripts/ci/run.sh verify
```

The rehearsal prints `RESULT=PASS`, the restore duration and the API image ID.
It does not prove a real host loss; that drill belongs on a fresh VM in Staging.
A green rehearsal with an old backup is not a recovery: check the backup
timestamp and the RPO target in `PRODUCTION_RESILIENCE.md`.

Close-out checklist:

- [ ] Every revoked session/token is recorded and the count matches the scope.
- [ ] The old secret/credential is proven rejected by an actual request.
- [ ] A new encrypted backup exists and its restore passed.
- [ ] `migrate status` is clean and drift is zero.
- [ ] The member/moderator communication was sent or explicitly declined.
- [ ] The DPO decision and the 72-hour record are filed.
- [ ] The timeline and evidence links are complete; no secrets in them.
- [ ] The postmortem has an owner, a date and tracked actions.

## Tabletop exercise

Hold at least one tabletop with the named safety owner before v0.1, then
quarterly. Rotate the opening scenario; do not tell participants which one in
advance.

Agenda (90 minutes):

1. Read the scenario and the first alert only.
2. IC declares severity, assigns roles and starts the clock (10 min).
3. Containment: which commands, who approves, what evidence is preserved
   (25 min).
4. Communications: member message, safety escalation, DPO decision (20 min).
5. Recovery: which backup, which key, how the restore is verified (20 min).
6. Gaps and owners; write them into the action log (15 min).

Record: date, participants and roles, scenario, decisions, time to contain,
time to a verified restore, gaps found, owners and due dates. A tabletop that
finds no gap is a failed tabletop; the first one should at least confirm that
the on-call rota, the key location and the out-of-band bridge are real.

## Secret-rotation quick reference

| Change | Steps | Verify |
| --- | --- | --- |
| Member JWT | Update `JWT_SECRET`, restart all API replicas | Old token 401, new login works, `Session` count unchanged unless revoked |
| Moderator JWT | Update `MODERATOR_JWT_SECRET`, restart | Old moderator token 401, console login + MFA works |
| Moderator MFA key | Update `MODERATOR_MFA_KEY`, revoke sessions, re-enroll TOTP | Each moderator completes MFA enrollment; old TOTP secret no longer decrypts |
| Appeal links | Update `APPEAL_SECRET`, restart | New appeal link works; an old link fails closed |
| Email preference links | Update `EMAIL_PREFERENCES_SECRET`, restart | New unsubscribe link works; old link fails |
| Backup key | New key current, old key previous for 35 days, new backup + drill, then delete previous | `backup_resolve_key` resolves old only while previous exists; new backups verify with current |
| Mail provider key | Rotate at provider and in the secret store, restart | A test email is accepted; no FAILED outbox growth |

Restart every replica, not one: the menagerie of rolling restarts is how a
rotation looks complete while an old process still accepts the leaked value.
Check `docker ps` / the process manager for the replica count before and after.
