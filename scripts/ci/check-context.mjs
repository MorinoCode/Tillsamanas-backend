/**
 * Guards the Docker build-context boundaries.
 *
 * Docker itself does not expose a dry-run list of the context it would send, so
 * this checks the source of truth (`.dockerignore`) for the paths that must
 * never reach a builder: local env files, database files, uploads, backups and
 * test artifacts. The image filesystem is checked separately after the build;
 * together they catch both a missing ignore rule and an accidental COPY.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const cases = [
  {
    name: 'backend',
    file: path.join(root, 'backend/.dockerignore'),
    required: ['.env', '.env.*', '.pgdata', 'uploads', 'backups', '.e2e-mail', 'node_modules', 'dist'],
  },
  {
    name: 'frontend',
    file: path.join(root, 'frontend/.dockerignore'),
    required: ['.env', '.env.*', 'node_modules', '.next', 'test-results', 'playwright-report'],
  },
];

let failed = false;
for (const { name, file, required } of cases) {
  let lines;
  try {
    lines = fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
  } catch (error) {
    console.error(`[ci] cannot read ${file}: ${error.message}`);
    failed = true;
    continue;
  }
  const missing = required.filter((pattern) => !lines.includes(pattern));
  if (missing.length > 0) {
    console.error(`[ci] ${name}/.dockerignore is missing: ${missing.join(', ')}`);
    failed = true;
  } else {
    console.log(`[ci] ${name} build-context exclusions OK`);
  }
}

if (failed) process.exit(1);
