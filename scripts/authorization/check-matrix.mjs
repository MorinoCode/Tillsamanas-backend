#!/usr/bin/env node
/**
 * Keep docs/AUTHORIZATION_MATRIX.md in step with the mounted v1 surface.
 *
 * The contract snapshot already fails when a mounted route is undocumented in
 * OpenAPI. This check applies the same ratchet to the authorization map: every
 * route in docs/openapi-coverage.json must have exactly one row, no row may
 * name a route that is not mounted, and every row must carry a known coverage
 * mark.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.resolve(HERE, '../..');
const ROUTES_FILE = path.join(BACKEND, 'docs/openapi-coverage.json');
const MATRIX_FILE = path.join(BACKEND, 'docs/AUTHORIZATION_MATRIX.md');
const MARKS = new Set(['safety', 'e2e', 'gap', 'n/a']);

function fail(message) {
  console.error(`AUTHORIZATION_FAIL: ${message}`);
  process.exit(1);
}

if (!fs.existsSync(ROUTES_FILE)) fail('docs/openapi-coverage.json is missing; run npm run contract:update');
if (!fs.existsSync(MATRIX_FILE)) fail('docs/AUTHORIZATION_MATRIX.md is missing');

const routes = JSON.parse(fs.readFileSync(ROUTES_FILE, 'utf8')).v1Routes;
if (!Array.isArray(routes) || routes.length === 0) fail('the route inventory is empty');

const rows = [];
for (const line of fs.readFileSync(MATRIX_FILE, 'utf8').split(/\r?\n/)) {
  const match = /^\|\s*(GET|POST|PUT|PATCH|DELETE)\s*\|\s*`([^`]+)`\s*\|([^|]*)\|([^|]*)\|([^|]*)\|/.exec(
    line
  );
  if (!match) continue;
  const [, method, route, audience, enforcement, coverage] = match;
  rows.push({
    key: `${method} ${route}`,
    audience: audience.trim(),
    enforcement: enforcement.trim(),
    mark: coverage.trim(),
  });
}

if (rows.length === 0) fail('the matrix contains no route rows');

const seen = new Set();
const duplicates = [];
for (const row of rows) {
  if (seen.has(row.key)) duplicates.push(row.key);
  seen.add(row.key);
}
const mounted = new Set(routes);
const missing = routes.filter((route) => !seen.has(route));
const extra = [...seen].filter((route) => !mounted.has(route));
const invalidMarks = rows.filter((row) => !MARKS.has(row.mark)).map((row) => `${row.key} (${row.mark})`);
const emptyCells = rows
  .filter((row) => !row.audience || !row.enforcement)
  .map((row) => row.key);

const problems = [];
if (duplicates.length > 0) problems.push(`duplicate rows: ${duplicates.join(', ')}`);
if (missing.length > 0) problems.push(`mounted routes without a row: ${missing.join(', ')}`);
if (extra.length > 0) problems.push(`rows for unmounted routes: ${extra.join(', ')}`);
if (invalidMarks.length > 0) problems.push(`unknown coverage marks: ${invalidMarks.join(', ')}`);
if (emptyCells.length > 0) problems.push(`rows with an empty audience/enforcement cell: ${emptyCells.join(', ')}`);
if (problems.length > 0) fail(problems.join('\n'));

const counts = {};
for (const row of rows) counts[row.mark] = (counts[row.mark] || 0) + 1;
console.log(
  `AUTHORIZATION_MATRIX=MATCH rows=${rows.length} mounted=${routes.length} ` +
    `safety=${counts.safety || 0} e2e=${counts.e2e || 0} gap=${counts.gap || 0} n/a=${counts['n/a'] || 0}`
);
