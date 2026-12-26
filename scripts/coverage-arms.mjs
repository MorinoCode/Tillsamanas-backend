#!/usr/bin/env node
/**
 * Verify or regenerate docs/coverage-arms.md from the last coverage run.
 *
 *   cd backend && npm run test:coverage && npm run coverage:arms
 *   cd backend && npm run test:coverage && npm run coverage:arms:check
 *
 * `--check` renders the document in memory and compares it with the committed
 * file. CI uses that mode, so stale coverage documentation fails the build
 * without depending on `git diff` or the host's line endings.
 *
 * The gate is 100% on every metric. This script additionally recomputes the
 * branch, statement and function slots from coverage-final.json and compares
 * them with the summary, so a summary that hides an unmapped slot still fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.resolve(HERE, '..');
const FINAL = path.join(BACKEND, 'coverage/coverage-final.json');
const SUMMARY = path.join(BACKEND, 'coverage/coverage-summary.json');
const TEST_RESULTS = path.join(BACKEND, 'coverage/test-results.json');
const BASELINE = path.join(BACKEND, 'coverage-baseline.json');
const OUT = path.join(BACKEND, 'docs/coverage-arms.md');
const CHECK = process.argv.includes('--check');

/**
 * Every ignore directive permitted in measured source, with its proof.
 * The backend currently needs none: dead constructs are removed, and the one
 * V8 reporting artifact was reshaped rather than suppressed. The list stays so
 * a future justified exclusion has one auditable place to live.
 */
const EXCLUDED = [];

/**
 * Uncovered arms from the previous pass and how they were closed. They cannot
 * be located in the current source, so this is a permanent audit trail rather
 * than a live table.
 */
const REMOVED = [
  {
    file: 'src/services/moderatorMfa.ts',
    construct: 'base32 decode `if (index < 0) throw`',
    why: 'normalization leaves only A-Z2-7, so indexOf can never be negative',
  },
  {
    file: 'src/services/moderatorMfa.ts',
    construct: 'base32 final-group `if (bits > 0)`',
    why: 'the final group is now appended unconditionally and trimmed to the encoded length; an equivalence check compared the old and new encoders for every length 0-64',
  },
  {
    file: 'src/services/moderatorNetwork.ts',
    construct: 'IPv6 `if (parts.length !== 8)`',
    why: 'the parts array is built as head + padding + tail, so its length is exactly eight by construction',
  },
  {
    file: 'src/services/notifications.ts',
    construct: 'second `if (user.deletedAt) continue` over deliveries',
    why: 'the transaction loop already excludes deleted users before pushing a delivery',
  },
  {
    file: 'src/services/eventVisibility.ts',
    construct: '`redactEventText(event.title, event) ?? event.title`',
    why: 'the title is required and redaction preserves strings, so the fallback cannot be selected',
  },
  {
    file: 'src/modules/reports/reports.controller.ts',
    construct: '`evidence ?? undefined`',
    why: 'profile, message and event targets all assign evidence before the report write',
  },
  {
    file: 'src/utils/routeLabel.ts',
    construct: '`${mount}${routePath}` || \'unmatched\'',
    why: 'a non-empty mount makes the template literal non-empty, so the fallback is dead',
  },
  {
    file: 'src/utils/timeout.ts',
    construct: '`if (timer) clearTimeout(timer)`',
    why: 'the Promise executor assigns the handle synchronously, before the finally callback can run',
  },
  {
    file: 'src/modules/invites/invites.controller.ts',
    construct: 'V8 synthetic branch for `if (!conversation)` with a throw-only path',
    why: 'the fallback is now expressed as `??=` with a ternary, so every executed path has a real location',
  },
];

