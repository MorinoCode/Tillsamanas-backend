# Local artifact checks (phases 1–9)

These scripts are the single source of truth for the checks that will later run
in GitHub Actions. The workflow will be a thin wrapper around
`backend/scripts/ci/run.sh`, so a green local run and a green CI run cannot
diverge.

## Prerequisites

- Docker Desktop (Windows) or Docker Engine, with the daemon running.
- Node.js 20+ and `cd backend && npm ci` (the config gate imports `src/config`
  through `tsx`; a missing `tsx` fails closed rather than skipping the check).
- Free local ports: `4100` (LB), `3444` (web), `55434` (Postgres), `56381`
  (Redis), plus `4217` for the disposable migration-gate database. Override the
  first four in `backend/.env.ci`; override `MIGRATION_GATE_PORT` in the shell.
- A readable `BACKUP_ENCRYPTION_KEY_FILE` and the newest
  `backend/backups/*.dump.enc` with its `.sha256`/`.hmac` sidecars for `build`,
  `down`, `verify` and the full `all` path. `CI_FULL=0` skips the key/backup
  preflight because it also skips verify, but still checks disk and ports.
- `bash` (Git Bash on Windows), `curl` and GNU `tar`.

If Docker is off, `run.sh build|nginx|migrate|smoke` exits with a clear message.
`run.sh config` only needs the Compose CLI and `backend/node_modules` (it also
imports `src/config` with `NODE_ENV=production` to prove the fixture passes every
production gate without booting a container).

## Commands

```bash
bash backend/scripts/ci/run.sh config   # compose interpolation + fixture/Compose production gates
bash backend/scripts/ci/run.sh preflight # key, backup, absolute BACKUP_DIR, disk, five ports
bash backend/scripts/ci/test-preflight.sh # durable 15-negative + 1-positive preflight matrix (no build)
bash backend/scripts/ci/run.sh build    # preflight, then build backend, migrate, web
node scripts/p02-evidence.mjs verify     # witness: TREE_SHA256, manifest and sanitized payloads
node scripts/test-p02-evidence.mjs         # 11 contract/negative controls for the witness
(cd evidence/p0.2 && sha256sum -c SHA256SUMS) # manifest and both payloads must print OK
node scripts/check-snapshot-freeze.mjs    # one archive: counts, parity, map hash, witness and three-doc claims
node scripts/test-snapshot-freeze.mjs       # permanent temp-copy WITNESS-row controls (historical/current/only-historical)
node scripts/test-gate-tree.mjs             # retained gate/reference sidecars, identity and docs-only-diff controls
bash scripts/test-verify-local.sh           # two controls: fail-fast path + all ten steps in order
bash backend/scripts/ci/run.sh verify:local # backend/website lint, typecheck, audit + freeze parity + gate-tree + WITNESS; no Docker/key/run.log append
VERIFY_LOCAL_FORCE_FAIL=backend-lint bash backend/scripts/ci/run.sh verify:local # must exit 1 before later steps

bash backend/scripts/ci/run.sh nginx    # nginx -t with the Compose image
bash backend/scripts/ci/run.sh migrate  # postgres/redis + migrate deploy + status (no seed)
bash backend/scripts/ci/run.sh smoke    # migrate + disposable seed + backend+web+lb + real flow
bash backend/scripts/ci/run.sh health   # assert both replicas answer /api/ready from inside
bash backend/scripts/ci/run.sh verify   # phase gates (default: two-replica, both migration gates, backup, retention, metrics, security, contract, mail, DR)
bash backend/scripts/ci/run.sh all      # preflight -> down -v -> config -> build -> nginx -> migrate -> seed -> smoke -> down -v -> local self-test + positive gate -> verify
bash backend/scripts/ci/run.sh down     # preflight, then stop the project and remove volumes
```

