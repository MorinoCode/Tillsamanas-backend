# Execution Log (pre-Git)

> Historical evidence (2026-12-14): the commands and results below were recorded
> before the root cleanup. Names such as `scripts/local-snapshot.sh`,
> `scripts/check-snapshot-freeze.mjs`, `scripts/p02-evidence.mjs`,
> `summarize-run.mjs`, `verify:local` and `security/` refer to tools and paths
> that were removed; they are kept as evidence and are not runnable today.

Git is intentionally deferred until v0.1 is ready. Until the first push, this
file and `snapshots/*.tar.gz` are the record of what changed and how to roll
back.

## How to use

The pre-Git snapshot workflow is retired. This log is a historical record; use
Git for new work.

1. Before a risky change, make a Git commit or tag.
2. Add a row below with the commit (or the historical snapshot path), the files
   changed, the exact check command and its result.
3. Roll back with Git, or by extracting the recorded archive over the working
   tree, then re-running the recorded check.

Do not put secrets in this file. Do not rely on the snapshot for database data:
it excludes `backend/.pgdata`, `backend/uploads` and `backend/backups` on
purpose.

## Log

| Date (UTC) | Phase | Changed | Check | Result | Rollback |
| --- | --- | --- | --- | --- | --- |
| 2026-12-04 | 0 — local baseline | `scripts/local-snapshot.sh`; `backend/.env.ci`; `backend/scripts/ci/run.sh`; `backend/scripts/ci/check-config.mjs`; `backend/scripts/ci/smoke.mjs`; `backend/scripts/ci/README.md`; `backend/docs/EXECUTION_LOG.md`; `backend/.dockerignore`; `backend/docker-compose.yml` (nginx tag); `.gitignore` | `bash scripts/local-snapshot.sh`; `bash backend/scripts/ci/run.sh config`; `bash backend/scripts/ci/run.sh nginx`; slow-server smoke; `COMPOSE_PROJECT=backend` guard; missing-fixture-key test; Compose-missing-gate test; snapshot overwrite guard; syntax checks | PASS — snapshot `snapshots/tillsamanas-20261204T150522Z.tar.gz`; compose config OK; fixture and Compose-resolved production gates match; nginx -t OK with the Compose tag; slow smoke (2×6s) OK; project guard exits 1; missing `JWT_SECRET` fails closed; removing a gate from Compose fails closed; overwrite refused without `SNAPSHOT_FORCE=1`; syntax OK | Restore `snapshots/tillsamanas-20261204T150522Z.tar.gz` |
| 2026-12-04 | 1 — deployable artifact | `backend/docker-compose.yml` (web runtime env incl. `API_INTERNAL_URL`, `WEB_ALLOW_LOCALHOST` default 0, CI uploads volume); `backend/.env.ci` (`UPLOADS_SOURCE=ci_uploads`, `WEB_API_INTERNAL_URL=http://lb/api/v1`); `backend/scripts/ci/run.sh` (fresh `down -v`, healthy replica assert before/after smoke, checked teardown); `backend/scripts/ci/check-config.mjs` (resolved uploads-mount assert); `backend/scripts/ci/check-context.mjs` (build-context gate); `backend/Dockerfile` (healthcheck `/api/ready`); `backend/scripts/ci/smoke.mjs` (web HTML + register/login/me/feed with private cache); `backend/scripts/ci/README.md`; `backend/docs/EXECUTION_LOG.md` | `CI_LOG=0 bash backend/scripts/ci/run.sh config`; `CI_LOG=0 bash backend/scripts/ci/run.sh all`; image local-file checks; `docker image inspect` healthcheck; `docker ps -a` / volume filters after teardown | PASS — config asserted the build-context exclusions, `ci_uploads` and the production gates; `all_exit=0`; `all` began with a guarded `down -v`, asserted a clean start, and applied 20 migrations to a fresh CI database; backend, migrate and web images built; `nginx -t` passed with `nginx:1.27.3-alpine`; 2 healthy backend replicas asserted before and after the smoke (healthcheck `/api/ready`); web + nginx started; `/api/ready` through `http://127.0.0.1:4100` returned 200; web `/` on `:3444` returned 200 HTML; smoke passed health, ready, web, register, login, members/me and the feed with a private-cache authenticated request; explicit teardown + assertion left zero CI containers and zero CI volumes; both images contain no `.env`, `.pgdata`, `uploads`, `backups`, `.e2e-mail`, `test-results` or `playwright-report` | Restore `snapshots/tillsamanas-20261204T153723Z.tar.gz` |
| 2026-12-04 | 1b — false-green hardening | `backend/scripts/ci/smoke.mjs` (seeded web title assertion, auth-dependent `my_events` feed, `CI_SMOKE_DROP_AUTH` negative hook); `backend/scripts/ci/run.sh` (seed separated from `migrate`; replica gate checks effective container/image healthcheck, fails closed without `.ci/image-ids.txt`, requires the recorded image ID, and probes `/api/ready` inside each replica; `CI_BUILD_NO_CACHE`; `health` command); `backend/scripts/ci/README.md`; `backend/docs/EXECUTION_LOG.md`; phase-1 `backend/Dockerfile` healthcheck `/api/ready` and `backend/docker-compose.yml` `API_INTERNAL_URL`/`ci_uploads` wiring | `CI_BUILD_NO_CACHE=1 KEEP_STACK=1 CI_LOG=0 bash backend/scripts/ci/run.sh all`; `docker inspect` of both running replicas; stop/start Postgres with `HEALTH_WAIT_SECONDS=15|120 CI_LOG=0 bash backend/scripts/ci/run.sh health`; `WEB_API_INTERNAL_URL=http://127.0.0.1:9/api/v1 ... smoke`; `CI_SMOKE_DROP_AUTH=1 ... smoke`; remove `.ci/image-ids.txt` and run `health`; `CI_LOG=0 ... all`; zero-container/volume filters | **PASS** — no-cache keep run exit 0 rebuilt final-source backend image `sha256:92f4cff0f5f52d85dff4e8dcf082d24bd01dd8842b6972263c116c836c832a72`; both running containers reported `healthcheck=["CMD-SHELL","wget --no-verbose --tries=1 --spider http://localhost:4000/api/ready || exit 1"] status=healthy` with the recorded image ID; `backend replicas healthy: 2 (/api/ready in container and image, recorded build)` before and after smoke. With Postgres stopped, direct `/api/ready` returned `HTTP/1.1 503 Service Unavailable` and the gate exited 1: `expected 2 backend replicas with a successful /api/ready probe and Docker health after 15s, found 0 of 2`; restarting Postgres gave `health_up_exit=0`. Negative web exited 1 with `web / did not render any public API event title (دورهمی مافیا | آشنایی با ایرانی‌های استکهلم | VESSBROZ - Swedish Autumn Edition | 🍸 Södermalm Bar Hopping & Mingel); server-side API fallback is broken`; negative feed exited 1 with `authenticated my_events feed must be empty for this account, got count 3`. Final clean `CI_LOG=0 ... all` was `final_clean_all_exit=0`: clean start, 20 migrations, one disposable seed, two healthy replicas before and after smoke, `teardown verified`, `containers=0 volumes=0`; the 16:17Z final clean run's backend image was `sha256:5e382f38f27e895b3484fb014ef1bece4d15e8f7586e3f5bb43eb8a476c14bfc`, matched against `.ci/image-ids.txt` (`.ci` is regenerated on each build; this ID is run-specific). Removing `.ci/image-ids.txt` made `health` exit 1 with `missing .ci/image-ids.txt; run 'run.sh build' so the replica image is provenance-checked`; no container was accepted without recorded provenance. `run.sh config` asserted the resolved `/app/uploads` mount is the `ci_uploads` named volume and the `.dockerignore` build-context exclusions. Seed runs only in `smoke`/`all`, not `migrate`; local `backend` stack/uploads/data untouched; no git state. | Restore `snapshots/tillsamanas-20261204T161700Z.tar.gz` |
| 2026-12-04 | 2 — دو replica واقعی | `backend/src/utils/instance.ts`; `backend/src/app.ts` (`instance` و `no-store` در `/api/health`); `backend/src/modules/chat/chat.gateway.ts` (فریم `server_instance`، ack اختیاری `join_conversation`، هشدار صریح بدون adapter); `backend/test/two-replica/{compose.yml,nginx.conf,run.sh}`; `backend/scripts/e2e/two-replica.ts`; `backend/package.json` (`test:two-replica`); `backend/scripts/ci/run.sh` (stage `verify`، `VERIFY_TESTS`، `CI_FULL`); `backend/scripts/ci/README.md`; `backend/README.md`; `backend/docs/EXECUTION_LOG.md` | `npx tsc -p tsconfig.test.json`; `npx eslint src scripts --max-warnings 0`; `CI_LOG=0 npm run test:two-replica`; `npm run test:two-replica -- --no-redis`; `VERIFY_TESTS=test:two-replica bash backend/scripts/ci/run.sh verify`; `VERIFY_TESTS=test:does-not-exist bash backend/scripts/ci/run.sh verify`; `CI_FULL=0 CI_LOG=0 bash backend/scripts/ci/run.sh all` (فاز ۱ بدون رگرسیون)؛ container/volume filters | **PASS** — gate exit 0: 7 positive checks + negative control; هر دو replica روی image `sha256:f84fe4a081e74019b7d6d25eda048a73eaa3e6737fff5507d2e7bf7f0c6694d1` (همان اجرا)؛ LB چسبنده (HTTP و polling→websocket روی api-b); delivery دقیقاً یک‌بار api-a→api-b; read receipt از api-b; hidden در history/preview/unread و retry؛ `--no-redis` exit 1 با `NEGATIVE_CONTROL_CONFIRMED`; `verify` exit 0؛ تست ناموجود exit 1؛ `run.sh all` هم exit 0؛ صفر container/volume | Restore `snapshots/tillsamanas-20261204T173640Z.tar.gz` |
| 2026-12-04 | 3 — migration gate | `backend/scripts/migrations/check-destructive.mjs`; `backend/scripts/migrations/.migration-baseline.json`; `backend/scripts/migrations/destructive-allowlist.json`; `backend/scripts/migrations/test-check-destructive.mjs`; `backend/scripts/ci/migrate-from-snapshot.sh`; `backend/scripts/ci/run.sh` (three-test `VERIFY_TESTS` default, list read into an array); `backend/scripts/backup/backup-crypto.sh` (HMAC key without CRLF); `backend/scripts/backup/backup-db.sh` (relative sha256 sidecars); `backend/package.json` (`test:migrations`, `test:migrations:db`); `backend/docs/MIGRATIONS.md`; `backend/scripts/ci/README.md` | `npm run test:migrations`; `bash scripts/ci/migrate-from-snapshot.sh` with the real backup; the same with an empty `BACKUP_DIR`; the same with a wrong key; `CI_LOG=0 bash scripts/ci/run.sh verify`; `npx eslint src scripts --max-warnings 0`; `bash scripts/backup/test-restore-guards.sh` | **PASS** — static gate: 20 migrations (20 baseline, 0 new), 39/39 fixtures covering every destructive rule in upper and lower case, `DROP SCHEMA`/`DROP OWNED`/`DO` blocks, and mixed `ADD COLUMN` clauses, a rewritten applied migration, a baseline file missing from disk, a destructive migration without a marker, and an expired allowlist row all exit 1. Database gate with the real encrypted backup: sha256 + HMAC verified, decrypted, restored in sections (pre-data, `pg_trgm`, data, post-data), then `migrate deploy` reported no pending migrations, `migrate status` said up to date, `migrate diff --exit-code` said “No difference detected”, the restored data read 5 User + 3 Event + 2 Message, the write/update/delete smoke passed, a probe migration proved a genuinely pending migration applies to the restored data (`PENDING_MIGRATION_APPLIED=_migration_gate_probe`), and the container was removed (zero leftovers); log `.ci/migrate-gate-backup.log` ends `RESULT=PASS snapshot=backup`. Controls: no backup → `SNAPSHOT=seeded` and PASS (not production evidence); wrong key → exit 1 before decryption; backup without a key → exit 1. `run.sh verify` passed with `test:two-replica`, `test:migrations` and `test:migrations:db` (`.ci/verify-phase3.log`); this exposed and fixed a real gate bug where npm consumed the here-string, so only the first test ran. `eslint src scripts --max-warnings 0` exit 0; backup guard suite 7 passed / 0 failed. First local backup: `backend/backups/tillsamanas-nightly-20261204T182315Z.dump.enc` plus `.sha256`, `.hmac`, `.manifest` and uploads sidecars; key is outside the repo in `%TEMP%\tillsamanas-backup-key.<redacted>` and must move to the secret store before it is relied on | Restore `snapshots/tillsamanas-20261204T181839Z.tar.gz` |
| 2026-12-04 | 4 — DR rehearsal و عملیات | `backend/scripts/dr/{compose.yml,restore-artifact.sh,rehearse-local.sh,drill-smoke.mjs,run-tests.sh}`; `backend/scripts/backup/{backup-crypto.sh,heartbeat.sh,restore-drill.sh,backup-db.sh,run-monthly-drill.sh,check-restore-drill.sh,test-heartbeat.mjs,test-key-rotation.sh,test-drill-guards.sh,test-offsite-failure.sh}`; `backend/scripts/ci/migrate-from-snapshot.sh` (previous-key restore); `backend/scripts/ci/run.sh` (five-gate verify default); `backend/scripts/ci/README.md`; `backend/package.json` (`test:dr`); `backend/.env.example` (heartbeat/rotation vars); `backend/docs/INCIDENT_RESPONSE.md`; `backend/docs/PRODUCTION_RESILIENCE.md`; `.gitignore`; `scripts/local-snapshot.sh`; `backend/docs/EXECUTION_LOG.md` | `BACKUP_ENCRYPTION_KEY_FILE=<key> npm run test:dr`; `BACKUP_ENCRYPTION_KEY_FILE=<key> CI_LOG=0 bash backend/scripts/ci/run.sh verify`; rehearsal with a rotated current key plus the old key as previous; the same without the previous key; `DRILL_LOGIN_EMAIL` with a wrong password; `BACKUP_DIR=<empty> DR_REQUIRE=1`; `npm run test:backup`; `npx eslint src scripts --max-warnings 0`; zero container/volume filters | **PASS** — clean-environment rehearsal restored the newest encrypted backup into a fresh `tillsamanas-dr` project: SHA-256 + HMAC + manifest matched, 5 User / 3 Event / 2 Message, restore 502–554 ms, then the API booted from the recorded image `sha256:0e221420eddd4e51085e6ff34375dbe98a44b090d9be92d2daefc24eae88fc0b`; `/api/ready`, restored feed (count 3), login (disposable), invite/accept, and chat send/read all passed; `RESULT=PASS` and teardown verified with zero drill containers/volumes. Rotation: a new primary key with the old key as previous restored the same artifact and re-ran the migration gate (`RESULT=PASS snapshot=backup`); without the previous key the rehearsal failed at `database HMAC mismatch` with no leftovers and the migration gate exited 1. Heartbeat 7/7 tests, key rotation 12/12, backup guards 36/36 (15 freshness + 7 artifact + 14 offsite retention); rehearsal with wrong restored-login credentials returned 401 and still tore down; `DR_REQUIRE=1` without a backup exited 1 while the default no-backup path printed `DR_REHEARSAL=SKIP`. `run.sh verify` exit 0 with `test:two-replica`, `test:migrations`, `test:migrations:db`, `test:backup` and `test:dr`; `eslint` exit 0; no Git state. | Restore `snapshots/tillsamanas-20261204T194719Z.tar.gz` |
| 2026-12-04 | 5 — retention/pruning | `backend/src/services/retention.ts`; `backend/src/config/index.ts` (`RETENTION_*` + dry-run default); `backend/src/services/opsMonitor.ts` (scheduled call); `backend/prisma/schema.prisma`; `backend/prisma/migrations/20261218090000_retention_indexes/migration.sql`; `backend/scripts/migrations/.migration-baseline.json` (21); `backend/scripts/retention/{run.ts,run-tests.sh,cli.ts}`; `backend/package.json` (`retention`, `test:retention`); `backend/scripts/ci/{run.sh,README.md}` (six-gate verify); `backend/.env.example`; `backend/docs/{DATA_RETENTION.md,PRODUCTION_RESILIENCE.md}` | `npm run test:retention` (58/58); temp `lt`→`lte` mutation exit 1 then reverted; `npm run test:migrations` (21 baseline/0 new, 39/39 fixtures); `BACKUP_ENCRYPTION_KEY_FILE=<key> npm run test:migrations:db` (PASS snapshot=backup, 21 migrations, no drift); `npm run test:backup` (36/36); `npm run test:dr` (restore 642 ms); `BACKUP_ENCRYPTION_KEY_FILE=<key> DR_REQUIRE=1 CI_LOG=0 bash backend/scripts/ci/run.sh verify` (six gates, exit 0); `npm run build`; `npm run test:typecheck`; `npm run lint` | **PASS** — retention: strict cutoff boundary per class, dry-run zero deletes, real run 9 deletes then 0, advisory-lock skip with a second process and CLI exit 2, retry after lock release, complaint prune regression, exact `Report.evidence` and `ModerationAction` survival, `EmailSuppression`/`ModeratorAuthEvent`/PENDING+SENDING outbox untouched, unset `RETENTION_DRY_RUN` defaults to dry-run; migration gate applied the five indexes to the restored backup with zero drift; six-gate verify exit 0; DR booted image `sha256:7ea31b44053371b3ff70be68394fc1bc2c396d8752c3c03f910740c0888e90ca`; no Git state | Restore `snapshots/tillsamanas-20261204T231747Z.tar.gz` |
| 2026-12-05 | 6 — observability | `backend/src/middlewares/correlation.ts`; `backend/src/middlewares/metrics.ts`; `backend/src/utils/routeLabel.ts`; `backend/src/services/metricsReport.ts`; `backend/src/services/opsStatus.ts`; `backend/src/services/httpAlertPolicy.ts`; `backend/src/services/errorTracking.ts`; `backend/src/services/opsMonitor.ts`; `backend/src/app.ts`; `backend/scripts/metrics/run.ts`; `backend/scripts/metrics/run-tests.sh`; `backend/package.json` (`test:metrics`); `backend/scripts/ci/run.sh` (seven-gate verify); `backend/docs/OBSERVABILITY.md`; `backend/README.md`; `backend/.env.example`; `backend/docker-compose.yml`; `website/lib/sentry.ts`; `website/lib/sentryScrub.ts`; `website/scripts/test-sentry-scrub.ts`; `website/components/Telemetry.tsx`; `website/components/AppShell.tsx`; `website/components/AppError.tsx`; `website/app/global-error.tsx`; `website/next.config.mjs`; `website/Dockerfile`; `website/.env.example`; `website/README.md`; `website/package.json`; `website/package-lock.json` | `bash scripts/local-snapshot.sh` → `snapshots/tillsamanas-20261205T090000Z-pre-phase6.tar.gz`; `npm run test:metrics` (100/100, pauses then kills its disposable PostgreSQL mid-run, then the 20-check web scrub policy); temp `<=` to `<` mutation exit 1 then reverted; temp hardcoded `db_up 1` exit 1 then reverted; `npm run build`; `npm run test:typecheck`; `npm run lint`; `cd website && npm run build`; `npm run lint`; `npm run test:sentry` (20/20); `BACKUP_ENCRYPTION_KEY_FILE=<key> DR_REQUIRE=1 CI_LOG=0 bash backend/scripts/ci/run.sh verify`; `CI_LOG=0 bash backend/scripts/ci/run.sh config`; `docker build` of the web image; production `next start` with no DSN scanned for Sentry SDK/ingest markers in CSP, HTML and all 16 loaded chunks | **PASS** — correlation accepts 8/64-char ids, replaces every invalid id with UUID v4, echoes the header, exposes it through CORS and logs method/templated-route/status/ms/id without the query string; histogram exports all eight buckets plus `+Inf`, `_sum`, `_count`, collapses dynamic URLs to `/api/v1/events/:id` and unmatched URLs to `unmatched`; bucket boundaries are inclusive; `/api/metrics` stays 404 without the token and 200 with the token; with the database paused the probe still answers in 1517ms and recovers after unpause; after `docker kill` it still answers 200 with `tillsamanas_db_up 0`, omits DB gauges, keeps counting traffic, while `/api/ready` is 503; a real request to the dead events route returns 500 with its correlation id, no driver text, and increments `tillsamanas_http_5xx_total`; alert policy tests pin 5% 5xx/min-volume/burst and 2s p95/min-volume with separate API/safety cooldowns; Sentry tags keep `request_id` and the real status while body/cookies/headers/query are scrubbed and vitals tag only the metric name; web build/lint exit 0 with no DSN and no Sentry SDK/ingest markers in the served HTML/CSP/loaded chunks, while a test DSN adds only `https://o42.ingest.sentry.io` to `connect-src`; `test:sentry` 20/20 scrubs breadcrumbs/extra/contexts/free-text messages/exception values while keeping the fixed vitals identity; compose config and the web Docker build pass; seven-gate verify exit 0 (two-replica 7 checks + negative control, migration gate `RESULT=PASS snapshot=backup`, backup gate, retention 58/58, metrics 100/100, DR restore 539–638ms across three verify runs on image `sha256:7ea31b44053371b3ff70be68394fc1bc2c396d8752c3c03f910740c0888e90ca`); the same 100-check metrics gate and 20-check scrub test run in the CI backend job; no Git state | Restore `snapshots/tillsamanas-20261205T130000Z-phase6.tar.gz` |
| 2026-12-05 | 7 — امنیت حساب و هویت | `backend/prisma/schema.prisma`; `backend/prisma/migrations/20261219090000_account_security_identity/migration.sql`; `backend/prisma/migrations/20261219100000_security_audit_created_at_index/migration.sql`; `backend/src/services/{sessions,devices,emailChange,securityAudit,emailTemplates,opsMonitor}.ts`; `backend/src/modules/auth/{auth.controller,auth.routes}.ts`; `backend/src/modules/users/{accountSecurity.controller,users.routes}.ts`; `backend/src/middlewares/rateLimit.ts`; `backend/scripts/e2e/{account-security.ts,account-security-rate-limit.ts,run-security-tests.sh}`; `website/components/auth/EmailChangeView.tsx`; `website/app/(fa)/auth/email-change/page.tsx`; `website/app/[locale]/[...slug]/page.tsx`; `website/lib/{routes,api}.ts`; `backend/scripts/ci/run.sh`; `backend/package.json`; `backend/docs/ACCOUNT_SECURITY.md`; `.github/workflows/ci.yml` |  `SNAPSHOT_NAME=tillsamanas-20261205T140000Z-pre-phase7.tar.gz bash scripts/local-snapshot.sh`; `npm run test:e2e:security` (128/128 + 3 limiter checks; eleven mutations — revoke the current session, complete after one side, drop session ownership, disable the new-device alert, lowercase the old address, keep pending links after password rotation, set the limiter to 100/hour, make the prune a no-op, remove reset cleanup, disable the taken-address P2002 branch, revert the final claim to non-idempotent delete — each exit 1 then reverted; the last three were applied to the 128-check suite and failed at checks 105/113/124, then the restored suite passed 128/128 + 3 limiter checks); `npm run build`; `npm run test:typecheck`; `npm run lint`; `BACKUP_ENCRYPTION_KEY_FILE=<key> DR_REQUIRE=1 CI_LOG=0 bash backend/scripts/ci/run.sh verify` |  **PASS** — change-password revokes the other two sessions in one transaction while the current token stays 200; old refresh is 401; member list shows `id/createdAt/lastUsedAt/userAgent/current` with exactly one current; single revoke, own-only 404, and revoke-others behave; registration seeds its device silently, a second device enqueues exactly one `security_new_device`, a stale unpruned device alerts on read, the exact sweep deletes its row, and a returning device alerts again; email change needs both single-use sides (one side leaves the email unchanged), is rejected after reuse/expiry, returns the same generic 200 for an address owned by another member with no mail, survives a legacy mixed-case stored address, is cancelled by password rotation, then swaps the email, sends one old-address notice and revokes every session; a password reset invalidates a pending link; an address taken mid-request returns the documented 400 conflict; a confirmation racing a password change also returns 400, never P2025; member/no-auth requests cannot enter moderation, while the moderator MFA/session flow still returns 200; audit rows exist for password/session/device/email events and the retention-bounded audit/prune keeps fresh rows; concurrent email-change starts leave one pending row; the 11th password change is 429 with the limiter enabled; the emailed `/auth/email-change` link is a real localized website route; migration gate `RESULT=PASS snapshot=backup`; retention 58/58; metrics 100/100; verify exit 0 (DR 642ms) | Restore `snapshots/tillsamanas-20261205T150000Z-phase7.tar.gz` |
| 2026-12-05 | 8 — قرارداد API و snapshot/diff | `backend/src/app.ts` (`GET /api/openapi.json`); `backend/src/config/swagger.ts` (manual contract + planned-native wording); `backend/scripts/contract/{snapshot.mjs,probe.ts,fixtures/breaking.json}`; `backend/docs/{openapi.snapshot.json,openapi-coverage.json,openapi-allowlist.json,API_VERSIONING.md}`; `backend/package.json` (`contract:check`, `contract:update`, `contract:fixture`); `backend/scripts/ci/run.sh` (nine-gate default, contract); `backend/scripts/ci/README.md`; `backend/README.md` (OpenAPI and planned-native corrections); `.github/workflows/ci.yml` | `SNAPSHOT_NAME=tillsamanas-20261205T151800Z-pre-phase8.tar.gz bash scripts/local-snapshot.sh`; `npm run contract:update`; `npm run contract:check`; `npm run contract:fixture`; injected `/auth/legacy-fixture` snapshot break — `--check` exit 1 with `CONTRACT_BREAKING path-removed` then restored; expired allowlist entry — exit 1 `allowlist entry 0 expired` then restored; valid future allowlist entry — exit 0 `findings=1 allowed=1` then restored; `npm run build`; `npm run test:typecheck`; `npm run lint`; `BACKUP_ENCRYPTION_KEY_FILE=<key> DR_REQUIRE=1 CI_LOG=0 bash backend/scripts/ci/run.sh verify` | **PASS** — `GET /api/openapi.json` returned 200, application/json and a deep-equal `swaggerDocument`; snapshot has 10 documented paths / 14 operations and is stable (`CONTRACT_SNAPSHOT=MATCH`); route coverage is 14 documented / 87 mounted v1 / 73 mounted-not-documented / 0 documented-not-mounted; the contract gate's synthetic fixture rejected 24 findings across 19 classes including path/method/parameter/request-body/response removal, required/property/items removal, type/content changes, required transitions and enum/format/nullable/composition changes; the injected break and expired allowlist both failed closed and were byte-restored, while a future reasoned allowlist allowed exactly one finding temporarily; build, typecheck and lint exit 0; nine-gate verify exit 0 (migration `RESULT=PASS snapshot=backup`, retention 58/58, metrics 100/100 + scrub 20/20, security 128/128 + limiter 3/3, contract, DR 605ms); README now states the web client is current and native clients are planned; no Git state; artifact map revision 74 (Content-SHA256 1bda7693c8d9f9d54d7da1666abf8ed7230a943f34fd03feadaa92e104683b53) is frozen in `backend/docs/EXECUTION_MAP.md` inside the completion snapshot | Restore `snapshots/tillsamanas-20261205T151800Z-pre-phase8.tar.gz` |
| 2026-12-05 | 9 — ایمیل: canary، bounce و metric/alert | `backend/prisma/schema.prisma` (`EmailBounce`); `backend/prisma/migrations/20261220100000_email_bounce_events/migration.sql`; `backend/src/services/{emailCanary,emailOutbox,opsStatus,metricsReport,opsMonitor}.ts`; `backend/src/modules/{webhooks/webhooks.controller,users/users.controller}.ts`; `backend/src/config/index.ts`; `backend/src/server.ts`; `backend/scripts/e2e/{email-launch-gate.ts,run-mail-tests.sh}`; `backend/scripts/ci/{run.sh,README.md,check-config.mjs}`; `backend/package.json`; `backend/.env.ci`; `backend/.env.example`; `backend/docker-compose.yml`; `backend/README.md`; `backend/docs/{EMAIL_DELIVERABILITY,OBSERVABILITY,DATA_RETENTION,EXECUTION_LOG,EXECUTION_MAP}.md`; `.github/workflows/ci.yml`; `snapshots/README.md` | `SNAPSHOT_NAME=tillsamanas-20261205T-phase9-start.tar.gz bash scripts/local-snapshot.sh`; `npm run test:mail` (16/16); `npm run test:migrations` (39/39 fixtures; 24 migrations = 21 baseline + 3 new); `npm run test:migrations:db`; `npm run test:metrics`; `npm run test:retention`; `npm run build`; `npm run test:typecheck`; `npm run lint`; `CI_LOG=0 bash backend/scripts/ci/run.sh config`; five production-config negatives (missing `MAIL_API_KEY`, missing `MAIL_CANARY_TO`, age 12, rate 2, worker-off without `MAIL_CANARY_DISABLED=1`); `BACKUP_ENCRYPTION_KEY_FILE=<key> DR_REQUIRE=1 CI_LOG=0 bash backend/scripts/ci/run.sh verify` | **PASS** — start snapshot 561 entries, zero `.env*`/key/`.git`; daily UTC canary is idempotent (one outbox row per day), reaches file transport and exposes age, and missing/stale/stuck/FAILED health states post real alert webhooks with edge-triggered cooldown and recovery; a fresh pending row never masks an already-stale success, and a deliberate worker-off drill is disabled without paging; bounce and complaint are append-only event logs behind one suppression row, a repeated `providerEventId` is P2002-deduped, bounce rate is volume-floored at 100 sends with 2% threshold and 6h re-alert, and events prune at 30 days; rate/complaint behavior did not regress; metrics expose `tillsamanas_email_bounces_24h`, `tillsamanas_email_bounce_rate` and `tillsamanas_email_canary_age_seconds` (`-1` when never sent); production requires `MAIL_CANARY_TO`, rejects worker-off without `MAIL_CANARY_DISABLED=1`, and bounds the age/threshold config; migration is additive and applied on a clean DB and a restored backup with no drift; account erasure removes current-address bounce events (older-address history is a documented limitation, like complaints); `test:mail` now starts its own disposable PostgreSQL and API; ten-gate verify exit 0 (two-replica 7/7 + negative, migrations backup, retention 58/58, metrics 100/100 + scrub 20/20, security 128/128 + limiter 3/3, contract, mail 16/16, DR 532ms); artifact map revision 96, Content-SHA256 `6b53e5e499bef2b009d2772458cc3258a103c673361ed0ac9213b2905732bf8f`; این verify پیش از ویرایش نهایی مستندات اجرا شد؛ rev 96 فقط مستندات/آرشیو است؛ pending is quiet only for 30 minutes and never masks a stale success; worker-off requires `MAIL_CANARY_DISABLED=1` and cannot page; completion snapshot 564 entries, 435 archived files compared with the tree and 0 differences, 0 `.env*`/key/`.git`; no Git operations | Restore `snapshots/tillsamanas-20261205T-phase9-start.tar.gz` |