const PASS_NOTES = {
  'all-branches integration pass': `### What changed in this pass

- Merged the member-MFA, moderation member search, moderation-console split,
  staging-stack and nightly-integration branches into main.
- Member MFA adds eight auth endpoints and its controller/service suite; the
  contract covers 97 operations. The unit suite is now 953 tests in 68 files,
  with 100% statements, branches, functions and lines and no new ignore
  directive.`,
  'sign out all devices pass': `### What changed in this pass

- \`POST /auth/logout-all\` now returns the revoked session count, clears the
  refresh cookie, closes every socket owned by the member (including the
  caller) and records a \`SESSIONS_REVOKED\` security event. Controller tests
  cover both the attached and absent socket server, the cookie response and the
  failure path.
- The security-settings UI drives that endpoint behind a described, focus-trapped
  confirmation dialog. Its 500/network state keeps the session and shows one
  inline alert; an unresolved 401 after refresh is surfaced as an expired
  current session, never as an all-devices success. Unit tests cover both send
  guards, the stale list generation, refresh-and-retry and every outcome arm.
- Six tests close the remaining measured arms in the appeal error page, the
  console locale query array and the pending-date formatter. No coverage ignore,
  threshold change or file exclusion was added; all measured totals are 100%.`,
  '100% coverage closure pass': `### What changed in this pass

- Nine uncovered constructs were removed rather than suppressed: the eight
  previously documented unreachable arms and one V8 synthetic branch in
  \`invites.controller.ts\`. The four uncovered statements lived inside those
  constructs and were removed with them; the net statement and line totals
  nevertheless rose because the new OpenAPI module is measured and adds lines.
- \`moderatorMfa\` keeps a general base32 encoder without a padding branch: the
  final group is appended unconditionally and the result is trimmed to
  \`ceil(bits / 5)\`. A throwaway equivalence check compared the old and new
  encoders for 200 random buffers at every length from 0 to 64 bytes before
  the old branch was deleted.
- \`tests/unit/prisma-config.test.ts\` now covers both sides of the
  \`NODE_ENV === 'development'\` log-level choice by re-importing the module with
  a mocked \`@prisma/client\`. No other test-only production seam was added.
- The OpenAPI document now describes every mounted operation. Its longer module
  moves the statement, function and line denominators; every line is created by
  the module import that \`tests/unit/app.test.ts\` exercises, and the coverage
  gate still requires all of them.
- The gate in \`vitest.config.mts\` was raised from 99.90 statements / 99.30
  branches / 100 functions / 100 lines to 100 / 100 / 100 / 100. No threshold
  was lowered, no file was excluded from measurement, and no test was skipped.`,
  'refresh cookie migration pass': `### What changed in this pass

- Added the opt-in refresh-cookie migration: cookie parsing and serialization,
  cookie rotation, cookie/body mismatch rejection, Origin plus
  \`X-Requested-With\` checks, and cookie clearing on logout, logout-all,
  password reset and account deletion.
- The new controller and helper branches are covered by
  \`tests/controllers/auth-cookie.test.ts\`, including no-credential refresh,
  unrelated cookies, malformed percent escapes, replay, CSRF and the native
  body path, plus flag-off assertions that no cookie is set. No coverage
  ignore directive was added and no threshold or file exclusion changed.
- The branch, statement and line totals rose with the new measured code and
  tests; all remain at 100%. The frontend cookie-mode branches are measured in
  the website gate, not here.`,
  'refresh rotation grace and reuse pass': `### What changed in this pass

- Added the server-side rotation grace: a session keeps the previous token hash
  and an AES-256-GCM sealed copy of the token the winning rotation issued, so a
  concurrent tab receives the identical token instead of performing a second
  rotation that could overwrite the shared cookie. A replay outside the window
  revokes the session family, writes \`REFRESH_REUSE_DETECTED\` and alerts an
  operator.
- The new branches are covered by \`tests/unit/sessions-devices.test.ts\`
  (identical replay inside grace, reuse revocation and alert, unreadable or
  missing sealed material, disabled grace, lost conditional update) and by
  \`tests/controllers/auth-cookie.test.ts\` (two cookie requests receive one
  identical token). No coverage ignore directive, threshold change or file
  exclusion was added.`,
  'deterministic refresh token pass': `### What changed in this pass

- Grace is now explicitly a cookie-path policy: \`rotateSession(..., allowGrace)\`
  is true only when the request presented the shared browser cookie. The
  body/native path keeps its pre-grace contract (a retired token is a quiet 401,
  no second rotation and no revocation), and \`REFRESH_ROTATION_GRACE_SECONDS=0\`
  is a true rollback (strict 401 without revoke or alert).
- Replaced the sealed-copy grace with deterministic generation-tagged tokens:
  the token is \`t1.<sessionId>.<generation>.<hmac>\` and the row stores only
  its SHA-256 hash plus the generation. A token from any older generation is
  therefore attributable to its session, so reuse is detected at any distance
  from the current token, not only one rotation back; the current token is
  recomputed for an in-grace retry, so no live token is stored at rest.
- The \`clearExpiredRefreshGrace\` maintenance sweep was removed with the
  sealed column it existed for; the opsMonitor boundary list no longer contains
  it.
- The parser accepts only the canonical generation encoding and rejects a
  deterministic-shaped token with a bad MAC before any database lookup; reuse
  revocation audits and alerts only when its conditional update actually
  revoked the row, so two concurrent replays produce one event.
-   \`tests/unit/sessions-devices.test.ts\` covers derived rotation, the identical
  concurrent answer, reuse two generations back, post-grace replay, disabled
  grace, lost-update recovery, key-rotation fail-closed, legacy-token upgrade,
  invalid MAC, future generation and a failing ops alert. No coverage ignore
  directive, threshold change or file exclusion was added.`,
  'runtime auth deployment policy pass': `### What changed in this pass

- Added one runtime source of truth for the refresh transport. The API reads
  \`src/config/authDeploymentPolicy.json\` and publishes the enforced transport,
  cookie attributes (SameSite/Secure/HttpOnly/Path) and credentialed-CORS
  decision from \`GET /api/v1/auth/capabilities\`; the website resolves that
  capability at boot and no longer has a cookie build flag. Production boot
  refuses a cross-site, non-HTTPS or non-CORS cookie configuration with
  \`AUTH_DEPLOYMENT_REFUSED\`.
- Added the dependency-free release gate \`scripts/deploy/check-auth-deployment.mjs\`
  (\`npm run deploy:check\`) plus the \`deployment-config\` CI job. It parses the
  same policy file, fails on cross-site SameSite=Strict cookie mode and on a
  missing web origin in credentialed CORS, and compose runs it as a one-shot
  service that the backend depends on. Negative runs were executed, not just
  asserted.
- Added unit/controller coverage for the policy, capability payload, production
  guard and cookie attributes, plus browser proofs: the cookie suite runs
  against an API with \`AUTH_REFRESH_COOKIE=1\` and a web build with no cookie
  flag, and a deliberate-mismatch spec proves both API-on/web-body and
  API-off/web-cookie refuse sign-in with a deployment banner and leave no
  refresh credential. A separate real-browser proof runs a cookie API whose
  \`CORS_ORIGIN\` excludes the web origin and asserts the browser blocks the
  capability. A trailing slash, path or query in CORS is refused by the gate,
  boot guard and runtime config instead of being normalized into a false pass;
  production body mode also requires explicit web CORS and https public URLs.
  Private suffixes such as github.io are in the policy list. The shared cookie
  policy is validated at boot as well as in the gate. No coverage ignore
  directive, threshold change or file exclusion was added.`,
  'auth observability pass': `### What changed in this pass

- Added member-auth counters for refresh outcomes (rotated, replayed,
  rejected, reuse), 401 responses, CSRF rejections, cookie/body mismatches and
  detected reuse. Labels are fixed outcomes only; no member, session, token,
  email or origin is a metric label.
- Added the 50%/20-attempt refresh-failure interval alert and kept the existing
  immediate reuse page. The real metrics acceptance suite proves the counters,
  the alert policy and that a refresh token never appears in the request log,
  rejection body or scrape text.
- Added a profile export test for a malformed notification payload, closing the
  one line that the previous full run did not exercise. No source ignore
  directive, threshold change or file exclusion was added.`,
  'moderator console cookie pass': `### What changed in this pass

- The moderation console no longer stores its moderator JWT in
  \`sessionStorage\`. MFA sets an HttpOnly, SameSite=Strict cookie scoped to
  \`/api/v1/moderation\`; console fetches send \`X-Requested-With: fetch\` and
  cookie-authenticated mutations must match Origin/Host. Bearer tokens remain
  for explicit non-browser clients.
- The cookie parser, CSRF predicate, invalid-cookie clearing, login cookie
  attributes and console script are covered by middleware, controller and
  shell tests. No coverage ignore directive, threshold change or file exclusion
  was added.`,
  'absolute idle session cap pass': `### What changed in this pass

- Member sessions now carry a fixed \`absoluteExpiresAt\` and a moving
  \`idleExpiresAt\`. The access middleware and refresh rotation reject either
  cap; refresh can extend idle but never absolute, and the cookie path clears
  the cookie on rejection.
- The new branches are covered by middleware state tests, session creation and
  rotation tests, cookie refresh rejection, and config bounds. No coverage
  ignore directive, threshold change or file exclusion was added.`,
  'session management ui pass': `### What changed in this pass

- Session revocation now closes the matching live socket: a single revoke
  disconnects only that session, revoke-others keeps the caller, and both skip
  socket work when no server is attached. The adapter failure is contained and
  logged instead of failing the revocation response.
- Revoking the current session clears the refresh cookie on the response, so a
  cookie deployment cannot keep a dead credential after sign-out.
- The new branches are covered in \`tests/controllers/accountSecurity.test.ts\`
  (single, others, current-cookie, no-socket) and
  \`tests/services/chat-gateway.test.ts\` (only, keep, adapter failure). No
  coverage ignore directive, threshold change or file exclusion was added.`,
  'shared deployment boundary pass': `### What changed in this pass

- Replaced the gate's second implementation and the last-two-labels fallback
  with one shared plain-ESM module, \`src/services/authDeploymentBoundary.mjs\`.
  The release gate, production boot guard and capability endpoint all call it;
  the TypeScript file is now only the bundled-policy binding.
- The site boundary is fail-closed: \`sites\` names registrable domains shared
  by subdomains and \`multiLabelPublicSuffixes\` names hosting boundaries. An
  origin that matches neither returns \`null\`, and cookie mode refuses it with
  an actionable policy-entry message. There is no silent last-two-labels
  fallback for an unknown private suffix.
- Added the \`deployment-browser\` CI job and
  \`website/scripts/run-deployment-browser-proofs.sh\`, which runs the cookie,
  both mismatch and CORS proof against real API/web processes. The CORS spec
  now first asserts the capability is reachable, and the proof runs it once
  more with the API stopped to prove that assertion fails.
- The shared \`.mjs\` module is included in the measured source. Its 128 branch
  slots are at 100% through direct policy tests for longest-match ordering,
  missing policy lists, invalid origins and the production CORS fallback. No
  coverage ignore directive, threshold change or file exclusion was added.`,
  'read-only console consolidation pass': `### What changed in this pass

- The admin app is now the one canonical operations desk. The API console is a
  read-only break-glass view: the re-authentication strip, decision note, hide
  checkbox and confirm dialog were removed, together with every mutating call
  except sign-in, MFA and sign-out.
- One new unit test pins that contract: three POST literals, only the three auth
  routes, and no resolve, dismiss, approve, reject, accept, suspend or revoke
  call in the shell. The existing browser cases now assert the missing decision
  controls and that opening a report, host review or appeal sends no mutation.
- No production branch, threshold or file exclusion changed; the measured
  totals stay at 100% and the test count rises by one.`,
  'attendance history pass': `### What changed in this pass

- Phase 2a adds the append-only \`AttendanceRecord\` table with a
  \`BEFORE UPDATE OR DELETE\` trigger for every role. Direct joins, host
  approvals, invite acceptance that yields an approved place, and cancellations
  of an approved RSVP append \`JOINED\` or \`CANCELLED\` inside the same
  transaction; a pending request, a decline, a duplicate join, and a host
  leaving their own event write nothing. Cancel takes the same event advisory
  lock as approval and re-reads the status inside it, so an approval that lands
  mid-request still appends \`CANCELLED\`.
- The host-only decision context now carries \`attendance\`: joined and cancelled
  counts, late cancellations (under 24 hours before start), and up to five
  recent cancellations with the event date, the recorded cancellation time and
  lead time only. No event title is exposed. The member export includes the
  member's own rows.
- New service tests, controller assertions and modal tests cover both sides of
  every new branch; the measured totals stay at 100% and the test count rises by
  five.`,
  'MFA removal reconciliation pass': `### What changed in this pass

- The worktree removed member MFA/passkey and moderator MFA services, routes,
  controllers, Swagger entries and setup; this pass finished aligning the tests,
  inventory, authorization matrix, OpenAPI snapshot and docs with that
  password-only state. The delta above spans every uncommitted change since the
  attendance-history baseline, not only this reconciliation.
- The Android WebAuthn origin infrastructure is kept: src/services/webauthnOrigins.ts
  derives android:apk-key-hash:<unpadded base64url SHA-256> origins from the
  comma-separated colon-hex fingerprints in ANDROID_CERT_SHA256, and
  config.webauthn.expectedOrigins lists the web origin plus those Android
  origins (a malformed entry refuses boot). Explicit WEBAUTHN_RP_ID and
  WEBAUTHN_ORIGIN values are now validated at boot as a bare hostname and an
  exact http(s) origin, and .env.example leaves them empty so PUBLIC_WEB_URL
  defaults apply. No passkey verification route is mounted, so Android passkeys
  cannot complete a ceremony until those routes return and use expectedOrigins.
- Moderation login/reauth tests now cover password-only login, browser-console
  cookie responses, new-IP audit/alert, credential rotation and reauth; the
  member-security tests assert the remaining session, erasure, email-change and
  auth race behaviour. New tests cover the refresh no-session branch, revoking
  the current moderator session (cookie clear), re-rendering an appeal message
  error with full suspension context and re-approving a rejected host-invite
  attendee. An unreachable refresh branch was removed from the controller.
  No ignore directive, threshold or file exclusion changed; the measured totals
  stay at 100%.`,
};

