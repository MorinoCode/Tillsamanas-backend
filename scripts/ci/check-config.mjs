/**
 * Proves that `backend/.env.ci` alone satisfies every production gate without
 * booting a container. Run through `node --import tsx` from the backend dir.
 *
 * The import happens from an empty temporary cwd on purpose: `src/config`
 * calls `dotenv.config()` for a developer `.env`, and a missing fixture key
 * must fail rather than be filled from that file.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '../..');
const envFile = process.env.CI_ENV_FILE || path.join(backendDir, '.env.ci');

const loaded = dotenv.config({ path: envFile, override: true });
if (loaded.error) {
  console.error(`[ci] cannot load ${envFile}: ${loaded.error.message}`);
  process.exit(1);
}

const required = [
  'JWT_SECRET',
  'CORS_ORIGIN',
  'PUBLIC_WEB_URL',
  'PUBLIC_API_URL',
  'MAIL_TRANSPORT',
  'MAIL_API_URL',
  'MAIL_API_KEY',
  'MAIL_WEBHOOK_SECRET',
  'MAIL_CANARY_TO',
  'MAIL_CANARY_DISABLED',
  'REPORT_NOTIFICATION_EMAIL',
  'SENTRY_DSN',
  'OPS_ALERT_WEBHOOK_URL',
  'MODERATOR_JWT_SECRET',
  'MODERATOR_MFA_KEY',
  'MODERATION_IP_ALLOWLIST',
  'MODERATION_TRUSTED_PROXY_IPS',
  'SAFETY_SLA_OWNER',
  'APPEAL_SECRET',
  'EMAIL_PREFERENCES_SECRET',
];
const missing = required.filter((key) => !process.env[key]?.trim());
if (missing.length > 0) {
  console.error(`[ci] ${envFile} is missing: ${missing.join(', ')}`);
  process.exit(1);
}

// `run.sh config` also passes the resolved Compose JSON. A future compose edit
// that stops forwarding a gate must fail here, not only at container boot.
const composePath = process.argv[2];
if (composePath) {
  let compose;
  try {
    compose = JSON.parse(fs.readFileSync(composePath, 'utf8'));
  } catch (error) {
    console.error(`[ci] cannot read ${composePath}: ${error.message}`);
    process.exit(1);
  }
  const rawEnvironment = compose.services?.backend?.environment;
  const environment = Array.isArray(rawEnvironment)
    ? Object.fromEntries(
        rawEnvironment.map((entry) => {
          const at = entry.indexOf('=');
          return at === -1 ? [entry, ''] : [entry.slice(0, at), entry.slice(at + 1)];
        }),
      )
    : rawEnvironment;
  if (!environment || typeof environment !== 'object') {
    console.error('[ci] compose JSON has no services.backend.environment');
    process.exit(1);
  }
  if (environment.NODE_ENV !== 'production') {
    console.error(`[ci] compose backend NODE_ENV is ${JSON.stringify(environment.NODE_ENV)}, expected "production"`);
    process.exit(1);
  }
  const missingInCompose = required.filter((key) => !String(environment[key] ?? '').trim());
  const mismatched = required.filter(
    (key) => String(environment[key] ?? '') !== process.env[key],
  );
  if (missingInCompose.length > 0 || mismatched.length > 0) {
    if (missingInCompose.length > 0) {
      console.error(`[ci] compose backend does not forward: ${missingInCompose.join(', ')}`);
    }
    if (mismatched.length > 0) {
      console.error(`[ci] compose backend differs from the fixture: ${mismatched.join(', ')}`);
    }
    process.exit(1);
  }
  console.log('[ci] compose backend environment matches the fixture gates');

  const uploads = (compose.services?.backend?.volumes ?? []).find(
    (mount) => mount.target === '/app/uploads',
  );
  if (uploads?.type !== 'volume' || uploads?.source !== 'ci_uploads') {
    console.error(
      `[ci] backend /app/uploads must be the ci_uploads volume, got ${JSON.stringify(uploads)}`,
    );
    process.exit(1);
  }
  console.log('[ci] backend uploads mount is isolated (ci_uploads)');
}

const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'till-ci-config-'));
const configUrl = pathToFileURL(path.join(backendDir, 'src/config/index.ts')).href;

// Import in a child process whose cwd is the empty temp directory. This keeps
// `dotenv.config()` from falling back to backend/.env, and on Windows it also
// avoids the parent holding a cwd handle while trying to remove the directory.
try {
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--eval',
      `process.chdir(process.env.TILL_CONFIG_CWD); import(process.env.TILL_CONFIG_URL).then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });`,
    ],
    {
      cwd: backendDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'production',
        TILL_CONFIG_CWD: isolatedCwd,
        TILL_CONFIG_URL: configUrl,
      },
    },
  );
  if (child.status !== 0) {
    if (child.stderr) process.stderr.write(child.stderr);
    console.error(`[ci] config gate failed with exit ${child.status}`);
    process.exitCode = 1;
  } else {
    console.log('[ci] production config gates OK');
  }

  // A positive fixture alone cannot prove the worker-off opt-out is enforced.
  // Remove the explicit flag and require config to reject the same production
  // fixture with a message that names MAIL_CANARY_DISABLED.
  const negative = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--eval',
      `process.chdir(process.env.TILL_CONFIG_CWD); import(process.env.TILL_CONFIG_URL).then(() => { console.error('UNEXPECTED_CONFIG_PASS'); process.exit(0); }, (error) => { console.error(error.message); process.exit(/MAIL_CANARY_DISABLED/.test(String(error.message)) ? 2 : 3); });`,
    ],
    {
      cwd: backendDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'production',
        EMAIL_WORKER: 'off',
        MAIL_CANARY_DISABLED: '',
        TILL_CONFIG_CWD: isolatedCwd,
        TILL_CONFIG_URL: configUrl,
      },
    },
  );
  if (negative.status !== 2 || !/MAIL_CANARY_DISABLED/.test(negative.stderr ?? '')) {
    if (negative.stderr) process.stderr.write(negative.stderr);
    console.error(`[ci] worker-off config negative failed with exit ${negative.status}`);
    process.exitCode = 1;
  } else {
    console.log('[ci] worker-off without MAIL_CANARY_DISABLED rejected');
  }
} finally {
  // Cleanup is not part of the gate: retry a transient Windows lock and never
  // turn a passing production-config check into a failure because of rmdir.
  try {
    fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    console.warn(`[ci] could not remove temporary config cwd: ${error.message}`);
  }
}