### Phase 1b negative-test evidence

The new assertions are not tautological: each was made to fail once by restoring
the exact false-green precondition, then restored and passed in the full `all`
run. The two-replica gate fails when the database is unreachable even before
Docker's retry window catches up, because it probes `/api/ready` inside each
replica on every pass.

```text
# WEB_API_INTERNAL_URL=http://127.0.0.1:9/api/v1 CI_LOG=0 bash backend/scripts/ci/run.sh smoke
web_negative_exit=1
[ci] smoke FAILED: web / did not render any public API event title (دورهمی مافیا | آشنایی با ایرانی‌های استکهلم | VESSBROZ - Swedish Autumn Edition | 🍸 Södermalm Bar Hopping & Mingel); server-side API fallback is broken

# CI_SMOKE_DROP_AUTH=1 CI_LOG=0 bash backend/scripts/ci/run.sh smoke
feed_negative_exit=1
[ci] smoke FAILED: authenticated my_events feed must be empty for this account, got count 3

# docker stop tillsamanas-ci-postgres-1
# HEALTH_WAIT_SECONDS=15 CI_LOG=0 bash backend/scripts/ci/run.sh health
health_down_exit=1
[ci] ERROR: expected 2 backend replicas with a successful /api/ready probe and Docker health after 15s, found 0 of 2

# docker start tillsamanas-ci-postgres-1
# HEALTH_WAIT_SECONDS=120 CI_LOG=0 bash backend/scripts/ci/run.sh health
health_up_exit=0

# mv .ci/image-ids.txt .ci/image-ids.txt.saved
# bash backend/scripts/ci/run.sh health
provenance_negative_exit=1
[ci] ERROR: missing .ci/image-ids.txt; run 'run.sh build' so the replica image is provenance-checked
```