const HINT = /(?:istanbul|[cv]8|node:coverage)\s+ignore\s+(if|else|next|file|start|stop)\b/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function relative(file) {
  return path.relative(BACKEND, file).split(path.sep).join('/');
}

/** Compare content, not the host's newline or trailing-space choices. */
function canonical(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n+$/, '\n');
}

function readGates() {
  const text = fs.readFileSync(path.join(BACKEND, 'vitest.config.mts'), 'utf8');
  const value = (key) => (text.match(new RegExp(`${key}:\\s*([\\d.]+)`)) || [])[1] || 'missing';
  return {
    statements: value('statements'),
    branches: value('branches'),
    functions: value('functions'),
    lines: value('lines'),
  };
}

function assertSnapshot(snapshot, name) {
  for (const key of ['branches', 'statements', 'functions', 'lines']) {
    const row = snapshot[key];
    if (
      !row ||
      !Number.isFinite(row.covered) ||
      !Number.isFinite(row.total) ||
      row.total <= 0 ||
      row.covered < 0 ||
      row.covered > row.total
    ) {
      fail(`coverage-baseline.json has an invalid ${name}.${key} row.`);
    }
  }
  if (!Number.isFinite(snapshot.tests) || !Number.isFinite(snapshot.files)) {
    fail(`coverage-baseline.json needs numeric ${name}.tests/files totals.`);
  }
  if (typeof snapshot.label !== 'string' || snapshot.label.trim().length === 0) {
    fail(`coverage-baseline.json needs a label for ${name}.`);
  }
  if (typeof snapshot.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(snapshot.date)) {
    fail(`coverage-baseline.json needs a YYYY-MM-DD date for ${name}.`);
  }
}

