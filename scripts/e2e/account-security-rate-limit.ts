/**
 * The main account-security suite runs with RATE_LIMITS_DISABLED=1 so it can
 * create many fixtures. This separate process boots the same app with the real
 * limiter enabled and proves the 10/hour boundary for an authenticated member.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../src/app';
import { prisma } from '../../src/db/prisma';
import { deleteTestUsers } from '../cleanup-test-users';

const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const EMAIL = `security.rate.${RUN_ID}@example.test`;
const PASSWORD = 'Security-rate-passw0rd!';

let server: http.Server | undefined;
let userId = '';

async function post(path: string, body: unknown, token?: string): Promise<{ status: number; json: any }> {
  const payload = JSON.stringify(body);
  const response = await fetch(`${origin()}/api/v1${path}`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-device-id': 'rate-device-0001',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: payload,
  });
  let json: any = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

function origin(): string {
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

async function main(): Promise<void> {
  server = http.createServer(createApp());
  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(0, '127.0.0.1', () => resolve());
  });

  try {
    const registered = await post('/auth/register', {
      email: EMAIL,
      password: PASSWORD,
      name: `Rate ${RUN_ID}`,
      city: 'Stockholm',
      interests: ['Coffee / Fika'],
      age: 30,
      acceptGuidelines: true,
      lang: 'en',
    });
    assert.equal(registered.status, 201, 'rate-limit fixture registers');
    userId = registered.json.data.user.id as string;
    const token = registered.json.data.token as string;

    const statuses: number[] = [];
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      const response = await post(
        '/auth/change-password',
        { currentPassword: 'wrong-password', newPassword: 'Security-rate-new-passw0rd!' },
        token
      );
      statuses.push(response.status);
    }

    assert.deepEqual(
      statuses.slice(0, 10),
      Array(10).fill(400),
      `first ten attempts reach the handler (got ${statuses.join(',')})`
    );
    console.log('PASS 1: first 10 password-change attempts reach validation (400)');
    assert.equal(statuses[10], 429, `the eleventh attempt is rate limited (got ${statuses[10]})`);
    console.log('PASS 2: the eleventh password-change attempt is 429');
    const limited = await post(
      '/auth/change-password',
      { currentPassword: PASSWORD, newPassword: 'Security-rate-new-passw0rd!' },
      token
    );
    assert.equal(limited.status, 429, 'a correct password does not bypass the active limiter');
    assert.match(String(limited.json?.message || ''), /Too many security changes/i);
    console.log('PASS 3: the active limiter rejects even a valid next attempt');
    console.log('RATE_LIMIT_CHECKS=3');
    console.log('RESULT=PASS');
  } finally {
    if (userId) {
      await deleteTestUsers(prisma, [userId]).catch(() => undefined);
    }
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await prisma.$disconnect();
  }
}

void main().catch((err) => {
  console.error('[security-rate] FAILED:', err);
  process.exitCode = 1;
});