The web check cannot pass through `serverApi.ts`'s empty fallback: the smoke
reads the public event titles from the anonymous `/api/v1/events` payload and
requires at least one of them in the HTML. Only a successful server-side fetch
through `API_INTERNAL_URL=http://lb/api/v1` puts a title there; there is no
hardcoded seed title in the smoke. The feed check is not a header-only
assertion: the same
`/api/v1/events?tab=my_events` URL returns seeded public events anonymously
(`count 3`) and zero rows for the fresh member; removing the token changes the
payload to 3, so the check fails before the private-cache assertion.

### Phase 1 failure fixed

The first stack run exposed a real web failure: `ALLOW_LOCALHOST_SITE_URL` was
only a build arg, but `next start` re-evaluates the production origin guard per
request, so `/` returned 500 with “NEXT_PUBLIC_SITE_URL is … a loopback
address”. The web service now receives `ALLOW_LOCALHOST_SITE_URL` and
`NEXT_PUBLIC_SITE_URL` at runtime as well; the subsequent `run.sh all` rendered
the web root successfully. No check was weakened.

### Phase 1 harness guarantees

- `all` starts with `compose down -v` for the guarded `tillsamanas-ci` project
  and asserts zero containers/volumes before doing anything else, so the
  migration run is fresh by construction rather than by a manual reset.
- CI uploads use the `ci_uploads` named volume; the developer's
  `backend/uploads` bind is only the local default.
- The smoke requires two *healthy* backend replicas (Docker health status via
  `/api/ready`) before the API flow and checks both again after it.
- `check-context.mjs` gates the `.dockerignore` rules for local env files,
  databases, uploads, backups and test artifacts; post-build image checks
  confirm none reached the filesystem.
- Successful teardown is explicit, checked, and asserted: zero containers and
  zero volumes for the CI project. A failure path still attempts best-effort
  cleanup but keeps the original non-zero exit.

### Phase 0 notes

- **Baseline:** phase 0 was additive and no pre-phase-0 snapshot exists. The
  phase-0 archive is a post-change snapshot. To undo phase 0, delete the files
  listed in that row and revert the `.gitignore`, `backend/.dockerignore` and
  `backend/docker-compose.yml` (nginx tag) edits.
- Docker was running (`docker info` exit 0), so the compose and nginx checks
  were executed.
- The snapshot guard rejects any `.env*` file except `.env.ci` and
  `.env.example`; it was tested with a temporary `.env.leak-test` and the file
  was excluded. An existing archive is never overwritten silently:
  `SNAPSHOT_FORCE=1` is required.
- `backend/.env.ci` is a fixed fake-value fixture. It satisfies the production
  gates because Compose runs the API with `NODE_ENV=production`; `run.sh config`
  imports `src/config` from an empty temporary cwd (no fallback to
  `backend/.env`) and compares the fixture with the resolved
  `services.backend.environment`. Removing a gate from either side fails.
- CI ports are `4100` (LB), `3444` (web), `55434` (Postgres) and `56381`
  (Redis), chosen to avoid the host and the regression runner defaults.
- `.ci/` (image IDs, compose JSON, run log) and `snapshots/` are gitignored.

### Phase 1 remaining limits

- The smoke creates one disposable account and loads the repo demo seed on the
  disposable CI database. It asserts server-rendered seeded API data in the
  home HTML, not browser interactions, hydration or Socket.IO. The full
  two-account two-replica delivery/read receipt/hidden-suppression journey
  remains a later test.
- Email delivery is not exercised: `EMAIL_WORKER=off` and the provider endpoint
  is fake (`ci.invalid`).
- `migrate` is exercised only on a fresh CI database; migration against a
  restored production snapshot and expand/contract linting remain later gates.
- The CI images are local only; no registry push or digest promotion yet.

### Phase 2 notes

The gate itself was the work: the first run exposed a real race in the test
harness (`server_instance` is emitted in the same tick as the CONNECT packet,
so a listener attached after `connect` missed it). The listener now attaches
before the handshake and the next run passed.

The negative control first failed for the wrong reason: the script waited for
Bob's delivery before it branched into the no-Redis case. The order is now
Alice's local echo, then a bounded wait, then the assertion that Bob received
nothing. The runner requires both a non-zero exit and the
`NEGATIVE_CONTROL_CONFIRMED` marker, so a container that fails to boot cannot
pass as a control.

`join_conversation` gained an optional acknowledgement (existing clients omit
it and behave as before), and `server_instance` is an additive diagnostic
frame. Both replicas run one image: `api-b` reuses `api-a`'s tag with
`pull_policy: never`, and the runner compares the container image IDs before
any socket assertion.

Limits: TLS is terminated upstream in production, not by this stack; the gate
does not use a browser and does not send email; real RTO/RPO still belongs to
the clean-host Staging drill. Wiring the gate into GitHub Actions stays Git-day
work: the workflow is still an ad-hoc matrix and cannot run while Git is
suspended, so it was deliberately not touched in this phase.

### Phase 3 notes

The gate was tested against its own failure modes, not only its happy path.
The static fixtures rewrite an applied migration, delete one from disk, drop a
table without a marker, and add a marker with an expired allowlist row; all
four exit 1. The restore gate first failed for the right reason: pg_restore
reported errors but exited 0, leaving a half-restored database. It now restores
in sections with `--exit-on-error`: pre-data, then `pg_trgm` (a schema-scoped
dump does not carry extensions), then data and post-data.

Two real harness bugs were found by wiring the new tests into `verify`:
`npm run` inherited the loop's here-string and consumed the remaining test
names, so only the first test ran while the gate still printed “passed”; the
list is now read into an array and npm runs with stdin from `/dev/null`.
`cleanup` ended in `[[ -n "$DUMP_TMP" ]]`, so under `set -e` the seeded path
exited 1 after a successful smoke; it now returns explicitly.

Two portability bugs were found by running the backup in a Linux container and
verifying it on the Windows host: sha256 sidecars recorded the container's
absolute path (now relative), and the key file written by Windows openssl ended
in CRLF while Git Bash and Linux bash disagreed on stripping it from `$(cat)`,
so the same archive produced different HMACs (the shared helper now strips CR/LF
from the key). Any archive made before this change must be re-made or verified
with its original recipe.

A backup exists in `backend/backups`, so a plain `run.sh verify` needs
`BACKUP_ENCRYPTION_KEY_FILE`; without it the gate fails closed instead of
silently testing a seeded database. A clean CI checkout has no backups and
prints `SNAPSHOT=seeded`. The disposable container and the decrypted dump are
removed on both success and failure; the developer and production databases are
never touched.

The first audit found two confirmed false negatives and two governance
bypasses, all fixed and covered by fixtures: the regex comment stripper let a
`'-- x'` literal hide a following `DROP TABLE` (replaced with a small lexer),
`TRUNCATE` and `ADD COLUMN ... NOT NULL` had no rule, and the allowlist matched
only the migration name, so SQL edited after approval still passed (each row
now records the migration sha256, and a mismatch fails). `--write-baseline` is
additive-only and refuses to change or drop an existing entry without
`--force`. A second audit found that the rules were case-sensitive (lowercase
DDL passed) and that a quoted identifier named `"TRUNCATE"` was a false
positive; matching is now case-insensitive, quoted identifiers are ignored, and
both directions are covered by fixtures. A third audit added `DROP SCHEMA`, `DROP OWNED` and fail-closed `DO` rules (a PL/pgSQL block can drop a table the smoke never reads), made the `ADD COLUMN ... NOT NULL` check per clause, and normalised a relative `BACKUP_DIR`/`BACKUP_FILE` before `cd`. The zero-`User` restore proof was made to fail once with an empty migrated backup (`restored backup has 0 User rows; an empty database is not a restore proof`). The restore gate now also fails a `SNAPSHOT=backup` run with zero
`User` rows, removes only a container it started, and deploys a probe migration
from a temporary copy of `prisma/`, so it proves a pending migration runs
against the restored data instead of only re-running no-ops.

### Phase 4 notes

The rehearsal had to be run inside containers rather than on the host: the
host has no `pg_restore`/`psql`, and `postgres:16-alpine` (the production
database image) has no `openssl`. The restore job therefore uses the Debian
`postgres:16` image, while the database being restored into stays
`postgres:16-alpine` like production. The first run reported `restore=0s`,
which is useless as RTO evidence, so timing is now measured in milliseconds
and printed as both `RESTORE_MS` and `RESTORE_SECONDS`; the observed restore
section time is ~515–540 ms for this dataset, with decryption ~16–18 ms.

The API image is pinned by the ID recorded in `.ci/image-ids.txt`, not by a
mutable tag, and the rehearsal asserts the image healthcheck is `/api/ready`
before starting it. It also asserts a non-empty `User` table and that the
restored manifest equals the manifest written from the same PostgreSQL
snapshot at backup time. Uploads are verified and extracted (the current
backup has 0 upload files, which is reported, not hidden).

Restored-member login needs credentials supplied at drill time: the seeded
demo users intentionally have no password, so the default path creates two
disposable accounts and reports `login=disposable`. A run with a wrong
restored email/password exits 401 and still tears the stack down, so the
branch fails closed; a successful restored login must be exercised during the
Staging clean-host drill with real credentials. That drill is still the only
place RTO/RPO are measured; this rehearsal proves artifact self-sufficiency,
not host loss.

Key rotation is decrypt-only for the previous key: `backup_resolve_key` tries
current then previous, all artifacts in one backup must resolve to the same
key, and a pre-rotation archive fails once the previous key is removed. The
integration run used a new primary key with the old key as previous for both
the rehearsal and the migration gate; removing the previous key made both
fail before decryption. New backups never read the previous key, and
`test-key-rotation.sh` guards that invariant as well as the 35-day window.

Post-audit hardening: `database_url_for_pg` now keeps `sslmode` (and other
libpq parameters) while dropping Prisma-only query parameters, so a managed
database cannot silently fall back to a plaintext connection. A failed
offsite upload after a verified local artifact keeps that local copy instead
of running the partial-cleanup path, and the daily freshness check requires
the complete artifact set (checksum, HMAC, manifest and uploads sidecars), not
just the `.dump.enc`. `test:dr` now fails on an unreadable key path and prints
`RESULT=SKIP` when it did not rehearse instead of claiming PASS; its output is
honest even though the wrapper still exits 0 for a clean CI checkout. The
runbook no longer queries the nonexistent `Session.ip`: member IPs are not
stored, while moderator sessions and auth events do carry one. Re-checked with
`npm run test:backup` (36/36), `npm run test:dr` (restore 536 ms); a custom-uploads rehearsal reported UPLOAD_FILES=3 and the full
five-gate `run.sh verify` (exit 0).

Completion snapshot: `snapshots/tillsamanas-20261204T204142Z.tar.gz` (5.8 MB, 516 entries; taken after the post-audit fixes).

The heartbeat is sent only from the success path of `backup-db.sh`,
`run-monthly-drill.sh` and `check-restore-drill.sh`; a static test asserts the
call stays after each success marker so a refactor cannot make a failed job
look alive. The offline tests use a local HTTP server and a closed port, so
they never depend on a real dead-man's-switch service.

`INCIDENT_RESPONSE.md` covers member takeover, moderator compromise, secret
leaks (including `MODERATOR_MFA_KEY`), backup-key exposure and GDPR 72h. It
uses the real endpoints and tables (`/auth/logout-all`, moderator session
revoke routes, `ModerationAction`, `ModeratorAuthEvent`, evidence-view audit)
and includes the 35-day rotation procedure and a tabletop agenda. The first
tabletop with the named safety owner is a human exercise and has not been
held by this change; it remains required before v0.1.

Limits: the host is not clean (Docker, source tree and image cache already
exist), the DR stack has no Redis/web/LB/TLS, the current uploads archive is
empty, and the external heartbeat service plus the clean-host drill belong to
Staging day. No Git state was created.

### Phase 5 notes

`retention.ts` runs from `startOpsMonitor()` once per day per process under a
transaction-scoped advisory lock. Predicates are strict `<`; a row exactly at
the cutoff survives. `lastRunAt` is updated only after a run acquires the lock
and completes, so a lock-skipped or failed replica retries on the next tick.
`EmailComplaint` remains owned by `pruneOldComplaints()`; the suite seeds an old
complaint, proves retention leaves it, then proves the existing prune deletes
it. `Report.evidence`, `ModerationAction`, `EmailSuppression`,
`ModeratorAuthEvent` and PENDING/SENDING outbox rows stay outside the worker.
The five new indexes (`Session.revokedAt`, `AuthToken.usedAt`, two on
`Notification`, `EmailOutbox(status, createdAt)`) came through the phase-3 gate
and `migrate diff` reported no drift on the restored backup.