function assertRolledForward(rolled, summary, results) {
  for (const key of ['branches', 'statements', 'functions', 'lines']) {
    if (
      rolled[key].covered !== summary[key].covered ||
      rolled[key].total !== summary[key].total
    ) {
      fail(`coverage-baseline.json after.${key} is stale. Roll it forward to this pass.`);
    }
  }
  if (rolled.tests !== results.numTotalTests || rolled.files !== results.testResults.length) {
    fail('coverage-baseline.json after tests/files are stale. Roll it forward.');
  }
}

function countUncovered(artifact) {
  const totals = {
    branches: { covered: 0, total: 0, gaps: 0, ignored: 0 },
    statements: { covered: 0, total: 0, gaps: 0, ignored: 0 },
    functions: { covered: 0, total: 0, gaps: 0, ignored: 0 },
  };
  for (const data of Object.values(artifact)) {
    for (const [id, meta] of Object.entries(data.branchMap || {})) {
      const counts = data.b[id] || [];
      const slots = Math.max(counts.length, meta.locations?.length || 0);
      for (let index = 0; index < slots; index += 1) {
        const count = counts[index] ?? 0;
        totals.branches.total += 1;
        if (count > 0) totals.branches.covered += 1;
        else if (count < 0) totals.branches.ignored += 1;
        else totals.branches.gaps += 1;
      }
    }
    for (const [id, meta] of Object.entries(data.statementMap || {})) {
      const count = data.s?.[id] ?? 0;
      totals.statements.total += 1;
      if (count > 0) totals.statements.covered += 1;
      else if (count < 0) totals.statements.ignored += 1;
      else totals.statements.gaps += 1;
      void meta;
    }
    for (const [id, meta] of Object.entries(data.fnMap || {})) {
      const count = data.f?.[id] ?? 0;
      totals.functions.total += 1;
      if (count > 0) totals.functions.covered += 1;
      else if (count < 0) totals.functions.ignored += 1;
      else totals.functions.gaps += 1;
      void meta;
    }
  }
  return totals;
}

