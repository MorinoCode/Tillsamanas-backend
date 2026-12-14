#!/usr/bin/env node
/**
 * Offline proof for scripts/ops.
 *
 * Starts a stub web server, a stub alert webhook and (when openssl is present) a
 * real TLS listener with a generated certificate, then drives the scripts the
 * way the host does. No network, no systemd, no Docker.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:tls';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const backend = path.resolve(here, '../..');
const scratch = mkdtempSync(path.join(tmpdir(), 'ops-proof-'));
const alerts = [];
let failures = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${detail}`}`);
  if (!ok) failures += 1;
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn('bash', args, {
      cwd: backend,
      env: { ...process.env, ...env },
    });
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('close', (code) => resolve({ code, output }));
  });
}

function makeCert(name, days) {
  const key = path.join(scratch, `${name}.key`);
  const cert = path.join(scratch, `${name}.crt`);
  const result = spawnSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', key, '-out', cert, '-days', String(days),
      '-subj', '/CN=localhost',
    ],
    { encoding: 'utf8' }
  );
  if (result.status !== 0) return null;
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

function fakeSystemctl(dir, mode) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'systemctl');
  const state = mode === 'broken' ? 'disabled' : 'enabled';
  const active = mode === 'broken' ? 'inactive' : 'active';
  writeFileSync(
    file,
    `case "$1" in
  is-enabled) echo ${state} ;;
  is-active) echo ${active} ;;
  show) echo "Mon 2026-12-14 19:00:00 UTC" ;;
  *) exit 0 ;;
esac
`,
    'utf8'
  );
  // Forward slashes + `bash <file>`: no execute bit, and no real systemd.
  return file.replace(/\\/g, '/');
}

function freshBackupSet(dir) {
  mkdirSync(dir, { recursive: true });
  const base = path.join(dir, 'tillsamanas-20261214T180000Z.dump.enc');
  writeFileSync(base, 'dump');
  for (const suffix of ['.sha256', '.hmac', '.manifest', '.manifest.hmac']) {
    writeFileSync(`${base}${suffix}`, 'x');
  }
  const uploads = `${base.slice(0, -4)}.uploads.tar.gz.enc`;
  writeFileSync(uploads, 'uploads');
  for (const suffix of ['.sha256', '.hmac', '.manifest', '.manifest.hmac']) {
    writeFileSync(`${uploads}${suffix}`, 'x');
  }
  writeFileSync(path.join(dir, 'restore-drill-2026-12-14T18-00-00Z.txt'), 'RESULT=PASS\n');
}

const webhook = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    alerts.push(body);
    response.writeHead(204).end();
  });
});
const web = createServer((request, response) => {
  response.writeHead(request.url === '/ok' ? 200 : 503).end('stub');
});

try {
  freshBackupSet(path.join(scratch, 'backups'));
  const webhookPort = await listen(webhook);
  const webPort = await listen(web);
  const webhookUrl = `http://127.0.0.1:${webhookPort}/hook`;
  const baseEnv = {
    OPS_ALERT_WEBHOOK_URL: webhookUrl,
    OPS_ALERT_REQUIRED: '0',
    ENDPOINT_TIMEOUT_SECONDS: '5',
  };

  // 1. Healthy URL and no alert.
  let result = await run(['scripts/ops/check-endpoints.sh'], {
    ...baseEnv,
    ENDPOINT_URLS: `http://127.0.0.1:${webPort}/ok`,
    ENDPOINT_CHECK_TLS: '0',
  });
  check('check-endpoints passes on HTTP 200', result.code === 0, result.output);
  check('a healthy check sends no alert', alerts.length === 0, `${alerts.length} alert(s)`);

  // 2. A 5xx fails and names the URL in the alert.
  result = await run(['scripts/ops/check-endpoints.sh'], {
    ...baseEnv,
    ENDPOINT_URLS: `http://127.0.0.1:${webPort}/down`,
    ENDPOINT_CHECK_TLS: '0',
  });
  check('check-endpoints fails on HTTP 503', result.code === 1, result.output);
  check(
    'the failure alert names the URL',
    alerts.at(-1)?.includes('/down') ?? false,
    alerts.at(-1) ?? 'no alert'
  );

  // 3. Real TLS: a certificate that lives long enough passes, a short one fails.
  const longCert = makeCert('long', 30);
  const shortCert = makeCert('short', 5);
  if (!longCert || !shortCert) {
    console.log('… skipped the TLS cases: openssl is not available');
  } else {
    const tlsLong = createTlsServer(longCert, (socket) => socket.end('HTTP/1.1 200 OK\r\n\r\n'));
    const tlsShort = createTlsServer(shortCert, (socket) => socket.end('HTTP/1.1 200 OK\r\n\r\n'));
    const longPort = await listen(tlsLong);
    const shortPort = await listen(tlsShort);
    const tlsEnv = { ...baseEnv, ENDPOINT_TLS_VERIFY: '0', ENDPOINT_CHECK_TLS: '1' };

    result = await run(['scripts/ops/check-endpoints.sh'], {
      ...tlsEnv,
      ENDPOINT_URLS: `https://127.0.0.1:${longPort}/ok`,
    });
    check('a 30-day certificate passes the 21-day limit', result.code === 0, result.output);
    check('the report prints the remaining days', /certificate expires in \d+ day/.test(result.output), result.output);

    result = await run(['scripts/ops/check-endpoints.sh'], {
      ...tlsEnv,
      ENDPOINT_URLS: `https://127.0.0.1:${shortPort}/ok`,
    });
    check('a 5-day certificate fails the 21-day limit', result.code === 1, result.output);
    check(
      'the certificate alert says it expires soon',
      (alerts.at(-1) ?? '').includes('certificate expires in'),
      alerts.at(-1) ?? 'no alert'
    );
    tlsLong.close();
    tlsShort.close();
  }

  // 4. The proof runner: all rows pass, the report ends with RESULT=PASS, and
  // the test alert reaches the webhook.
  const goodStub = fakeSystemctl(path.join(scratch, 'bin-good'), 'good');
  const reports = path.join(scratch, 'reports');
  const before = alerts.length;
  result = await run(['scripts/ops/verify-operations.sh'], {
    ...baseEnv,
    SYSTEMCTL: `bash ${goodStub}`,
    OPS_TIMER_UNITS: 'tillsamanas-endpoint-check.timer',
    OPS_REPORT_DIR: reports,
    RESTORE_REPORT_DIR: path.join(scratch, 'backups'),
    BACKUP_DIR: path.join(scratch, 'backups'),
    ENDPOINT_URLS: `http://127.0.0.1:${webPort}/ok`,
    ENDPOINT_CHECK_TLS: '0',
  });
  check('verify-operations passes on a healthy host', result.code === 0, result.output);
  const reportPath = result.output.match(/report: (\S+\.md)/)?.[1] ?? '';
  const report = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : '';
  check('the proof report ends with RESULT=PASS', /\nRESULT=PASS\n?$/.test(report), report.slice(-120));
  check('the proof delivered one test alert', alerts.length === before + 1, `${alerts.length - before} alert(s)`);
  check(
    'the test alert says it needs no action',
    (alerts.at(-1) ?? '').includes('No action needed'),
    alerts.at(-1) ?? 'no alert'
  );

  // 5. A stopped timer fails the proof and the report says so.
  const brokenStub = fakeSystemctl(path.join(scratch, 'bin-broken'), 'broken');
  result = await run(['scripts/ops/verify-operations.sh'], {
    ...baseEnv,
    SYSTEMCTL: `bash ${brokenStub}`,
    OPS_TIMER_UNITS: 'tillsamanas-endpoint-check.timer',
    OPS_REPORT_DIR: path.join(scratch, 'reports-broken'),
    RESTORE_REPORT_DIR: path.join(scratch, 'backups'),
    BACKUP_DIR: path.join(scratch, 'backups'),
    ENDPOINT_URLS: `http://127.0.0.1:${webPort}/ok`,
    ENDPOINT_CHECK_TLS: '0',
  });
  check('verify-operations fails when a timer is disabled', result.code === 1, result.output);
  check('the failed report ends with RESULT=FAIL', result.output.includes('result: FAIL'), result.output);
} finally {
  webhook.close();
  web.close();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nops script checks passed' : `\n${failures} ops script check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