The shipped default is dry-run: `RETENTION_DRY_RUN` unset (or `1`) counts only.
Production must set `RETENTION_DRY_RUN=0` to enable the daily delete. The manual
`npm run retention -- --apply` is explicit and exits 2 if another replica holds
the lock. The first real run should be reviewed in Staging with
`npm run retention`; a backup restore rehydrates pruned rows until the next
successful scheduled run.

Negative control: changing the session predicate from `lt` to `lte` made the
suite fail at the dry-run count (`exit 1`); the file was restored and the
full 58/58 run repeated. The final suite also pins explicit
`RETENTION_DRY_RUN=0`, the `SENT`-without-`sentAt` exact boundary, and a forced
database failure that rolls back without marking the daily interval; the next
tick retries. A no-lock `cli.ts --apply` also exits 0 and deletes an eligible
row; the lock-held path remains exit 2. The no-override `--report` worker
also applies from env=0 and keeps the exact cutoff row. The acceptance suite uses a disposable
`tillsamanas_retention_test` database on 127.0.0.1:55634 and removes its
container on success/failure. The developer's `.env` database was not migrated;
the new migration was applied only to disposable and restored databases.

Limits: one transaction per run (120s timeout) on a small dataset; a much
larger deployment needs partitioning/batched deletes. FAILED outbox rows have
no per-row hold field; the 5-attempt ops alert is the triage trigger and 180
days is the outer bound. `RETENTION_DRY_RUN=1` is the hold switch. The clean-host
and real RTO/RPO measurements remain Staging-day work.

Completion snapshot: `snapshots/tillsamanas-20261204T234500Z.tar.gz`.

### Phase 6 notes

`correlation.ts` runs before the body parser and routing. It accepts an
inbound `x-request-id` only when it matches `^[A-Za-z0-9._-]{8,64}$`, otherwise
it generates a UUID v4, echoes the value in the response and on CORS
(`Access-Control-Expose-Headers`), and writes one end-of-request log line. The
route in that line is the Express template, so a UUID path never becomes a log
field; the query string is deliberately absent because reset and unsubscribe
links carry signed tokens. Express restores `req.baseUrl` when a router unwinds,
which can happen before the async `finish` listener; `routeLabel` rebuilds the
mount prefix from the template's segment count and `req.path` (which has no
query), so mounted routes keep `/api/v1/...` without ever using a parameter
value. The 4xx branch of the error middleware uses the same label, not
`originalUrl`; a synthetic `/reset-password?token=...` assertion would fail if
the token or `?` reached the log. Zod validation answers directly and logs
nothing.

`metrics.ts` keeps cumulative counters and a histogram labelled only by method
and templated route. Buckets are `0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10` seconds
plus `+Inf`; boundaries are inclusive, and an unmatched URL is one `unmatched`
series. `metricsReport.ts` probes PostgreSQL with a real `SELECT 1` under a
1.5s deadline and Redis under 0.5s. Both the probe and the eight-query snapshot
are single-flight, so a slow table cannot queue another snapshot on every
scrape; after 30s an unresolved query is treated as stale and exactly one fresh
attempt is allowed, which bounds a half-open connection instead of pinning
`db_up 0` forever. A failed probe still returns 200 with `tillsamanas_db_up 0`
and omits DB-derived gauges instead of serving stale values or turning a
database incident into a monitoring blackout. `/api/ready` keeps its
fail-closed 503 meaning; the two endpoints disagree on purpose.

`opsMonitor` now alerts on an interval 5xx rate (5% with at least 50 requests,
or an absolute burst of 10) and interval p95 latency (2s with at least 50
observations). API reliability and safety/email use separate 15-minute
cooldowns, so a 5xx page cannot suppress an urgent-report page five minutes
later. A pure `planAlerts` gate is tested in both directions (an active API
cooldown does not suppress safety, and an active safety cooldown does not
suppress API); a future edit that wires one timestamp into both branches would
fail. Interval latency is the difference between two cumulative histogram
snapshots, so a slow start does not inflate the first tick. The pure policy
functions, bucket math and deltas are pinned by the suite.

The monitor shares the bounded single-flight snapshot with the scrape endpoint.
A tick has a `running` guard, so a stalled tick cannot be joined by another
every five minutes, and a snapshot that does not answer within 2s becomes an
API issue instead of hanging the tick; the 5xx/latency/Redis checks still run
while database-derived safety checks are skipped for that tick. Maintenance
(complaint/moderator prunes and retention) starts only after both alert
categories are sent, runs behind its own guard, and isolates each job, so a
failed or slow delete cannot suppress an urgent page. The CI backend job runs
`npm run test:metrics` after the build, so the 100-check gate is not local-only.

The browser SDK is `@sentry/nextjs` but stays optional: an empty
`NEXT_PUBLIC_SENTRY_DSN` returns before the dynamic import, so no Sentry SDK
chunk is fetched and no ingest request is made (the small telemetry chunk that
contains the guard is still served, but not the SDK). A DSN initialises error tracking
with `tracesSampleRate: 0`, reports only LCP over 2500ms, INP over 200ms or CLS
over 0.1, and applies the same scrub policy as the server: query/body/cookies/
headers/user/breadcrumbs/extra/contexts are removed, free-text messages are
deleted, and exception values are redacted while tags and filenames survive.
The one exception is the fixed `web-vital-budget-exceeded` message, which is the
event identity; the vitals event tags only the metric name, never the unique
per-measurement id, so tag cardinality stays bounded. The CSP adds
only the exact DSN origin to `connect-src`; `script-src` stays `'self'`. The
DSN is wired through the web Docker build args and runtime env because the CSP
is evaluated when the standalone server starts.

Negative controls: changing the bucket comparison from `<=` to `<` failed the
boundary assertion (exit 1), and hardcoding `tillsamanas_db_up 1` failed the
outage assertion (exit 1), and disabling the 5xx counter failed the real-failure
assertion (exit 1); every file was restored and the full 100/100 run repeated. The suite also pauses PostgreSQL before killing it: the bounded probe
returns in 1517ms instead of hanging, recovers after unpause, and only one
probe may be outstanding so a stuck query is not re-queued on every scrape.
While the database is dead, a request to `/api/v1/events/:id` returns 500 with
the correlation header, the body does not contain Prisma/P1001 text, and
`tillsamanas_http_5xx_total` increments. The suite starts the real app on a loopback port on a disposable
`tillsamanas_metrics_test` database (127.0.0.1:55635) and removes its container
on success or failure. The developer's `.env` database was not touched.

The browser scrub policy is a pure module (`website/lib/sentryScrub.ts`) so it
can be exercised without the SDK or a browser: `npm run test:sentry` runs 20
checks covering breadcrumbs, extra, contexts, free-text messages, exception
values and stack-frame context, while tags, the fixed vitals message and the
frame filename survive. `test:metrics` invokes the same script with the backend
`tsx`, so the seven-gate verify covers web scrub drift too.

Limits: counters and histograms are process-local and reset on restart; the
in-process monitor sees only its own replica, so fleet-wide rate/p95 rules
belong in the scrape layer (`docs/OBSERVABILITY.md` has PromQL and alert
examples). There is no distributed tracing or log shipping, and the live
browser-to-Sentry path is unproven without a real DSN/project; the no-DSN path
was checked against the production server (no Sentry SDK/ingest markers in the
CSP, HTML or loaded chunks). The clean-host and real RTO/RPO measurements remain Staging-day work.

Completion snapshot: `snapshots/tillsamanas-20261205T130000Z-phase6.tar.gz`.

### Phase 7 notes

The identity work uses two additive migrations: the three new tables
(`KnownDevice`, `EmailChangeRequest`, `SecurityEvent`) and a `createdAt` index
for the global audit-retention sweep. No existing row or endpoint contract
changed. Registration seeds its device silently. A successful login hashes
`x-device-id` when it matches `[A-Za-z0-9._-]{8,128}` and falls back to the
user-agent, then stores only a per-user SHA-256 digest. The first unknown
device, or a row outside the retention window, enqueues one
`security_new_device` row;
the five-minute maintenance sweep also deletes the old rows.

`change-password` checks the current bcrypt hash and updates the password plus
revokes every other active session in one transaction. The calling session is
kept on purpose so the access and refresh tokens that made the request keep
working; every other access/refresh token is immediately 401. Member session
routes live under `/users/me/sessions`, while the moderator routes stay under
`/moderation/auth/sessions`; the e2e member/no-auth and moderator-MFA checks
prove neither router shadows the other.

Email change is two-sided and requires the current password. The old and new
addresses receive separate 32-byte tokens (only SHA-256 hashes stored), each side
is a conditional single-use update, and the `User.email` swap plus full session
revoke happen only after both sides confirm and the account still has `oldEmail`.
The public confirmation link normally has no access token, so every session is
revoked; the member signs in again with the new address. Addresses owned by
another member and concurrent `newEmail` races both return the same generic 200
with no mail (for the owned case) and never reveal the other account. The link
lives one hour; expired requests are pruned under the retention policy. A notice is
queued to the old address after the swap. The final claim is a conditional
`deleteMany`, so a concurrent confirmation or password reset yields a clean 400
instead of an uncaught P2025.

Rate limiting is per member (10/hour) on password and email-change starts; the
public confirmation uses the auth limiter. `SecurityEvent` is append-only and
kept for the retention window by the same post-alert maintenance pass as the device sweep.

Negative controls (each failed the intended assertion with exit 1 and was then
restored; the four original controls were rerun at 80/80 before this phase's
later additions, the four newer controls were rerun against the then-current
suite, and the three lifecycle controls were applied to the 128-check suite and
failed at checks 105, 113, and 124 respectively; the restored suite then passed
128/128 + 3 limiter checks):

- rewiring password change to revoke the current session too failed the
  `revokedOtherSessions === 2` assertion (got 3);
- treating one confirmed email side as complete failed the pending assertion;
- dropping `userId` from the session-revoke predicate failed the foreign-session
  404 assertion (got 200);
- disabling the new-device alert failed the `security_new_device` outbox wait;
- lowercasing the stored old address failed the exact-address request assertion
  (got the lowercased legacy address);
- keeping pending links after password change failed the old-link confirmation
  (got 200 instead of 400);
- setting the security limiter to 100/hour failed the 11th-request assertion
  (got 400 instead of 429);
- making the email-change prune a no-op failed the exact sweep count (got 0);
- keeping pending links after password reset failed the reset-link assertion
  (got 200 instead of 400);
- disabling the taken-address P2002 branch returned 500 instead of the documented
  clean 400 conflict;
- reverting the final claim to non-idempotent `delete` returned 500 instead of
  the clean 400 race result.

Limits: `x-device-id` is client-supplied and only a notification hint; member
WebAuthn/step-up is not claimed in v0.1. The real inbox/DNS gate remains the
Staging day; this phase proves durable outbox rows, links and one-time semantics
with `MAIL_TRANSPORT=file`. Timing is not equalized between the owned-address and
created-request paths. Audit retention is a database bound, not an external SIEM.

Completion snapshot: `snapshots/tillsamanas-20261205T150000Z-phase7.tar.gz`.

### Phase 8 notes

`GET /api/openapi.json` returns the same imported `swaggerDocument` object that
`/api/docs` uses; the contract probe starts the real Express app on an ephemeral
loopback port, checks HTTP 200, `application/json` and deep equality, then closes
it before the checker reads its JSON protocol from stdout. The probe also walks
the mounted Express router stack recursively, parses each router mount prefix,
normalizes `:param` and `:param(regex)` templates to `{param}`, and compares the
result with the documented paths. The generated `docs/openapi.snapshot.json`
locks 10 paths / 14 operations, not every route; `docs/openapi-coverage.json`
makes the remaining gap visible: 87 mounted v1 operations, 73 not documented,
and 0 documented operations without a mount. A future route addition changes the
coverage file and therefore fails `contract:check` until the snapshot and report
are deliberately refreshed.

The diff is path/method/operation-aware. It rejects a removed path or method, a
removed required field, a removed property, an items change, a schema type
change, a removed response code or response content type, removed request
bodies/parameters, newly required fields/parameters/request bodies, and changed
enum/format/nullable/additionalProperties/composition branches. Additions that
are not newly required are safe. A breaking finding is allowed only by a matching
entry in `docs/openapi-allowlist.json` with a reason of at least 10 characters
and a real future `YYYY-MM-DD` date; malformed, impossible and expired entries
fail even when unused. No
entries are approved in the committed allowlist. The synthetic fixture is part of `contract:check` (and remains runnable alone as
`contract:fixture`): it removes a path, HTTP method, parameter, request body and
content type, required/property/items fields, types/format/nullability/enums/
composition branches, a response code and response content types, and must
report `BREAKING_FIXTURE=REJECTED` with 24 findings across all 19 expected
classes; the same gate also proves a literal, reasoned allowlist can
match schema-level findings and reports `ALLOWLIST_FIXTURE=MATCH`.

Negative controls: adding `/auth/legacy-fixture` to the stored snapshot made
`contract:check` exit 1 at `CONTRACT_BREAKING {"kind":"path-removed",...}`; an
expired allowlist made it exit 1 at `allowlist entry 0 expired`; a future
reasoned allowlist matching that finding made the same check exit 0 with
`findings=1 allowed=1`; and adding `legacyField` to the stored required list made
it exit 1 at `required-removed` with the finding carrying path/method/pointer,
then a future allowlist entry with that path/method/field allowed exactly one;
removing `email` from the stored required list produced `required-added` and a
matching future entry allowed one; and `expires: 2027-02-30` failed as an invalid
calendar date. All files were byte-restored. The final green
check is `CONTRACT_SNAPSHOT=MATCH paths=10 findings=0 allowed=0` and
`CONTRACT_COVERAGE documented=14 v1Routes=87 mountedNotDocumented=73
documentedNotMounted=0`.

Limits: the OpenAPI document is manual, so 73 mounted operations remain outside
it; this phase exposes that gap rather than claiming full coverage. Deprecation
is a 90-day release-note policy, but `Deprecation`/`Sunset` response headers are
not emitted yet. WebSocket frames are outside OpenAPI and remain documented in
`README.md`. The check validates contract shape, not runtime behavior; runtime
behavior remains covered by the existing e2e/security/mail/DR gates.

Start snapshot: `snapshots/tillsamanas-20261205T151800Z-pre-phase8.tar.gz`.
Completion snapshot: `snapshots/tillsamanas-20261205T160000Z-phase8.tar.gz` (561 entries including `backend/docs/EXECUTION_MAP.md`, frozen artifact revision 74; zero `.env*`, key material and `.git`). The 605 ms DR value is the observed value of the named nine-gate verify run recorded in the Phase 8 row; `.ci` output is intentionally excluded from snapshots, so this row and the map table are the archived record of that run. The verify command was executed after the code/artifact freeze; the later map/log/README edits transcribe its observed output and do not change the tested tree. Artifact parity check (executed 2026-12-05): live artifact body 28532 chars; 58 fb-suggestion metadata lines removed; the separator blank line remains part of the exported body; normalized export 22942 chars; cmp exit 0; normalized/export SHA-256 1bda7693c8d9f9d54d7da1666abf8ed7230a943f34fd03feadaa92e104683b53; no tab marker.