function assertTrustworthy(computed, summary) {
  for (const key of ['branches', 'statements', 'functions']) {
    if (
      computed[key].covered !== summary[key].covered ||
      computed[key].total !== summary[key].total
    ) {
      fail(
        `coverage-final.json disagrees with coverage-summary.json for ${key}: ` +
          `artifact ${computed[key].covered}/${computed[key].total}, ` +
          `summary ${summary[key].covered}/${summary[key].total}.`
      );
    }
    if (computed[key].gaps > 0) {
      fail(`${computed[key].gaps} uncovered ${key} slot(s) remain; the 100% gate is not truthful.`);
    }
    if (computed[key].ignored > 0 && EXCLUDED.length === 0) {
      fail(`${computed[key].ignored} ignored ${key} slot(s) exist with no documented exclusion.`);
    }
  }
}

function scanDirectives() {
  const found = [];
  const roots = [path.join(BACKEND, 'src')];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (entry.name.endsWith('.ts')) {
        fs.readFileSync(target, 'utf8')
          .split(/\r?\n/)
          .forEach((text, index) => {
            const match = text.match(HINT);
            if (match) {
              found.push({ file: relative(target), line: index + 1, hint: match[1] });
            }
          });
      }
    }
  };
  for (const root of roots) if (fs.existsSync(root)) visit(root);
  return found;
}