`verify:local` uses one fail-fast `run_local_step` path: backend lint and
`test:typecheck`, website lint, `tsc --noEmit` and `test:sentry`, the backend and
website audit gates, then the P1.2 freeze checker, the gate-tree regression and
WITNESS test. It never
starts Docker and does not append to the canonical ten-gate `run.log`.
`scripts/test-verify-local.sh` is called by `all` before the ten-gate verify
stage; it tests the injected failure path and uses `VERIFY_LOCAL_DRY_RUN=1` to
assert all ten step names in order without running the commands. `all` also
runs the positive `verify:local` dispatcher (ten real commands) into
`.ci/logs/verify-local-all.log`, so a broken local command turns `all` red
without adding a tenth ten-gate entry or polluting the canonical `run.log`.

`all` first runs the preflight and removes the isolated `tillsamanas-ci`
stack/volumes, then builds the images, starts Postgres and Redis, applies all
migrations to a fresh CI database,
loads the repo's demo seed (on that disposable database only), starts two
backend replicas plus web and nginx, waits for `/api/ready` and the web root,
runs the smoke, verifies teardown, and then runs the verify stage. The seed is an explicit lifecycle step
(`seed_db`): `all` runs it once after migrate and passes `SKIP_SEED=1` to the
smoke; standalone `smoke` runs it itself. `migrate` never seeds or wipes a
database. A standalone `smoke` or `health` therefore needs a prior `build` so
`.ci/image-ids.txt` exists; `all` always satisfies that order.
`KEEP_STACK=1` skips the final teardown and leaves the stack running for
inspection. `CI_BUILD_NO_CACHE=1` rebuilds all three images without Docker
cache. Image IDs are written to `.ci/image-ids.txt`; a health/smoke run fails
closed if that file is missing or the running backend image does not match it;
the full output is appended
to `.ci/logs/run.log` (set `CI_LOG=0` to keep it on the terminal only).
`nginx -t` reads its image from Compose, so bumping the Compose tag is enough.

`PREFLIGHT_MIN_FREE_MB` changes the 2048MB free-space floor.
`test-preflight.sh` starts only loopback listeners in a temp directory (cleaned
by a trap) and checks 15 negatives plus the positive, including an IPv6-only
listener on `MIGRATION_GATE_PORT` and the missing-key `down`/`build`/full-`all`
guards; it never builds or starts the CI stack. It clears ambient
`PREFLIGHT_SKIP_ASSETS`/`BACKUP_DIR`/`BACKUP_FILE`/`PREFLIGHT_MIN_FREE_MB`, forces
the asset checks on for the negative and positive cases, and restores
`.ci/image-ids.txt`/removes only CI images created by a failed run.
`PREFLIGHT_SKIP_ASSETS=1` bypasses only the key/backup checks; disk and ports
still run. `verify` and the standalone `preflight` command force those checks
back on. `verify` re-runs the preflight, then is the phase gate: it
reads `VERIFY_TESTS` (comma-separated npm script
names, default `test:two-replica,test:migrations,test:migrations:db,test:backup,test:retention,test:metrics,test:e2e:security,contract:check,test:mail,test:dr`), refuses any name that is not an npm script
so a rename cannot silently skip it, and stops at the first failure. `all` runs
it after the phase-1 stack is down unless `CI_FULL=0`. Each later phase appends
its own test to the list. Phase gates own a separate Compose project and port
range, so they never share the phase-1 stack. There are ten gates as of phase 9.

`test:migrations:db` restores the newest `backend/backups/*.dump.enc` into a
disposable database and therefore needs `BACKUP_ENCRYPTION_KEY_FILE` when a
backup exists; without a backup it prints `SNAPSHOT=seeded` and proves
migrations on a fresh database only. Set `BACKUP_DIR` to an empty directory to
force the seeded path deliberately. A missing key for an existing backup fails
closed rather than silently skipping the restore.