### Phase 9 notes

The deliverability work keeps `EmailSuppression` as the one-row-per-address state
and adds `EmailBounce` as an append-only event log for the 24-hour rate. The
additive migration `20261220100000_email_bounce_events` creates the table, a
unique `providerEventId`, a `createdAt` index and backfills existing bounce
suppression rows once. A webhook retry with the same provider event id is
P2002-deduplicated; a provider that sends no event id is necessarily counted as
a new event per delivery. Account erasure deletes bounce events for the member's
**current** address in the same transaction; old-address events age out under
the retention policy and are called out in the runbook and retention doc.

The canary is an ordinary outbox row (`kind=canary`) with the UTC date as its
dedupe key, so every replica and every retry converges on one row per day. The
six-hour check catches a process that was down at midnight. Health is a pure
policy over the newest canary row: `disabled` for a deliberate worker-off drill
or outside production, `failed` when the newest row failed, `pending` only for a
queue row younger than 30 minutes **and** a last success still inside the age
window, `missing` when no canary was ever accepted (or an old pending row has no
success), `stale` after `MAIL_CANARY_MAX_AGE_HOURS` even if a fresh row is
pending, `stuck` for an old pending row with a recent success, otherwise
`healthy`. The alert path uses the same `canaryEnabled()` decision as the
scheduler, so worker-off cannot page. The first
failure, a reason change, or six hours of persistence sends the alert; a recovery
resets the edge. The metrics endpoint exposes
the age of the newest accepted canary and uses `-1` when it has never sent.

Bounce and complaint use the same trailing 24-hour denominator: `SENT` outbox
rows in that window. A rate is not evaluated below 100 sends. The default bounce
threshold is 2%; alerting is on a rising event count with a six-hour re-alert.
Both logs prune on the retention schedule, and the existing complaint-rate test remains in the
same suite. The immediate outbox kick and the scheduler remain unchanged; the
new enqueue result only reports whether the dedupe key inserted a row.

`test:mail` is now self-contained because `run.sh verify` executes npm scripts
on the host. It starts its own disposable PostgreSQL on 55636, applies all
migrations, starts the API on 55637 with `MAIL_TRANSPORT=file`, runs the 16
checks, then verifies both the container and the API process are gone. The
canary tests exercise real alert delivery against an HTTP sink, not a mock of
`alertOps`. The GitHub Actions mail step no longer starts a second API before
calling `npm run test:mail`.

Limits: no real provider, DNS, inbox or external paging channel is exercised
here; `MAIL_CANARY_TO` is required in production but the fixture address is not
proven deliverable. Those remain Staging-day acceptance items. The migration
gate warns about the new table's non-concurrent indexes like the other additive
migrations; the gate treats that as a warning, not a false pass. The full
ten-gate `verify` was run after the code/workflow freeze and before the map/log
edits; the map and log transcribe its observed output. Start snapshot:
`snapshots/tillsamanas-20261205T-phase9-start.tar.gz`. Completion snapshot:
`snapshots/tillsamanas-20261205T181500Z-phase9.tar.gz` (including the frozen
artifact revision 96 and these notes and the v0.1 checklist; 564 entries, 435
archived files compared with the working tree and 0 differences; zero `.env*`,
key material and `.git`).

## P0.1 — preflight (2026-12-05; historical)

**PASS (P0.1 only; the full ten-gate verify was not rerun after this code change).**
`backend/scripts/ci/run.sh` now captures `INVOKE_DIR` before its `cd`, resolves a
relative `BACKUP_DIR`/`BACKUP_FILE` there, defaults to the absolute
`$BACKEND_DIR/backups`, exports both paths to the migration gate, and runs a
preflight before `down`, `build` and `verify`. The preflight checks a non-empty,
readable `BACKUP_ENCRYPTION_KEY_FILE`, the newest non-empty `*.dump.enc` plus its
`.sha256` and `.hmac` sidecars, at least 2048MB free (`PREFLIGHT_MIN_FREE_MB`),
and all five ports: `POSTGRES_PORT`/`REDIS_PORT`/`BACKEND_PORT`/`WEB_PORT` from
`.env.ci` and `MIGRATION_GATE_PORT` parsed from `migrate-from-snapshot.sh`
(4217). The port probe checks `127.0.0.1` and `::1`, then attempts the wildcard
binds `0.0.0.0`/`::` Docker will use, so an IPv6-only or non-loopback listener
is not treated as free. `cmd_down` allows only ports owned by this CI Compose project before its
`down -v`, then asserts zero CI containers/volumes; `build`/`verify` are strict.
A dedicated `preflight` subcommand makes the gate testable. `CI_FULL=0`/
`CI_SKIP_VERIFY=1` skips the key/backup assets for the documented no-verify
smoke but still checks disk and ports; a full `all` forces
`PREFLIGHT_SKIP_ASSETS=0`, so an inherited skip cannot bypass the assets before
build; `verify` and the standalone `preflight` force the asset checks back on.

Files: `backend/scripts/ci/{run.sh,README.md,test-preflight.sh}`; map/log/README and the archive.

Evidence (all with a disposable readable key; no real backup key was copied):

- `CI_LOG=0 BACKUP_ENCRYPTION_KEY_FILE=<temp-key> bash backend/scripts/ci/run.sh preflight`
  → exit 0; printed the readable key, backup with sidecars, disk
  `736419784KB >= 2048MB`, and all five ports free. The same run with
  `BACKUP_DIR=backend/backups` from the repo root printed the absolute
  `/d/projects/kiBakiSwed/backend/backups`, proving `INVOKE_DIR` resolution.
- `bash backend/scripts/ci/test-preflight.sh` re-ran the durable matrix on the
  current code:   `SUMMARY cases=16 pass=16 fail=0` (ports read from `.env.ci` and the
  `MIGRATION_GATE_PORT` override/default, not hardcoded). A second run with
  `MIGRATION_GATE_PORT=4317 bash backend/scripts/ci/test-preflight.sh` also
  printed `cases=16 pass=16 fail=0`, proving the override path. A third run with
  hostile ambient `PREFLIGHT_SKIP_ASSETS=1 BACKUP_DIR=/nonexistent
  PREFLIGHT_MIN_FREE_MB=1` also printed `cases=16 pass=16 fail=0` and created no
  CI image or `.ci/image-ids.txt`; the test clears those ambient variables,
  forces asset checks on for every negative/positive, and restores/removes build
  artifacts in its trap. The audit-created `tillsamanas-ci-{backend,migrate,web}`
  images and `.ci/image-ids.txt` were removed afterward. The 15 negatives cover
  missing key; missing backup; zero-byte backup; nonexistent `BACKUP_DIR`;
  `BACKUP_DIR` pointing at a regular file; low disk forced with
  `PREFLIGHT_MIN_FREE_MB=999999999`; each of the five ports occupied in turn by
  a foreign IPv4 listener (`POSTGRES_PORT=55434`, `REDIS_PORT=56381`,
  `BACKEND_PORT=4100`, `WEB_PORT=3444`, `MIGRATION_GATE_PORT=4217`); an
  IPv6-only `[::1]:4217` listener; and missing key for `down`, `build`, and a
  full `all` with `CI_FULL=1 PREFLIGHT_SKIP_ASSETS=1`. Every negative exited 1
  before any build/teardown. The positive case exited 0 and asserted the
  absolute `BACKUP_DIR=/d/projects/kiBakiSwed/backend/backups` plus all five
  `*=… is free` lines. The IPv6-only case specifically reproduced the audit gap
  on `MIGRATION_GATE_PORT=4217`; the old probe reported it free, the
  address-family-aware probe now fails closed.
- The historical manual matrix printed `pass=12 fail=0` (11 negatives + 1
  positive); `test-preflight.sh` keeps that coverage and adds the IPv6-only
  listener and the three missing-key operation guards.
- Integration: `run.sh build` and `run.sh down` with no key exited 1 at the
  preflight; `run.sh verify` with `PREFLIGHT_SKIP_ASSETS=1` and no key also
  exited 1 (verify cannot bypass the asset checks);
  `PREFLIGHT_SKIP_ASSETS=1 bash backend/scripts/ci/run.sh down` exited 0 on an
  empty stack, preserving the no-verify path. With a real CI postgres holding
  `55434`, `down` logged that the port was owned by `tillsamanas-ci`, removed it,
  and printed `teardown verified: no CI containers or volumes`.
  `CI_FULL=1 PREFLIGHT_SKIP_ASSETS=1` with no key exited 1 before build
  (`BACKUP_ENCRYPTION_KEY_FILE is not set`), so a full `all` cannot inherit the
  skip; an empty HMAC sidecar also failed closed.
- `bash -n backend/scripts/ci/run.sh` exit 0. No full `verify` or product gate
  was run after the code change; that is P0.4. The ten-gate result above remains
  the pre-P0.1 evidence.

Snapshot (historical; superseded and deleted when P0.2 was frozen): the prior
564-entry/435-file archive was rebuilt from the then-current tree as
`snapshots/tillsamanas-20261205T211500Z-p01-preflight.tar.gz`; frozen artifact
revision 106, body 21605 bytes (UTF-8), Content-SHA256
`b9674a22acd58eeb135563608b6015737b8b64d3b06705e41ec4408d12344519`; 566
entries, 437 archived files were compared with the then-working tree with 0
differences; zero `.env*`, key material, `.git` and `backend/.ci`. That archive
contained `backend/scripts/ci/test-preflight.sh`,
`scripts/check-snapshot-freeze.mjs` and the address-family-aware probe; it is
no longer present. The current archive is the P0.2 witness listed below.

### Freeze/plan closeout (2026-12-05)

The map body was rewritten so the completed preflight work appears only in the
history section and the remaining work is one ordered plan: P1.1 → P1.2
→ P2.1 → P2.2 → P0.4 → P0.3 (P0.2 is closed). Each item now has an explicit goal, lean
best-practice method, dependency and `Done when` acceptance condition; the
archive table and LF export format are unchanged. The new
`scripts/check-snapshot-freeze.mjs` re-derives the single archive's entry/file
counts, byte-for-byte tree parity, map revision/body hash and the claims in the
map, this Log and `snapshots/README.md`.

Commands and observed results at P0.1 closeout (archive since deleted):

- `bash backend/scripts/ci/test-preflight.sh` → `SUMMARY cases=16 pass=16 fail=0`.
- `node scripts/check-snapshot-freeze.mjs` → `PARITY OK archive=snapshots/tillsamanas-20261205T211500Z-p01-preflight.tar.gz entries=566 files=437 revision=106 body=21605 hash=b9674a22acd58eeb135563608b6015737b8b64d3b06705e41ec4408d12344519`.
- Temporary mutation of `566 entries / 437 files` to `565 entries / 436 files`
  made the checker exit 1 (`PARITY FAIL: content differs: backend/docs/EXECUTION_MAP.md`);
  the map was restored byte-for-byte and the checker returned `PARITY OK`.
- `rm -f snapshots/tillsamanas-20261205T211500Z-p01-preflight.tar.gz` then
  `SNAPSHOT_FORCE=1 SNAPSHOT_NAME=tillsamanas-20261205T211500Z-p01-preflight.tar.gz bash scripts/local-snapshot.sh`
  built the single archive: `entries: 566`.
- No full ten-gate `verify`, product gate, commit or push was run; P0.4 remains open.

## P0.2 — self-proving witness (2026-12-05)

**PASS (P0.2 only; no product gate or full verify was run at capture time).** The witness is a
single manifest plus two sanitized payloads, not a fourth prose document. A
later full ten-gate `all` validation is recorded separately below.

- Contract-first: before any manifest existed, `node scripts/test-p02-evidence.mjs`
  exited 1 and printed 9 failures (missing witness, missing mutations); that
  output is in `.ci/logs/p02-contract-fail.log`. The contract is enforced by
  verifier checks in `scripts/p02-evidence.mjs`: absent `manifest.json`,
  `tree.sha256`, a changed tree/file hash, a mismatched summary, a changed
  `log.tail` or a bad sidecar all fail closed.
- `TREE_SHA256=a8c25ab920b21ac042578c118d85d604ec4c4a3d89a7d6960718174668f4f207`
  over **439** source files. Algorithm: byte-sorted POSIX relative paths, each
  file's SHA-256, then SHA-256 of the NUL-separated `path\0hash\0` stream. The
  tree deliberately excludes `backend/docs/EXECUTION_LOG.md` (it records this
  digest; the manifest pins its sha256 instead) and `evidence/` (the witness
  outputs); generated/build/secret/log inputs use the snapshot exclusions. No
  product code changed; only the freeze checker was hardened in the P0.2 follow-up.
- `evidence/p0.2/manifest.json` is the sole owner of the tree and payload
  hashes. `verify-summary.json` repeats `TREE_SHA256` for the reader;
  `log.tail` is the sanitized, LF-normalized 13-line tail; `SHA256SUMS` is the
  standard sidecar for the manifest and both payloads. Log paths are folded to
  `<repo>`/`<tmp>`, assigned secrets and credential-bearing database URLs are
  redacted, and a post-redaction secret scan refuses to write a payload that
  still matches. Two captures from the same source log are byte-identical.
- Positive and negative evidence: `node scripts/p02-evidence.mjs verify` →
  `WITNESS OK`; `node scripts/test-p02-evidence.mjs` → 11/11 with explicit
  missing-TREE, tampered-tree, tampered-file, summary-mismatch, log.tail and
  sidecar cases; `cd evidence/p0.2 && sha256sum -c SHA256SUMS` → three `OK`
  lines. The archived copy is checked by `scripts/check-snapshot-freeze.mjs`,
  including the archived `log.tail` hash against the manifest.
- The current archive is
  `snapshots/tillsamanas-20261205T224500Z-p02-witness.tar.gz`: revision 117,
  body 25478 bytes (UTF-8), Content-SHA256
  `c9dbae81213200411a4f7d9d4c90c4f66054068847737e6b2df6a998682ff2db`,
  575 entries / 444 archived files, zero byte differences, zero
  `.env*`/key/`.git`/`.ci`, and the witness files are visible in `tar -tzf`.
  The prior P0.1 archive was deleted, not reused. Full ten-gate verify remains
  P0.4; this section records only the P0.2 checks.

Commands and observed results:

- `node scripts/test-p02-evidence.mjs` → `P0.2-EVIDENCE SUMMARY cases=11 pass=11 fail=0 RESULT=PASS`;
  `PASS [9] tampered TREE_SHA256 exits 1 through the CLI` is the process-level
  exit-1 control. The pre-manifest contract run had `contract_test_exit=1`
  with `RESULT=FAIL` (recorded in `.ci/logs/p02-contract-fail.log`).
- `node scripts/p02-evidence.mjs verify` → `WITNESS OK tree=a8c25ab920b21ac042578c118d85d604ec4c4a3d89a7d6960718174668f4f207 files=439`.
  Manifest and tail hashes stay in the manifest/sidecar rather than being
  repeated in this Log.
- `cd evidence/p0.2 && sha256sum -c SHA256SUMS` → `manifest.json: OK`,
  `verify-summary.json: OK`, `log.tail: OK`; exit 0.