function assertExclusions() {
  const found = scanDirectives();
  for (const entry of EXCLUDED) {
    const key = `${entry.file}:${entry.line}`;
    const actual = found.find((row) => row.file === entry.file && row.line === entry.line);
    if (!actual || actual.hint !== entry.hint) {
      fail(`Missing or mismatched exclusion proof at ${key} (expected v8 ignore ${entry.hint}).`);
    }
  }
  for (const row of found) {
    if (!EXCLUDED.some((entry) => entry.file === row.file && entry.line === row.line)) {
      fail(`Undocumented ignore directive at ${row.file}:${row.line}.`);
    }
  }
  return found;
}

if (!fs.existsSync(FINAL) || !fs.existsSync(SUMMARY)) {
  fail('coverage artifacts missing. Run `npm run test:coverage` first.');
}
if (fs.statSync(FINAL).mtimeMs < fs.statSync(SUMMARY).mtimeMs - 5000) {
  fail('coverage-final.json is older than coverage-summary.json. Run `npm run test:coverage`.');
}
if (!fs.existsSync(TEST_RESULTS)) {
  fail('coverage/test-results.json missing. Run `npm run test:coverage` first.');
}

const summary = JSON.parse(fs.readFileSync(SUMMARY, 'utf8')).total;
const coverage = JSON.parse(fs.readFileSync(FINAL, 'utf8'));
const results = JSON.parse(fs.readFileSync(TEST_RESULTS, 'utf8'));
if (!fs.existsSync(BASELINE)) {
  fail('coverage-baseline.json missing. The pass record needs a checked-in baseline.');
}
const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
if (!Array.isArray(baseline.history) || baseline.history.length < 2) {
  fail('coverage-baseline.json needs a history with at least two passes.');
}
const previous = baseline.history[baseline.history.length - 2];
const rolled = baseline.history[baseline.history.length - 1];
assertSnapshot(previous, 'history[-2]');
assertSnapshot(rolled, 'history[-1]');
assertRolledForward(rolled, summary, results);

