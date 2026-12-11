/**
 * Offline tests for scripts/backup/heartbeat.sh.
 *
 * The heartbeat is what makes a silent backup failure visible, so its contract
 * is tested without any network dependency: a local HTTP server records the
 * requests, and a closed port / non-2xx response must fail the script.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'heartbeat.sh');
const bash = process.env.BASH || 'bash';

function runHeartbeat(overrides = {}) {
  const env = { ...process.env };
  delete env.OPS_HEARTBEAT_URL;
  delete env.OPS_HEARTBEAT_REQUIRED;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return new Promise((resolve) => {
    const child = spawn(bash, [script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function withServer(handler, run) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url });
    handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    return await run({ hits, url: `http://127.0.0.1:${port}/ping/token` });
  } finally {
    server.close();
    await once(server, 'close');
  }
}

test('skips without a URL and sends nothing', async () => {
  await withServer(
    (_req, res) => res.end('ok'),
    async ({ hits }) => {
      const result = await runHeartbeat({});
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /skipped/);
      assert.equal(hits.length, 0, 'no request may be sent when the switch is unconfigured');
    },
  );
});

test('pings the configured URL after success', async () => {
  await withServer(
    (_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    },
    async ({ hits, url }) => {
      const result = await runHeartbeat({ OPS_HEARTBEAT_URL: url });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(hits.length, 1);
      assert.equal(hits[0].method, 'GET');
      assert.equal(hits[0].url, '/ping/token');
      assert.doesNotMatch(result.stdout + result.stderr, /127\.0\.0\.1/, 'the ping URL is a token and must not be logged');
    },
  );
});

test('fails when a required URL is missing', async () => {
  const result = await runHeartbeat({ OPS_HEARTBEAT_REQUIRED: 1 });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /required/i);
});

test('fails when the endpoint answers non-2xx', async () => {
  await withServer(
    (_req, res) => {
      res.statusCode = 500;
      res.end('nope');
    },
    async ({ hits, url }) => {
      const result = await runHeartbeat({ OPS_HEARTBEAT_URL: url });
      assert.equal(result.code, 1);
      // curl --retry retries a 5xx once, so the endpoint sees at least one
      // attempt; the contract is that a non-2xx can never look successful.
      assert.ok(hits.length >= 1);
      assert.match(result.stderr, /ping failed/);
    },
  );
});

test('fails when the endpoint is unreachable', async () => {
  const result = await runHeartbeat({ OPS_HEARTBEAT_URL: 'http://127.0.0.1:1/unreachable' });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /ping failed/);
});

test('rejects a malformed OPS_HEARTBEAT_REQUIRED value', async () => {
  const result = await runHeartbeat({ OPS_HEARTBEAT_REQUIRED: 'yes' });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /OPS_HEARTBEAT_REQUIRED/);
});

// The script is only useful if the jobs call it, and only after success. These
// static checks catch a refactor that moves the ping into the failure path.
test('backup jobs ping only after their success path', () => {
  const jobs = [
    ['backup-db.sh', 'trap - EXIT'],
    ['run-monthly-drill.sh', 'monthly automated drill passed'],
    ['check-restore-drill.sh', 'restore drill and backup are fresh'],
  ];
  for (const [name, successMarker] of jobs) {
    const source = readFileSync(path.join(path.dirname(script), name), 'utf8');
    const markerAt = source.indexOf(successMarker);
    const pingAt = source.indexOf('heartbeat.sh');
    assert.ok(markerAt >= 0, `${name} lost its success marker '${successMarker}'`);
    assert.ok(pingAt >= 0, `${name} no longer calls heartbeat.sh`);
    assert.ok(
      pingAt > markerAt,
      `${name} pings the heartbeat before the success marker; a failed job would look alive`,
    );
  }
});