- `tar -tzf snapshots/tillsamanas-20261205T224500Z-p02-witness.tar.gz | grep '^./evidence/p0.2/'`
  → manifest, summary, log.tail and SHA256SUMS are present.
- `node scripts/check-snapshot-freeze.mjs` → `PARITY OK ... revision=117
  body=25478 ... tree=a8c25ab9...` after the map rewrite (entries/files and the
  archived `log.tail` hash are re-derived from the rebuilt tarball and compared
  with the manifest).

- Checker hardening: `scripts/check-snapshot-freeze.mjs` now checks every
  current P0.2 `WITNESS OK tree=…` row against the manifest before archive
  comparison, while a row explicitly labeled `historical` is allowed. A
  synthetic labeled historical wrong row passed; a synthetic unlabeled wrong
  current row and an only-historical section both exited 1; a real temporary
  wrong current row exited 1 and the Log was restored byte-for-byte before
  `PARITY OK`.

### Map rewrite and re-freeze (2026-12-05)

The map was rewritten from an open-work list into a short completed record for
P0.1/P0.2 plus a six-item best-practice plan. At that time each remaining item
(P1.1, P1.2, P2.1, P2.2, P0.4, P0.3) named its goal/output, executable steps,
observable acceptance, positive test, negative control, guardrails/risks,
dependencies and ordering rationale; P1.2 is now closed, so at that point the
map had five remaining items. P1.1 is closed in the P1.1 section below, leaving
four. The map body is **25478 bytes**, frozen artifact revision
**117**, Content-SHA256
`c9dbae81213200411a4f7d9d4c90c4f66054068847737e6b2df6a998682ff2db`.
The new whole-tree digest is
`a8c25ab920b21ac042578c118d85d604ec4c4a3d89a7d6960718174668f4f207`
over **439** files. The witness was re-captured from the same 11/11 test log and
the single P0.2 archive was rebuilt. Observed parity:
`PARITY OK archive=snapshots/tillsamanas-20261205T224500Z-p02-witness.tar.gz entries=575 files=444 revision=117 body=25478 hash=c9dbae81213200411a4f7d9d4c90c4f66054068847737e6b2df6a998682ff2db tree=a8c25ab920b21ac042578c118d85d604ec4c4a3d89a7d6960718174668f4f207 tail=73df7383101d16c958625dd4d1aca19977f65457c9b2561d587ae47eed43606f`.
The archive remains 575 entries / 444 files and the tail hash is the same
because the 11/11 witness log content did not change; only the frozen map and
its digest did. The re-capture and rebuild are required after this Log edit
because the witness attests the Log bytes.

A full ten-gate `all` validation was then run from an empty stack with the
readable key: exit 0, all ten gates (`test:two-replica`, both migrations,
`test:backup`, `test:retention`, `test:metrics`, `test:e2e:security`,
`contract:check`, `test:mail`, `test:dr`), no `RESULT=SKIP`, 2 healthy
replicas, DR restore PASS, and zero CI containers/volumes after teardown. This
is validation evidence, not P0.4 closure: the plan still requires the final
run after P1.1/P2.1/P2.2. Because this code/docs/test edit
changes the frozen tree, the witness and archive were rebuilt once more at the
revision below.

## P1.2 — freeze gate in `verify:local` (2026-12-06)

**PASS (P1.2 only).** `bash backend/scripts/ci/run.sh verify:local` now runs
`scripts/check-snapshot-freeze.mjs` and then
`scripts/test-snapshot-freeze.mjs`. The permanent test copies the live Log to a
temporary file for three cases: an explicitly `historical` wrong row is
accepted, a stale current row is rejected, and an only-historical section is
rejected. It hashes the live Log before and after and requires byte identity.
`verify:local` exits 0, the WITNESS test reports 3/3, and the checker returns
`PARITY OK`. At that point P1.1 was still open; it is closed in the P1.1
section below, and P0.4 still requires the final gate after all remaining items.

- `bash backend/scripts/ci/run.sh verify:local` → exit 0; no Docker or key; it does not append to `.ci/logs/run.log` (the canonical ten-gate log).
- `node scripts/test-snapshot-freeze.mjs` → `WITNESS-TEST SUMMARY cases=3 pass=3 fail=0 RESULT=PASS`; `LIVE_LOG_UNCHANGED=yes`.
- `node scripts/check-snapshot-freeze.mjs` → `PARITY OK` for the single current archive.
- Full ten-gate `all` on this tree: exit 0, ten gates, no `RESULT=SKIP`, zero CI containers/volumes; `.ci/logs/run.log`.

## P0.2 — historical re-attestation after P1.1 (2026-12-06)

**PASS (witness re-attested; this is not a product gate or P0.4 closure).** The
source tree changed when P1.1 added the local gate and its failure-path test,
so the P0.2 witness and single archive were recomputed from that tree. The
historical P0.2 section above remains the record of the original capture.

- `TREE_SHA256=0898f7b95f2a8ab1a753dc9faa2c8b1683307092793ae5c0320037de69c85648`
  over **440 source files**. `security/npm-audit-*.json` is generated by the
  audit gate and is excluded from the tree and archive, so a green
  `verify:local` is idempotent for TREE_SHA256.
- Then-current archive: revision 122, body 22627 bytes (UTF-8),
  Content-SHA256
  `6acd8aa05339dc1ff27a3ce786cbbd0a6f2ba192e356bc0cbec4fbce718427fa`,
  576 entries / 445 archived files, zero byte differences, zero
  `.env*`/key/`.git`/`.ci`.
- `WITNESS OK tree=0898f7b95f2a8ab1a753dc9faa2c8b1683307092793ae5c0320037de69c85648 files=440`;
  the sanitized `log.tail` hash remains
  `73df7383101d16c958625dd4d1aca19977f65457c9b2561d587ae47eed43606f`.
- `node scripts/check-snapshot-freeze.mjs` and `node scripts/p02-evidence.mjs verify`
  are rerun after the archive rebuild; the observed values are recorded in the
  final P1.1 command block.

## P1.1 — local lint/typecheck/audit gate (2026-12-06)

**PASS (P1.1).** `verify:local` is now one fail-fast dispatcher with nine
steps: backend lint and test typecheck; website lint, `tsc --noEmit` and Sentry
scrub tests; backend and website dependency-audit gates; the P1.2 freeze
checker; and the permanent three-case WITNESS test. The heavy build remains in
the ten-gate `verify`, and `verify:local` still does not append to
`.ci/logs/run.log` or require Docker/a backup key.

- Failure-path contract: `scripts/test-verify-local.sh` injects
  `VERIFY_LOCAL_FORCE_FAIL=backend-lint` and requires exit 1 before
  `backend-typecheck` runs or success is reported. It prints
  `VERIFY-LOCAL TEST SUMMARY cases=2 pass=2 fail=0 RESULT=PASS`.
  Case 2 uses `VERIFY_LOCAL_DRY_RUN=1` to assert all nine steps and their order;
  `all` runs this self-test and then the positive nine-step gate before the
  ten-gate verify stage, with the positive output in
  `.ci/logs/verify-local-all.log` so `run.log` stays ten-gate clean.
- A clean `verify:local` exits 0 with all nine step names; the checker returns
  `PARITY OK` and the WITNESS regression returns 3/3 with
  `LIVE_LOG_UNCHANGED=yes`. The canonical ten-gate `all` was re-run on this
  tree: exit 0, ten gates, no `RESULT=SKIP`, zero CI containers/volumes, and
  the fresh `run.log` is one ten-gate run (no `verify:local` entry).
- P1.1 is closed; the remaining map items are P2.1, P2.2, P0.4 and P0.3. The
  P0.4 final gate and the P0.3 re-freeze remain open by design.

Commands and observed results:

- `bash backend/scripts/ci/run.sh verify:local` → exit 0; all nine step names
  printed, `PARITY OK`, `WITNESS-TEST SUMMARY cases=3 pass=3 fail=0 RESULT=PASS`,
  and `[ci] verify:local passed`. `.ci/logs/run.log` was 2070 lines before and
  after; no `verify:local` entry was appended.
- `bash scripts/test-verify-local.sh` → `PASS [1] backend-lint forced failure
  stops before later steps` and `PASS [2] dry-run asserts all nine steps in
  order`; `VERIFY-LOCAL TEST SUMMARY cases=2 pass=2 fail=0 RESULT=PASS`.
- `node scripts/check-snapshot-freeze.mjs` →
  `PARITY OK archive=snapshots/tillsamanas-20261205T224500Z-p02-witness.tar.gz entries=576 files=445 revision=122 body=22627 hash=6acd8aa05339dc1ff27a3ce786cbbd0a6f2ba192e356bc0cbec4fbce718427fa tree=0898f7b95f2a8ab1a753dc9faa2c8b1683307092793ae5c0320037de69c85648 tail=73df7383101d16c958625dd4d1aca19977f65457c9b2561d587ae47eed43606f`.
- `node scripts/p02-evidence.mjs verify` →
  `WITNESS OK tree=0898f7b95f2a8ab1a753dc9faa2c8b1683307092793ae5c0320037de69c85648 files=440`;
  `node scripts/test-p02-evidence.mjs` → 11/11; `sha256sum -c SHA256SUMS` →
  three `OK` lines.
- `node scripts/test-snapshot-freeze.mjs` → 3/3, `LIVE_LOG_UNCHANGED=yes`.
- Full ten-gate `all` on this tree: exit 0, ten gates, no `RESULT=SKIP`, two
  healthy replicas, DR restore PASS, zero CI containers/volumes; the
  fresh `.ci/logs/run.log` has 2070 lines and one ten-gate run plus the local
  self-test and positive dispatcher summary.

## P0.2 — current tree re-seal after execution-map rewrite (2026-12-06)

**PASS (witness re-attested; this is not a product gate or P0.4 closure).** The
map was rewritten to contain only the four open items. P0.1, P0.2, P1.1 and
P1.2 are reduced to one closed record; P2.1, P2.2, P0.4 and P0.3 each retain
all eight fields, with an executable approach, named acceptance command,
negative control and the proven order. No product code or remaining item was
executed. The map's frozen revision is now revision 128, body 23318 bytes and
Content-SHA256
`a296027d312cc2ebff57d592628a4012344b9c73ba5075c0dd11bbe0fdc216de`.

- Current archive: **576 entries / 445 archived files**, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; the archive label remains a rebuild label.
- `TREE_SHA256=938f30f849f966f27244de4f17f0e284e9e6cadce43ecb2380b1a74984b88d26`
  over **440 source files**; `security/npm-audit-*.json`
  is generated and excluded, so `verify:local` stays idempotent for the tree.
- `WITNESS OK tree=938f30f849f966f27244de4f17f0e284e9e6cadce43ecb2380b1a74984b88d26 files=440`; the sanitized `log.tail` hash remains
  `73df7383101d16c958625dd4d1aca19977f65457c9b2561d587ae47eed43606f`.
- The plan records the earlier transient `[security] ERROR: Docker daemon is
  not running` inside a full `test:e2e:security` as an unresolved P0.4 risk:
  diagnosis must show a daemon availability transition (or a test bug), not a
  blind retry; P0.4 remains open until the final-tree ten-gate gate passes.
- `run.log` remains the prior **2070-line, ten-gate** validation; this docs
  rewrite does not claim a new gate run or P0.4 closure.

## v0.1 checklist (closing gate)

The map's «بستن v0.1» points here. The pre-P0.1 ten-gate `verify` is green and
P0.1's preflight matrix is green; P1.1 and P1.2 are closed. The remaining work
is P2.1, P2.2, P0.4 and P0.3. Close it before marking this checklist done.

- [x] P0.1: preflight implemented; 15 negatives + positive, including IPv6-only and missing-key down/build/all, recorded above.
- [x] P0.2: witness, summary/log.tail, single manifest and negative controls recorded above; P0.4 remains open.
- [x] P1: P1.1 closed with the nine-step `verify:local` and permanent failure-path test; P1.2 is done in the P1.2 section above.
- [ ] P2: close P2.1–P2.2 and record each proof in a new log row.
- [ ] Run `BACKUP_ENCRYPTION_KEY_FILE=<readable-key> CI_FULL=1 DR_REQUIRE=1 CI_LOG=1 bash backend/scripts/ci/run.sh all`
  from an empty stack (it runs `verify`) and keep `.ci/logs/run.log` as the final gate.
- [ ] Write the release evidence file and the archive `.sha256` sidecar, rebuild the
  completion snapshot from that tree, and record its path, revision, hash, entries and
  files compared in a new log row.
- [ ] P0.3: after the evidence and snapshot, bump/confirm revision and hash, rebuild the
  archive, run parity, and record it in a new log row.
- [ ] Mark every box above; v0.1 is closed only then. Git day (explicit
  approval) and Staging day (domain, infra, provider) follow, and phase 10
  starts on its own branch after `v0.1.0`.


## P0.2 — re-freeze after plan audit fixes (2026-12-06)

**PASS (witness re-attested; this is not a product gate or P0.4 closure).** The
execution map now contains only P2.1, P2.2, P0.4 and P0.3 as open items, with
an atomic re-freeze contract that fixes the audited ordering. P0.4 preserves
the prior `run.log` before resetting it, P0.3 captures only after the final
documentation edit, and P2.2 checks the extracted archive in temp rather than
the live tree. No product code or remaining item was executed. The map's
frozen revision is now revision 138, body 30189 bytes and Content-SHA256
`cacf375be7f5f6d8989fa228234c89633342187caedbeccfd0467b3b8e7f7819`.

- Current archive after this re-freeze: **576 entries / 445 archived files**,
  zero byte differences, zero `.env*`/key/`.git`/`.ci`.
- `TREE_SHA256=bbdb797d075a9266e76b50d8a3860501bc4ae782d8b32c7a71b7e70fbcf9eb74`
  over **440 source files**; `security/npm-audit-*.json` is generated and
  excluded, so `verify:local` remains idempotent for the tree.
- `WITNESS OK tree=bbdb797d075a9266e76b50d8a3860501bc4ae782d8b32c7a71b7e70fbcf9eb74`;
  the sanitized `log.tail` hash remains
  `73df7383101d16c958625dd4d1aca19977f65457c9b2561d587ae47eed43606f`.
- `run.log` remains the prior **2070-line, ten-gate** validation; this docs/tool
  rewrite does not claim a new gate run or P0.4 closure.

## P0.2 — re-freeze for P2.1 implementation (2026-12-06)

**PASS (witness re-attested; this is not a product gate or P0.4 closure).**
> Historical note (2026-12-14): the `summarize-run` helper and its fixture named
> below were removed in the cleanup; they are not available.

The P2.1 normalizer `backend/scripts/ci/summarize-run.mjs` and its two-case
fixture `backend/scripts/ci/summarize-run.test.mjs` were added. The fixture
reports `SUMMARY cases=2 pass=2 fail=0 RESULT=PASS` in
`.ci/logs/p21-summary-test.log`. The first `all` attempt then stopped at the
freeze checker because the witness still covered the previous 440-file tree;
that attempt is not P2.1 acceptance evidence. This re-freeze makes the witness
valid for the repeated gate; the two `all` runs are still pending.