if (fs.statSync(TEST_RESULTS).mtimeMs < fs.statSync(FINAL).mtimeMs - 5000) {
  fail('coverage/test-results.json is older than coverage-final.json. Run `npm run test:coverage`.');
}

const gates = readGates();
for (const metric of ['statements', 'branches', 'functions', 'lines']) {
  if (gates[metric] !== '100') {
    fail(`The ${metric} gate is ${gates[metric]}, not 100.`);
  }
  if (summary[metric].covered !== summary[metric].total) {
    fail(`${metric} is ${summary[metric].covered}/${summary[metric].total}, not 100%.`);
  }
}

const computed = countUncovered(coverage);
assertTrustworthy(computed, summary);
const directives = assertExclusions();

const notes = PASS_NOTES[rolled.label];
if (!notes) {
  fail(
    `No pass notes for baseline label "${rolled.label}". Add a PASS_NOTES entry ` +
      'describing what changed before regenerating the inventory.'
  );
}

const pct = (row) =>
  `${row.covered}/${row.total} (${Math.floor((row.covered / row.total) * 10000) / 100}%)`;
const signed = (value, digits = 0) => `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;
const gateText = `${gates.statements} / ${gates.branches} / ${gates.functions} / ${gates.lines}`;
const sourceFiles = Object.keys(coverage).length;
const removedRows = REMOVED.map(
  (entry) => `| \`${entry.file}\` | ${entry.construct} | ${entry.why.replace(/\|/g, '\\|')} |`
).join('\n');
const excludedRows = EXCLUDED.length
  ? EXCLUDED.map(
      (entry) =>
        `| \`${entry.file}\` | ${entry.line} | \`v8 ignore ${entry.hint}\` | ${entry.reason.replace(/\|/g, '\\|')} |`
    ).join('\n')
  : '| — | — | — | No ignore directive exists in measured source. |';