`test:dr` runs the heartbeat and key-rotation tests, then the clean-environment
rehearsal when an encrypted backup and readable `BACKUP_ENCRYPTION_KEY_FILE`
exist. It needs the API image recorded by a prior `build`; without a backup it
prints `DR_REHEARSAL=SKIP` and `RESULT=SKIP` instead of pretending to prove a
restore (a key path that is set but unreadable fails closed), and `DR_REQUIRE=1` turns a skip into a failure. `verify` fails when a gate prints `RESULT=SKIP`; use `CI_FULL=0` for a
no-verify smoke on a clean checkout, and provide a backup plus readable key for
the full gate. `DR_REQUIRE=1` makes a direct `test:dr` skip fatal as well. The rehearsal uses its own
`tillsamanas-dr` project and port (default 4330), removes its volumes and
artifact copies on failure too, and writes `.ci/dr-rehearse-summary.txt`.

```bash
bash backend/scripts/ci/run.sh verify
VERIFY_TESTS=test:two-replica bash backend/scripts/ci/run.sh verify
VERIFY_TESTS=test:does-not-exist bash backend/scripts/ci/run.sh verify  # exit 1
```

That last command is the gate's own negative control: a missing test is a
failure, not a skipped check.

## What the smoke proves

Through `http://127.0.0.1:4100` (nginx), the script checks:

- `/api/health` and `/api/ready` (ready means a live database), not just a
  listening socket;
- the web root on `http://127.0.0.1:3444` returns HTML **and contains at least
  one of the public event titles returned by the anonymous feed**; taking the
  titles from the API avoids a hardcoded seed value, and only a successful Next
  server fetch through `API_INTERNAL_URL` can put them in the HTML; the
  fallback-empty path in `serverApi.ts` cannot produce them;
- register creates a real account and returns an access token;
- login returns an access token for that account;
- the token authenticates `/api/v1/users/me` with the same email;
- the same `/api/v1/events?tab=my_events` URL returns seeded public events
  anonymously (`count > 0`) but zero rows for the fresh authenticated account;
  `tab=my_events` is applied only when optionalAuth resolves a member, so
  dropping the Authorization header changes the payload (and also loses the
  `Cache-Control: private, no-store` authenticated response).

### Negative tests (why these checks can fail)

Run these against the disposable stack; they are expected to exit 1. The first
restores the fallback-empty web path, the second removes the token from the
feed request while leaving the rest of the flow intact.

```bash
WEB_API_INTERNAL_URL=http://127.0.0.1:9/api/v1 CI_LOG=0 bash backend/scripts/ci/run.sh smoke
CI_SMOKE_DROP_AUTH=1 CI_LOG=0 bash backend/scripts/ci/run.sh smoke
```

Expected failures:

```text
[ci] smoke FAILED: web / did not render any public API event title (...); server-side API fallback is broken
[ci] smoke FAILED: authenticated my_events feed must be empty for this account, got count 3
```

The two-replica gate also probes `/api/ready` from inside both containers on
every pass, not only Docker's (retrying) health status. To prove a dead database
cannot satisfy it:

```bash
KEEP_STACK=1 CI_LOG=0 bash backend/scripts/ci/run.sh all
docker stop tillsamanas-ci-postgres-1
HEALTH_WAIT_SECONDS=15 CI_LOG=0 bash backend/scripts/ci/run.sh health  # exit 1, "found 0 of 2"
docker start tillsamanas-ci-postgres-1
HEALTH_WAIT_SECONDS=120 CI_LOG=0 bash backend/scripts/ci/run.sh health # exit 0
bash backend/scripts/ci/run.sh down
```

Run `bash backend/scripts/ci/run.sh down` after any failing smoke; a failing
check is not a license to leave the stack or volumes behind.

The cross-replica Socket.IO checks (delivery, read receipt, hidden-message
suppression across two replicas) are deliberately outside this smoke: they need
two addressable replicas, which `deploy.replicas` does not provide. They live in
the phase-2 gate instead — see the next section.

## Phase 2 gate: two real replicas