- Frozen revision 139; body 30189 bytes (UTF-8); Content-SHA256
  `fabc0e4ab7f949d4e9a60bc2e36059a6dea3cf5a4a9087482262dd9b2e2e5176`.
- Current archive: 578 entries / 447 archived files, zero byte
  differences, zero `.env*`/key/`.git`/`.ci`.
- `TREE_SHA256=dabffcfdee78645f57b4a8596bdc959831a4468c91a23f5e7df8e6709a44fda5`
  over **442 source files**; `security/npm-audit-*.json` remains excluded.
- The existing **2070-line, ten-gate** `run.log` is still the historical
  validation; this section does not claim a new ten-gate run or P0.4 closure.

- `WITNESS OK tree=dabffcfdee78645f57b4a8596bdc959831a4468c91a23f5e7df8e6709a44fda5`; first capture used the prior 2070-line `run.log`; the second capture attests this final Log.

## P0.2 — re-freeze after P2.1 field alignment (2026-12-06)

**PASS (witness re-attested; this is not a product gate or P0.4 closure).**
The P2.1 summary schema now uses the contract's `skipped` array name (the
earlier draft used `skips`); the two-case fixture still reports
`SUMMARY cases=2 pass=2 fail=0 RESULT=PASS`. This source edit
required a new witness before the repeated gate, so the earlier two-run
summaries are not the final P2.1 evidence. No `all` is claimed in this section.

- Frozen revision 140; body 30189 bytes (UTF-8); Content-SHA256
  `fabc0e4ab7f949d4e9a60bc2e36059a6dea3cf5a4a9087482262dd9b2e2e5176`.
- Current archive: 578 entries / 447 archived files, zero byte
  differences, zero `.env*`/key/`.git`/`.ci`.
- `TREE_SHA256=9302c693cb68b2e60d9ca41f92593a59c8405e65e71067d7eabe1f846cd52c96`
  over **442 source files**; `security/npm-audit-*.json` remains excluded.
- The existing **2070-line, ten-gate** `run.log` is still the prior validation;
  this section does not claim a new ten-gate run or P0.4 closure.

- `WITNESS OK tree=9302c693cb68b2e60d9ca41f92593a59c8405e65e71067d7eabe1f846cd52c96`; first capture used the prior 2070-line `run.log`; the second capture attests this final Log.

## P2.1 — verify repeatability and normalizer (2026-12-06)

**PASS.** `backend/scripts/ci/summarize-run.mjs` normalizes only the ten
anchored `[ci] verify:` gates, the `[ci] all checks passed` marker, `RESULT=SKIP`
lines and the image names from `.ci/image-ids.txt`; `treeSha256` is recomputed
with `computeTreeHash()`, never copied from the manifest. A PASS requires the
exact ten expected gates, each once and in order, exactly one completion marker
after the last gate, `exitCode=0`, and no skip. The normalizer removes
timestamp/duration/temp-path/container-id/temporary-password/image-digest noise.
Its two-case fixture is green and covers a clean PASS plus zero-gate, duplicate,
reordered, completion-before-gates, changed-gate, exit-code and skip controls:
`SUMMARY cases=2 pass=2 fail=0 RESULT=PASS`.

Both `all` runs started from an empty `tillsamanas-ci` stack, with
`CI_FULL=1 DR_REQUIRE=1 CI_LOG=0`; each ran ten gates in order, exited 0, printed
`[ci] all checks passed`, had no `RESULT=SKIP`, and left zero containers/volumes.
The two summaries are byte-identical (`diff -u` exit 0), both have
`result=PASS`, `exitCode=0`, ten ordered gates, `skipped=[]`, six image names and
`treeSha256=5aaf164c70aaf9f0af6a98228c60b226235625400119cc552c2017733624eee8`
over 442 files (the sealed tree at run time).

- `.ci/logs/run-repeat-1.log`: 2077 lines, sha256
  `cf81a6607f46dadf678d9cedebfc8ab37ed02b525af3632e090c1bb4dd30d211`.
- `.ci/logs/run-repeat-2.log`: 2073 lines, sha256
  `06d6ab7373545f38bc46a2523c3613908244505dfb82087be21b2cd8a3e252e9`.
- Both summary files: sha256
  `4a3f7407d92e29cee81aebb0b7b0de3a775bfb58c3fad85bba489875c9127229`.
- The canonical `.ci/logs/run.log` was not appended: it remains the prior
  2070-line, ten-gate validation with its original mtime. `CI_LOG=0` did not
  skip any gate.

## P0.2 — re-freeze after P2.1 closeout (2026-12-06)

**PASS (witness re-attested; this is not a product gate or P0.4 closure).**
P2.1 is closed and removed from the open plan; only P2.2, P0.4 and P0.3 remain.
The map's frozen revision is now revision 145, body 25057 bytes and
Content-SHA256
`9a9c9095e12d7e4482c996c88ad85338a254384cd268d934fd620c437ec78ed7`.

- Current archive: 578 entries / 447 archived files, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; the archive was rebuilt after this Log and the
  new witness.
- `TREE_SHA256=5aaf164c70aaf9f0af6a98228c60b226235625400119cc552c2017733624eee8`
  over **442 source files**; `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=5aaf164c70aaf9f0af6a98228c60b226235625400119cc552c2017733624eee8`;
  the summary/tail source is `.ci/logs/run-repeat-1.log` (a real ten-gate run),
  not the older canonical log.
- P0.4 remains open: its final ten-gate run must use the current tree after P2.2.

## P2.2 — closeout/rollback runbook and archive restore (2026-12-06)

**PASS.** `backend/docs/V0_1_CLOSEOUT.md` is a one-page, command-level runbook.
It covers the preflight, the ten-gate `all` invocation with the latched `all_rc`,
the canonical/verify-local log locations, container/volume triage, the pre-change
snapshot, and a restore of the current archive into a temp directory outside the
repository. It explicitly does not claim a data restore, RTO, or RPO.

The positive restore was first executed against
`snapshots/tillsamanas-20261205T224500Z-p02-witness.tar.gz` (revision 145,
578 entries / 447 archived files), then re-executed with the final evergreen
runbook against revision 147 (579 entries / 448 archived files); the latter is
recorded in `.ci/logs/p22-revalidation.log`. In temp: `npm ci` passed in both packages;
backend `build` and `test:typecheck` passed; website `lint` (no warnings) and
`tsc --noEmit --incremental false` passed; `PARITY OK` was re-derived from the
copied archive and copied `snapshots/README.md`, not from the live tree. The
explicit `--incremental false` prevents `website/tsconfig.tsbuildinfo` from
being rewritten and breaking archive byte parity. The production website
`next build` was not run because the archive intentionally has no runtime `.env`;
this is recorded as not run, not as green.

- Positive evidence: `.ci/logs/p22-runbook-positive.log`, ending
  `P2.2 RESTORE positive RESULT=PASS`; final runbook revalidation
  `.ci/logs/p22-revalidation.log`, ending `P2.2 REVALIDATION RESULT=PASS`.
- No `.env` or `*.key` was found under the temp tree; the temp tree was removed
  with a guarded `case` and no `tillsamanas-restore.*`/`.tmp-*` remained in the
  repository root.
- Zero `tillsamanas-ci` containers and volumes after the restore.

Fail-closed controls were run in discarded copies and all exited nonzero:

- wrong archive path -> `PARITY FAIL: archive not found` (exit 1);
- missing `snapshots/README.md` -> checker exit 1;
- missing `evidence/p0.2/manifest.json` -> `missing witness manifest` (exit 1);
- README revision changed to 144 while the archive says 145 -> exit 1;
- missing `backend/package.json` -> `npm ci` exit 1;
- missing `website/package-lock.json` -> `npm ci` exit 1.

P2.2 is closed and removed from the open plan; only P0.4 and P0.3 remain.

## P0.2 — re-freeze after P2.2 closeout (2026-12-06)

**PASS (witness re-attested; this is not a product gate or P0.4 closure).**
The map's frozen revision is now revision 146, body 20310 bytes and
Content-SHA256
`c8a298907e53803963c84efd0a3cf35b36c2668d08212ddf3fa2efcb1680f645`.

- Current archive: 579 entries / 448 archived files, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; the archive was rebuilt after this Log and the
  new witness.
- `TREE_SHA256=a043f9fa331ff9e4245575cad45b14017d6a8e8b34195d99bd8e16df3e7ac2e7`
  over **443 source files**; `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=a043f9fa331ff9e4245575cad45b14017d6a8e8b34195d99bd8e16df3e7ac2e7`;
  the summary/tail source remains `.ci/logs/run-repeat-1.log` (a real ten-gate
  run), not the older canonical log.
- P0.4 remains open: its final ten-gate run must use the current tree after P2.2.

## P0.2 — re-freeze after P2.2 runbook compression (2026-12-06)

**PASS (witness re-attested; this is not a product gate or P0.4 closure).**
The map's frozen revision is now revision 147, body 20310 bytes and
Content-SHA256
`c8a298907e53803963c84efd0a3cf35b36c2668d08212ddf3fa2efcb1680f645`.

- Current archive: 579 entries / 448 archived files, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; rebuilt after this Log and witness.
- `TREE_SHA256=bdd89dd60044cadd4fa7eac188991c45122e89c6bf68ea1e789a08674cd2374c`
  over **443 source files**; `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=bdd89dd60044cadd4fa7eac188991c45122e89c6bf68ea1e789a08674cd2374c`;
  the summary/tail source remains `.ci/logs/run-repeat-1.log`.
- The P2.2 closeout now preserves `.ci/logs/run.log` as
  `.ci/logs/run.pre-closeout.log` and truncates it before `CI_LOG=1 all`, so the
  absolute ten-gate check is valid on this append-only logger.
- P0.4 remains open: its final ten-gate run must use the current tree after P2.2.

## P0.2 — re-freeze after P2.2 evergreen revalidation (2026-12-06)

**PASS (witness re-attested; this is not a product gate or P0.4 closure).**
The map's frozen revision is now revision 148, body 20310 bytes and
Content-SHA256
`c8a298907e53803963c84efd0a3cf35b36c2668d08212ddf3fa2efcb1680f645`.

- Current archive: 579 entries / 448 archived files, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; rebuilt after this Log and witness.
- `TREE_SHA256=3deb8c7e8ca6274ec5c4bb5d597577b82f68b3f0dc4a7bb257ab1f365abfd16c`
  over **443 source files**; `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=3deb8c7e8ca6274ec5c4bb5d597577b82f68b3f0dc4a7bb257ab1f365abfd16c`;
  the summary/tail source remains `.ci/logs/run-repeat-1.log`.
- The P2.2 runbook now selects the single current p02 archive and compares
  checker output with `snapshots/README.md`; it no longer pins a stale revision.
- P0.4 remains open: its final ten-gate run must use the current tree after P2.2.

## P0.2 — re-freeze after final P2.2 runbook compression (2026-12-06)

**PASS (witness re-attested; this is not a product gate or P0.4 closure).**
The map's frozen revision is now revision 149, body 20310 bytes and
Content-SHA256
`c8a298907e53803963c84efd0a3cf35b36c2668d08212ddf3fa2efcb1680f645`.

- Current archive: 579 entries / 448 archived files, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; rebuilt after this Log and witness.
- `TREE_SHA256=f16dd8b89670aa09ef2e2120821c79dc1cd517083b4558b542af15e0b41c3a95`
  over **443 source files**; `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=f16dd8b89670aa09ef2e2120821c79dc1cd517083b4558b542af15e0b41c3a95`;
  the summary/tail source remains `.ci/logs/run-repeat-1.log`.
- The one-page operator path keeps the archive/log/parity/rollback commands;
  recorded fail-closed results remain in this Log.
- P0.4 remains open: its final ten-gate run must use the current tree after P2.2.

## P0.2 — pre-P0.4 re-freeze with Docker health probe (2026-12-06)

**PASS (pre-gate witness; not P0.4 closure).** Added
`backend/scripts/ci/docker-health-probe.sh` (90 attempts x 2s, timestamps, trap)
and resealed before the final gate. The map is at revision 150, body 20310 bytes,
Content-SHA256
`95291d8100e8391df1841f0c0156ffc0c656e1889b8596a5b1ba6018c3255a3c`.