const document = `# Backend coverage arm inventory

Generated by \`scripts/coverage-arms.mjs\`. Regenerate with
\`npm run test:coverage && npm run coverage:arms\`; CI runs
\`npm run coverage:arms:check\` and fails if this file is stale. Do not hand-edit.
The shared policy is [\`docs/coverage-policy.md\`](../../docs/coverage-policy.md).

## Pass record: ${rolled.label} (${rolled.date})

Every figure below is read from the coverage, test-result and checked-in
baseline artifacts. \`coverage-baseline.json\` keeps the pass history: the
previous entry is the before pass (${previous.label}), and the last entry is
this pass, checked against these artifacts and rolled forward for the next one.

| Metric | Previous pass | This pass | Delta |
| --- | --- | --- | --- |
| Branches | ${pct(previous.branches)} | ${pct(summary.branches)} | ${signed(summary.branches.covered - previous.branches.covered)} (${signed((summary.branches.covered / summary.branches.total - previous.branches.covered / previous.branches.total) * 100, 2)}pp) |
| Statements | ${pct(previous.statements)} | ${pct(summary.statements)} | ${signed(summary.statements.covered - previous.statements.covered)} (${signed((summary.statements.covered / summary.statements.total - previous.statements.covered / previous.statements.total) * 100, 2)}pp) |
| Functions | ${pct(previous.functions)} | ${pct(summary.functions)} | ${signed(summary.functions.covered - previous.functions.covered)} (${signed((summary.functions.covered / summary.functions.total - previous.functions.covered / previous.functions.total) * 100, 2)}pp) |
| Lines | ${pct(previous.lines)} | ${pct(summary.lines)} | ${signed(summary.lines.covered - previous.lines.covered)} (${signed((summary.lines.covered / summary.lines.total - previous.lines.covered / previous.lines.total) * 100, 2)}pp) |
| Tests | ${previous.tests} in ${previous.files} files | ${results.numTotalTests} in ${results.testResults.length} files | ${signed(results.numTotalTests - previous.tests)} tests (${signed(results.testResults.length - previous.files)} files) |

The gate in \`vitest.config.mts\` is ${gateText}; it passed and none was
lowered. The coverage artifact covers **${sourceFiles}** source files.

## Current artifact

| Metric | Covered | Gate |
| --- | --- | --- |
| Statements | ${pct(summary.statements)} | 100% |
| Branches | ${pct(summary.branches)} | 100% |
| Functions | ${pct(summary.functions)} | 100% |
| Lines | ${pct(summary.lines)} | 100% |

Uncovered arms recomputed from \`coverage-final.json\`: **${computed.branches.gaps}**.
Ignored slots: **${computed.branches.ignored}**. Source ignore directives:
**${directives.length}**.

## Explicit exclusions

${excludedRows}

## Removed rather than excluded

These arms were uncovered in the previous pass. Each was either proven dead by
construction or replaced by a branch with a real source location; none was
suppressed with a coverage comment.

| File | Removed construct | Why it could not execute |
| --- | --- | --- |
${removedRows}

## Generator checks

- The summary must report exactly 100% for statements, branches, functions and
  lines, and the configured thresholds must all be 100.
- The branch, statement and function slots are recounted from
  \`coverage-final.json\`; a summary that hides an unmapped slot fails.
- Every ignore directive in \`src\` must appear in \`EXCLUDED\` with its line and
  hint. A new directive fails the run.
- \`coverage-baseline.json\` must end with this pass and match the artifacts;
  its previous entry supplies the before column.
- \`--check\` compares the rendered document with the committed file after
  normalizing line endings and trailing whitespace, so CI fails on stale
  documentation without relying on \`git diff\`.

${notes}
`;

if (CHECK) {
  if (!fs.existsSync(OUT)) {
    fail('docs/coverage-arms.md is missing. Run `npm run coverage:arms` and commit it.');
  }
  if (canonical(fs.readFileSync(OUT, 'utf8')) !== canonical(document)) {
    fail(
      'docs/coverage-arms.md is stale. Run `npm run test:coverage && npm run coverage:arms` ' +
        'and commit the regenerated inventory.'
    );
  }
  console.log(
    `coverage inventory is current (100% all metrics, ${EXCLUDED.length} documented exclusions, ${sourceFiles} files)`
  );
} else {
  fs.writeFileSync(OUT, document);
  console.log(
    `wrote ${path.relative(BACKEND, OUT)} (100% all metrics, ${EXCLUDED.length} documented exclusions, ${sourceFiles} files)`
  );
}