`backend/test/two-replica/` is an isolated Compose project (ports **4210** LB,
**4212** api-a, **4213** api-b, **4214** Postgres). `api-a` builds the runner
image; `api-b` reuses the same `tillsamanas-two-replica-api:local` tag with
`pull_policy: never`, and the runner asserts both containers report the same
image ID before any socket assertion. The LB uses the same sticky rule as
production (`hash $binary_remote_addr consistent`).

```bash
npm run test:two-replica                # gate: positive + negative control
npm run test:two-replica -- --no-redis  # demo: must fail
```

Positive path: `/api/health` names the answering process (`instance`), three
requests from one client stay on one replica, and a real Socket.IO client does
the polling handshake then websocket upgrade through the LB on that same
instance. Two sockets then connect **directly** to api-a and api-b, join one
conversation, and a `send_message` on api-a must arrive exactly once on api-b
(the Redis adapter), followed by a read receipt written by api-b and visible in
the shared database. A message hidden directly in Postgres must vanish from
history, preview and unread count on the other replica, and retrying its
`clientMessageId` must not re-emit or duplicate it (REST answers 410).

Negative path: both APIs are recreated with `REDIS_URL` empty and the same
delivery assertion must now fail — Alice still receives her own frame on api-a
(the send and local broadcast work), Bob receives nothing on api-b. The runner
requires both a non-zero exit and the `NEGATIVE_CONTROL_CONFIRMED` marker, so a
container that failed to boot cannot masquerade as a passing control.

Current limits: no browser, no email flow (the worker is off), and TLS is
terminated upstream in production, not by this stack. The test uses two
explicit services; production's single service name with multiple A records
(`deploy.replicas`) is not reproduced, so service-discovery routing remains a
production-only risk that this gate cannot cover.

## Phase 5 gate: retention

`npm run test:retention` starts a disposable PostgreSQL on port **55634**
(override with `RETENTION_TEST_DB_PORT`), applies every migration including the
phase-5 retention indexes, and runs `scripts/retention/run.ts` against database
`tillsamanas_retention_test`. The suite refuses any other database name and
never touches the developer's database. It proves the strict cutoff boundary,
dry-run counts with zero deletes, a real run and its idempotent second run, the
transactional advisory lock with a second process, the existing
`pruneOldComplaints()` path, and that `Report` evidence, `EmailSuppression`,
`ModeratorAuthEvent` and PENDING/SENDING outbox rows are not touched. It also
runs a child process with `RETENTION_DRY_RUN=1` and one with an invalid window
(`RETENTION_SESSION_DAYS=0` must fail closed). The container is removed on
success and failure.

```bash
cd backend
npm run test:retention
npm run retention            # operator dry-run report
npm run retention -- --apply # real run
```

## Phase 9 gate: email canary and bounce

`npm run test:mail` is self-contained: it starts a disposable PostgreSQL on
port **55636** (override with `MAIL_TEST_DB_PORT`), applies every migration,
starts the real API on **55637** (override with `MAIL_TEST_API_PORT`) with
`MAIL_TRANSPORT=file`, and runs `scripts/e2e/email-launch-gate.ts`. It never
touches the developer's database, API or mail directory.

The suite proves verification/reset and member mail behavior, then the phase-9
additions: one canary per UTC day with a real file-inbox delivery and
`tillsamanas_email_canary_age_seconds`; pending is quiet while missing/stale/FAILED
canary states and their edge-triggered cooldown are alert-worthy; an append-only
`EmailBounce` event that dedupes
a provider retry and counts a second bounce; the 24h bounce count/rate and
volume-aware alert policy; and the 30-day prune boundary. A source invariant
fails the gate if `server.ts` stops starting the canary or `opsMonitor.ts`
stops pruning bounces.

```bash
cd backend
npm run test:mail
```

No provider account is needed. SPF/DKIM/DMARC alignment and Gmail/Outlook inbox
placement remain external Staging-day checks, not claims of this gate.

## Environment fixture