- Pre-gate archive: 580 entries / 449 archived files, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`.
- `TREE_SHA256=c94cf467435bbc622cd932d1c487d02c2525e917f96cf0c0c06fbb541d111e10`
  over **444 source files**; `security/npm-audit-*.json` excluded.
- `WITNESS OK tree=c94cf467435bbc622cd932d1c487d02c2525e917f96cf0c0c06fbb541d111e10`;
  source log is `.ci/logs/p02-p11-final-3.log` (the ten-gate witness copy).
- The canonical `.ci/logs/run.log` was preserved as
  `.ci/logs/run.pre-closeout.log` and `.ci/logs/run.pre-p0.4.log` (both
  2080 lines, sha256 `a275974790159b00b95ead175d656af00215e9474fd8bb022b9c7e2a0696ebb5`)
  and truncated to 0 lines before the gate.
- P0.4 remains open; this is not the final P0.3 archive.

## P0.4 — closeout نهایی از استک خالی (2026-12-06)

**PASS.** دستور runbook روی درخت pre-gate (revision 150) از استک خالی اجرا شد.

- `BACKUP_ENCRYPTION_KEY_FILE` readable، backup/sidecar موجود، Docker daemon up و
  صفر container/volume پیش از شروع.
- لاگ قبلی **پیش از truncate** به `.ci/logs/run.pre-closeout.log` و
  `.ci/logs/run.pre-p0.4.log` کپی شد: هر دو **2080 خط** و
  sha256 `a275974790159b00b95ead175d656af00215e9474fd8bb022b9c7e2a0696ebb5`؛
  پس از اجرا نیز بایت‌به‌بایت همان ماندند.
- `.ci/logs/run.log` از صفر ساخته شد و نتیجهٔ نهایی:
  **2076 خط**، sha256 `b3e1a0a4036a88fdbd785b38369bbf2334a4cca66dfe31ba174e2cfeee6ca048`.
- `P0.4_ALL_RC=0`; `grep -c '^\[ci\] verify: ' .ci/logs/run.log` = **10**;
  `grep -c 'RESULT=SKIP'` = **0**; `[ci] all checks passed` = **1**.
- ده gate به ترتیب: `test:two-replica`، `test:migrations`،
  `test:migrations:db`، `test:backup`، `test:retention`، `test:metrics`،
  `test:e2e:security`، `contract:check`، `test:mail`، `test:dr`.
- `test:dr` با backup واقعی و `RESULT=PASS ... restore_seconds=0.533 users=5`
  تمام شد؛ teardown دو drill و صفر container/volume نهایی تأیید شد.
- precheck مستقل `test:e2e:security` با health probe محدود (۹۰ نمونه × ۲s)
  `SEC_RC=0` داد؛ در gate هم همان gate سبز بود، پس هیچ retry مبهمی لازم نشد.
- P0.4 بسته شد. P0.3 تنها کار باز است و آرشیو نهایی از همین `run.log` ساخته
  می‌شود.

## P0.2 — final P0.3 re-freeze from the real gate (2026-12-06)

**PASS.** Map is at revision 151, body 14213 bytes and Content-SHA256
`69b449ddc6e82a40cc091bf460d37e6bd586a0656054a84d3c034ec62bae3442`.
P0.4 was removed from the map; only P0.3 remains open. The artifact header now
states that the live artifact is a content mirror with an independent counter,
not a revision-equal copy.

- Source log: `.ci/logs/run.log` — 2076 lines, 10 gates, zero `RESULT=SKIP`,
  `[ci] all checks passed`, `P0.4_ALL_RC=0`.
- Final archive: **580 entries / 449 archived files**, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; the old archive was removed before rebuild.
- `TREE_SHA256=fe9e1307b8cc19609c5c1847e935e454d81b0dc63ab3c0f705f6a0150cfd3e9f`
  over **444 source files**; `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=fe9e1307b8cc19609c5c1847e935e454d81b0dc63ab3c0f705f6a0150cfd3e9f`
  (capture from `run.log`; the manifest is the owner of this tree).
- The prior canonical log remains intact in
  `.ci/logs/run.pre-closeout.log`: 2080 lines,
  sha256 `a275974790159b00b95ead175d656af00215e9474fd8bb022b9c7e2a0696ebb5`.
- Only P0.3 is open.

## P0.2 — final P0.3 re-freeze, review corrections (2026-12-06)

**PASS.** Audit found stale README prose and an artifact-sync sentence that still
implied revision equality. Corrected both, then resealed. Map revision 152,
body 14308 bytes and Content-SHA256
`64ba604ac8697d52e8664c34d7439a998322531501d49e7ca47ef16ba14d9a97`.

- Only P0.3 remains open; P0.4 is closed. README now says the ten-gate run is
  the final closeout run and does not claim P0.4 is open.
- Artifact is an independently counted content mirror; the map/README no longer
  ask for equal revision numbers, only matching body/hash/TREE/counts.
- Source log remains `.ci/logs/run.log`: 2076 lines, 10 gates, zero
  `RESULT=SKIP`, `P0.4_ALL_RC=0`, `[ci] all checks passed`.
- Final archive: **580 entries / 449 archived files**, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; old archive removed before rebuild.
- `TREE_SHA256=80a3b91421ed6ab09109fdd3d859962305c9915bb6019e52ad015223fbb7cb93`
  over **444 source files**; `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=80a3b91421ed6ab09109fdd3d859962305c9915bb6019e52ad015223fbb7cb93`
  (capture from `run.log`).
- Prior log `.ci/logs/run.pre-closeout.log` remains 2080 lines,
  sha256 `a275974790159b00b95ead175d656af00215e9474fd8bb022b9c7e2a0696ebb5`.

## P0.2 — final P0.3 re-freeze, artifact-wording correction (2026-12-06)

**PASS.** Removed the last "same revision" instruction from the atomic re-freeze
section; the artifact now matches body/hash/TREE/counts only, with an independent
counter. Map revision 153, body 14403 bytes and Content-SHA256
`a30ec945578aa4d87e3b932a3a21b4eea1ac0f72e2d5426d996219816afaec73`.

- Only P0.3 remains open. P0.4 closure evidence remains unchanged: source
  `.ci/logs/run.log` 2076 lines, 10 gates, zero `RESULT=SKIP`,
  `P0.4_ALL_RC=0`, `[ci] all checks passed`.
- Final archive: **580 entries / 449 archived files**, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; old archive removed before rebuild.
- `TREE_SHA256=c852e12a5f154b3a10a7fb34c92217434e27e178b04105e6fc9c664ea7a7cc13` over **444 source files**;
  `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=c852e12a5f154b3a10a7fb34c92217434e27e178b04105e6fc9c664ea7a7cc13` (capture from `run.log`).
- Prior log `.ci/logs/run.pre-closeout.log` remains 2080 lines,
  sha256 `a275974790159b00b95ead175d656af00215e9474fd8bb022b9c7e2a0696ebb5`.

## P0.2 — final ten-gate run on the final tree (2026-12-06)

**PASS.** Re-ran the complete ten-gate `all` on the exact final tree rather than
closing on a pre-edit gate. Result: **2073 lines**, 10 gates, zero
`RESULT=SKIP`, `[ci] all checks passed`, `P0.3_ALL_RC=0`; log sha256
`a7c55e7fa8ac351d2a5fc2e67e858b1387c31fc117f9a1276e59ce2d37ed3efd`.
The gate ran at tree `c852e12a5f154b3a10a7fb34c92217434e27e178b04105e6fc9c664ea7a7cc13`;
that pre-edit archive is preserved at `.ci/logs/gate-tree-c852.tar.gz`
(sha256 `b30700cc13cf029eb01b54a230d7be95f6a6b14710ee28e2931e79ae97c5c73f`).

- The only post-gate edit is this documentation correction (map line count
  2076 -> 2073, README revision/hash, and this Log section); source/test/probe/
  runbook bytes are unchanged.
- Final map revision 154, body 14403 bytes and Content-SHA256
  `52a6e0c4735c8207a9838ede3f80a226646e7634328053cf5f92b3d54da790e6`;
  Only P0.3 remains open. Stale 2076-line claims are removed.
- Final archive: **580 entries / 449 archived files**, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; old archive removed before rebuild.
- `TREE_SHA256=633c554bee217f085761e4a57de41208008c716d38d4b8e94092ae71fad80016` over **444 source files**;
  `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=633c554bee217f085761e4a57de41208008c716d38d4b8e94092ae71fad80016` (capture from the new `run.log`).
- Prior log `.ci/logs/run.pre-closeout.log` remains 2080 lines,
  sha256 `a275974790159b00b95ead175d656af00215e9474fd8bb022b9c7e2a0696ebb5`;
  the first closeout pass is preserved at `.ci/logs/run.p0.4-final-1.log`.

## P0.2 — final P0.3 reseal after gate/doc separation clarification (2026-12-06)

**PASS.** Documentation now states the gate tree explicitly and does not claim
the post-gate docs-only tree is the gate tree. Map revision 155, body 14442
bytes and Content-SHA256
`e7361869477c156f3567d3f09fe8e7d0f5f593d8d17ad5c21165e4026704d931`.

- Gate evidence: `.ci/logs/run.log` 2073 lines, 10 gates, 0 skips,
  `P0.3_ALL_RC=0`; gate tree c852... preserved at
  `.ci/logs/gate-tree-c852.tar.gz` (sha256
  `b30700cc13cf029eb01b54a230d7be95f6a6b14710ee28e2931e79ae97c5c73f`).
- Final archive: 580 entries / 449 files, zero byte differences, zero
  `.env*`/key/`.git`/`.ci`; old archive removed before rebuild.
- Post-gate delta is docs-only: the extracted gate archive and final archive
  differ only in `backend/docs/EXECUTION_MAP.md`,
  `backend/docs/EXECUTION_LOG.md`, `snapshots/README.md` and
  `evidence/p0.2`; no source/test/probe/runbook file differs.
- `TREE_SHA256=16bcad54d1773ac6cd28ad1c5cb74481dead7c224986e1deef60d3908adaf24a` over 444 source files;
  `security/npm-audit-*.json` excluded.
- `WITNESS OK tree=16bcad54d1773ac6cd28ad1c5cb74481dead7c224986e1deef60d3908adaf24a` (capture from `run.log`).
- Prior log remains 2080 lines,
  sha256 `a275974790159b00b95ead175d656af00215e9474fd8bb022b9c7e2a0696ebb5`.

## P0.2 — P0.3 closure and final docs-only archive (2026-12-06)

**PASS.** P0.3 closed. The existing archive/witness was verified first
(revision 155, tree `16bcad54...`), then the map was reduced to no open P0 item
and re-frozen. Map revision 156, body 10331 bytes and Content-SHA256
`1774200950cf4e15ffd39c3a6bad5eacbd31155ca62e22d78c97bb52451897ee`.

- Gate source remains `.ci/logs/run.log`: 2073 lines, 10 gates, zero
  `RESULT=SKIP`, `P0.3_ALL_RC=0`, `[ci] all checks passed`.
- Gate tree `c852e12a...` is kept separate from the final docs-only tree at
  `.ci/logs/gate-tree-c852.tar.gz` (sha256 `b30700cc...`).
- Final archive: **580 entries / 449 archived files**, zero byte differences,
  zero `.env*`/key/`.git`/`.ci`; old archive removed before rebuild.
- `TREE_SHA256=0b1ebbf4a7ba899086611f8b0e3210456824492e1686eaa3efa375d27beb4925` over **444 source files**;
  `security/npm-audit-*.json` stays excluded.
- `WITNESS OK tree=0b1ebbf4a7ba899086611f8b0e3210456824492e1686eaa3efa375d27beb4925` (capture from `run.log`).
- From the gate archive to this final archive, only
  `EXECUTION_MAP.md`, `EXECUTION_LOG.md`, `snapshots/README.md` and
  `evidence/p0.2` differ; no source/test/probe/runbook file differs.
- Prior log `.ci/logs/run.pre-closeout.log` remains 2080 lines,
  sha256 `a275974790159b00b95ead175d656af00215e9474fd8bb022b9c7e2a0696ebb5`.
- No P0 item remains open. `v0.1 checklist` is the next handoff, not an open
  P0 item; no tag/Git/Staging was performed.

## P0.2 — remaining-work plan and durable gate-tree retention (2026-12-06)

**PASS.** Added the post-P0 plan to `EXECUTION_MAP.md`: `V0.1-CHECKLIST`
(next handoff, product/user owner with Freebuff as release operator), plus
scoped `H1-GATE-TREE-ID` and `H2-STATUS-OWNER` hardening items with owners,
definitions of done and acceptance commands. No P0 item was reopened.

- Retained gate archive: `snapshots/gate-tree-c852.tar.gz`, byte-identical to
  `.ci/logs/gate-tree-c852.tar.gz`; sha256
  `b30700cc13cf029eb01b54a230d7be95f6a6b14710ee28e2931e79ae97c5c73f`,
  tree `c852e12a5f154b3a10a7fb34c92217434e27e178b04105e6fc9c664ea7a7cc13`,
  444 files. Sidecars: `snapshots/gate-tree-c852.sha256` and
  `snapshots/gate-tree-c852.tree`. It is cited from the map.
- Map revision 157, body 14666 bytes and Content-SHA256
  `c86d669eea801ed102aef42a0d7e454657c65df92307fe2163d43d61a2d157f3`;
  no P0 item is open.
- Final archive: 580 entries / 449 files, zero byte differences, zero
  `.env*`/key/`.git`/`.ci`; old archive removed before rebuild.
- `TREE_SHA256=56de7b6a0323e2e82c7268868ce0aa5951bcf8ce6aed7b2429df8dc509a10ec9` over 444 source files;
  `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=56de7b6a0323e2e82c7268868ce0aa5951bcf8ce6aed7b2429df8dc509a10ec9` (capture from `run.log`).
- Gate evidence untouched: `.ci/logs/run.log` 2073 lines, 10 gates, zero
  `RESULT=SKIP`, `P0.3_ALL_RC=0`; prior log 2080 lines,
  sha256 `a275974790159b00b95ead175d656af00215e9474fd8bb022b9c7e2a0696ebb5`.
- No commit, push, tag or staging action was performed.



## P0.2 — H1 gate-tree identity implemented and enforced (2026-12-06)

**PASS.** H1-GATE-TREE-ID is implemented in
`scripts/check-snapshot-freeze.mjs`. It validates the retained
`snapshots/gate-tree-c852.tar.gz` (sha256 `b30700cc...`, tree
`c852e12a...`, 444 files) and its sidecars, validates the immutable pre-H1
docs-only reference `snapshots/final-docs-only-157.tar.gz` (sha256
`7c7b1f6d...`, tree `56de7b6a...`, 444 files) and its sidecars, and
compares the two trees. Any non-docs/evidence difference fails; a
byte-identical or tree-identical current final archive, or a final archive
that is the docs-only reference, is rejected. No `.ci` dependency remains.

- Checker output: `GATE OK ... docs_only=yes` followed by `PARITY OK`.
- New regression test `scripts/test-gate-tree.mjs`: positive plus wrong gate
  sha/tree/count, wrong docs-reference sha/tree, drifted gate/docs sidecars,
  byte-identical final, docs-only-final copy, tree-identical final and
  mutated-source negatives, 12/12 PASS.
- `backend/scripts/ci/run.sh verify:local` runs `gate-tree-test` immediately
  after `freeze-checker`; the local gate now has ten steps. The dispatcher's
  own ten-step inventory test passes 2/2.
- Map revision 162, body 15688 bytes and Content-SHA256
  `f9824189097aff8e1354e4ad11d682427369b206be6c60c04684688e0fdb5011`;
  no P0 item is open.
- Final archive: 581 entries / 450 archived files, zero byte differences, zero
  `.env*`/key/`.git`/`.ci`; old archive removed before rebuild.
- `TREE_SHA256=1a14f8aaa5c0cbe3b4c0243b0a0aec39d56a940fd82efacad042ebcb6115f1d9` over **445 source files**;
  `security/npm-audit-*.json` remains excluded.
- `WITNESS OK tree=1a14f8aaa5c0cbe3b4c0243b0a0aec39d56a940fd82efacad042ebcb6115f1d9` (capture from `run.log`).
- Gate evidence untouched: `.ci/logs/run.log` 2073 lines, 10 gates, zero
  `RESULT=SKIP`, `P0.3_ALL_RC=0`; prior log 2080 lines,
  sha256 `a275974790159b00b95ead175d656af00215e9474fd8bb022b9c7e2a0696ebb5`.
- No commit, push, tag or staging action was performed.

## v0.1 final release — local freeze (2026-12-11)

**PASS (local freeze).** This release was built without the full ten-gate because
`BACKUP_ENCRYPTION_KEY_FILE` was not set. No full-gate or witness claim is made.

- Archive: `snapshots/tillsamanas-20261211T020500Z-v0.1-final.tar.gz`;
  **1136 entries / 946 files (946 archived files)**.
- Map: revision **170**, body **24388** bytes, Content-SHA256
  `e878c2ec095b373c35dd5b4f31b0b558bd5d83a27f2a2f98c5b560ffee869861`.
- Source: **940 فایل منبع**؛ final tree matches the extracted archive.
- Gates: `verify:local` 10/10, `test-snapshot-freeze` 19/19,
  `test-gate-tree` 12/12, `test-verify-local` 2/2.
- Deliberate drift in facts hash, stage, Swagger version, or source count was
  rejected with exit 1; files were restored. No commit/push/tag/PR.
- Verification: revision 170, body 24388 bytes, 1136 entries, 946 archived files.

## v0.1 closeout runbook retarget (2026-12-11)

**PASS (docs-only, local).** The closeout runbook still restored the historical
`*p02*.tar.gz` archive. It now restores the exact
`snapshots/tillsamanas-20261211T020500Z-v0.1-final.tar.gz`, copies
`release-facts.json` and the archive/facts sidecars into the restore tree, and
runs `FREEZE_CHECK_MODE=final`. The final map also said
`release-facts.json` was not created; that stale line is corrected. The
closeout reference now uses past tense, and the map is resealed at body
**24388** / hash `e878c2ec...`. The final archive was rebuilt after these
docs-only edits; its new sha256 is recorded in `snapshots/release-facts.json`.
No source, package, dependency, commit, push, tag or PR changed.
