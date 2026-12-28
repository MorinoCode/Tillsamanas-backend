/** Shared e2e plumbing: HTTP calls, accounts, mailbox polling, token extraction. */
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const E2E_ORIGIN = (process.env.E2E_ORIGIN || 'http://127.0.0.1:4000').replace(/\/$/, '');
export const E2E_BASE = `${E2E_ORIGIN}/api/v1`;
export const MAIL_DIR = process.env.MAIL_DIR || path.join(os.tmpdir(), 'tillsamanas-mail');
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface E2ERequest {
  method?: string; token?: string | null; body?: unknown;
  rawBody?: string; contentType?: string; headers?: Record<string, string>;
}
export interface E2EResponse { status: number; body: string; headers: Headers; json: any; }
/** `accept` defaults to JSON; the page suite passes an HTML-first value itself. */
export async function apiCall(pathName: string, init: E2ERequest = {}): Promise<E2EResponse> {
  const headers: Record<string, string> = { ...(init.headers || {}) };
  if (!headers.accept) headers.accept = 'application/json';
  let body: string | undefined;
  if (init.rawBody !== undefined) {
    body = init.rawBody;
    headers['content-type'] = init.contentType || 'application/x-www-form-urlencoded';
  } else if (init.body !== undefined) {
    body = JSON.stringify(init.body);
    headers['content-type'] = 'application/json';
  }
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const response = await fetch(`${E2E_BASE}${pathName}`, { method: init.method || 'GET', headers, body });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, body: text, headers: response.headers, json };
}

export interface TestAccount {
  id: string; email: string; password: string; name: string; token: string; refreshToken: string;
}

/** Registers a throwaway `@example.test` account and returns its first session. */
export async function registerTestAccount(input: {
  email: string; password: string; name: string; city?: string; age?: number; lang?: 'fa' | 'sv' | 'en';
}): Promise<TestAccount> {
  const result = await apiCall('/auth/register', {
    method: 'POST',
    body: {
      email: input.email, password: input.password, name: input.name,
      city: input.city ?? 'Stockholm', age: input.age ?? 30,
      interests: ['Coffee / Fika'], acceptGuidelines: true,
      ...(input.lang ? { lang: input.lang } : {}),
    },
  });
  assert.equal(result.status, 201, `register(${input.email}) -> ${result.status} ${result.body}`);
  assert.equal(result.json?.success, true);
  assert.equal(result.json?.data?.isNewUser, true);
  return {
    id: result.json.data.user.id, email: input.email, password: input.password,
    name: input.name, token: result.json.data.token, refreshToken: result.json.data.refreshToken,
  };
}

export function tokenFromUrl(text: string): string {
  const match = text.match(/[?&]token=([^&\s>"']+)/);
  assert.ok(match, `no token in ${text.slice(0, 200)}`);
  return decodeURIComponent(match[1]);
}

export function tokenFromLink(raw: string, linkPath: string): string | null {
  const escaped = linkPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = raw.match(new RegExp(`${escaped}\\?token=([a-f0-9]{32,})`));
  return match ? match[1] : null;
}

/** Newest `.eml` for `recipient` matching `matches`; the API must share MAIL_DIR. */
export async function findMail(o: {
  recipient?: string; matches?: (raw: string) => boolean; since?: number;
  timeoutMs?: number; mtimeSlackMs?: number; what?: string;
}): Promise<string> {
  const since = o.since ?? Date.now() - 20_000;
  const to = o.recipient
    ? new RegExp(`^To: ${o.recipient.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm')
    : null;
  const deadline = Date.now() + (o.timeoutMs ?? 8_000);
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const fresh: Array<{ name: string; mtimeMs: number }> = [];
      for (const name of await readdir(MAIL_DIR)) {
        if (!name.endsWith('.eml')) continue;
        const info = await stat(path.join(MAIL_DIR, name));
        if (info.mtimeMs >= since - (o.mtimeSlackMs ?? 0)) fresh.push({ name, mtimeMs: info.mtimeMs });
      }
      fresh.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const entry of fresh) {
        const raw = await readFile(path.join(MAIL_DIR, entry.name), 'utf8');
        if (to && !to.test(raw)) continue;
        if (o.matches && !o.matches(raw)) continue;
        return raw;
      }
    } catch (err) {
      lastError = (err as Error).message;
    }
    await sleep(100);
  }
  throw new Error(
    o.what ??
      `${o.recipient ? `No email for ${o.recipient}` : 'No matching email'} arrived in ${MAIL_DIR}` +
        (lastError ? ` (${lastError})` : '')
  );
}

/** Polls for a mail whose link contains `linkPath` and returns its one-time token. */
export async function findMailToken(o: {
  linkPath: string; recipient?: string; since?: number; timeoutMs?: number; mtimeSlackMs?: number;
}): Promise<string> {
  let token = '';
  await findMail({
    ...o,
    matches: (raw) => {
      const found = tokenFromLink(raw, o.linkPath);
      if (found) token = found;
      return found !== null;
    },
    what: `No email containing ${o.linkPath} arrived in ${MAIL_DIR}. Start the API with MAIL_TRANSPORT=file MAIL_DIR=... .`,
  });
  return token;
}