`backend/.env.ci` contains only fake values. It is committed on purpose: the
Compose stack runs the API with `NODE_ENV=production`, so the fixture must satisfy
the production gates in `backend/src/config/index.ts` (mail, https public URLs,
Sentry, ops webhook, moderation allowlist/trusted proxy, safety owner). A missing
gate makes the API refuse to boot, which is the intended fail-closed behaviour.
`run.sh config` also compares the fixture with the resolved
`services.backend.environment`.

Never put a real key, DSN, webhook URL or credential in this file. The real
`backend/.env` stays local and untracked.

## Artifact contract

- **API image identity:** `build` records local image IDs. A registry digest is
  recorded only when a later phase pushes to a registry; "promoted by digest" is
  the target policy, not a current artifact.
- The **web image is environment-specific**: `NEXT_PUBLIC_*` values are baked at
  build time, so it is rebuilt with the target environment's build args. Its
  digest is meaningful only for that environment.
- The **nginx image comes from `docker-compose.yml`** (`nginx:1.27.3-alpine`,
  required for the upstream `resolve` parameter); `nginx -t` derives it from
  Compose, so a tag bump cannot make the check test a different image.
- The web service receives `ALLOW_LOCALHOST_SITE_URL` at runtime as well as
  build time; `next start` re-evaluates the production origin guard per request.
  Compose defaults it to `0`; only the CI fixture (or an explicit local `.env`)
  sets `1`.
- Server components use `API_INTERNAL_URL` (`http://lb/api/v1` in CI), not the
  browser's `NEXT_PUBLIC_API_URL`; the web page renders real API data from
  inside the compose network and the smoke asserts a seeded title in that HTML.
- The demo seed is destructive by design (`SEED_DEMO_DATA=1`,
  `ALLOW_DESTRUCTIVE_SEED=1`). `run.sh` invokes it only against the isolated
  `tillsamanas-ci` database after migrations; the developer's local database and
  `backend/uploads` are never passed to that command.
- CI writes uploads to the `ci_uploads` named volume (`UPLOADS_SOURCE` in
  `.env.ci`), never to the developer's `backend/uploads` bind. `run.sh config`
  asserts the resolved `/app/uploads` mount is that volume.
- The backend healthcheck uses `/api/ready` (not `/api/health`), so “healthy”
  means the database is reachable. `assert_backend_replicas` checks the
  effective healthcheck in each running container *and* in its image, fails
  closed if `.ci/image-ids.txt` is missing, requires the container image ID to
  match that recorded build, and probes `/api/ready` from inside each container.
  The smoke requires two passing replicas before the flow and re-checks both
  after it. `all` includes this gate; the standalone `health` command only runs
  the gate against an already-running stack.
- `check-context.mjs` gates the `.dockerignore` rules for every local-only path;
  post-build image checks confirm none of them reached the filesystem.
- `all` starts with a guarded `down -v` and asserts a clean start; it ends by
  asserting zero CI containers and volumes.

## Current limits (phase 1)

- The smoke creates one account per run in the disposable CI database and
  loads the repo demo seed. It does not exercise email delivery:
  `EMAIL_WORKER=off` and the provider is a fake `ci.invalid` endpoint.
- The web assertion is server-rendered HTML, not browser interaction, hydration
  or Socket.IO.
- The phase-1 `migrate` check uses a fresh CI database. Phase 3 adds
  `test:migrations` (baseline + destructive/expand-contract linting) and
  `test:migrations:db` (restore a real backup, apply migrations, probe, smoke).
  Phase 4 adds `test:backup` (freshness, artifact guards and offsite-retention)
  and `test:dr` (heartbeat + key rotation + a clean-environment rehearsal).
  Phase 5 adds `test:retention` (boundary/idempotence/dry-run/lock and complaint
  ownership), Phase 6 adds `test:metrics` (metrics + web scrub), Phase 7 adds
  `test:e2e:security` (account security + rate-limit proof) and Phase 8 adds
  `contract:check` (OpenAPI snapshot, breaking diff, allowlist expiry and route
  coverage); `verify` runs all ten recorded gates and fails if one of them skips.
