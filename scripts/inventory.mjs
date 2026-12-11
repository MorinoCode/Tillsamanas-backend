#!/usr/bin/env node
/**
 * Generates docs/module-inventory.json from src/modules and src/services.
 * Deterministic. `--check` exits 1 and names every added/removed module,
 * route or service when the snapshot no longer matches the code.
 *
 * Run from the backend root: node scripts/inventory.mjs [--check]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const MODULES_DIR = path.join(ROOT, 'src', 'modules');
const SERVICES_DIR = path.join(ROOT, 'src', 'services');
const SNAPSHOT = path.join(ROOT, 'docs', 'module-inventory.json');

function routesIn(file) {
  const text = fs.readFileSync(file, 'utf8');
  const routes = new Set();
  for (const match of text.matchAll(/router\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/g)) {
    routes.add(`${match[1].toUpperCase()} ${match[2]}`);
  }
  for (const match of text.matchAll(/router\.route\(\s*['"`]([^'"`]+)['"`]\s*\)\s*\.(get|post|put|patch|delete)\(/g)) {
    routes.add(`${match[2].toUpperCase()} ${match[1]}`);
  }
  for (const match of text.matchAll(/router\.all\(\s*['"`]([^'"`]+)['"`]/g)) {
    routes.add(`ALL ${match[1]}`);
  }
  for (const match of text.matchAll(/router\.route\(\s*['"`]([^'"`]+)['"`]\s*\)\s*\.all\(/g)) {
    routes.add(`ALL ${match[1]}`);
  }
  return [...routes].sort();
}

export function buildInventory() {
  const modules = {};
  for (const entry of fs.readdirSync(MODULES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const routeFile = path.join(MODULES_DIR, entry.name, `${entry.name}.routes.ts`);
    if (!fs.existsSync(routeFile)) continue;
    modules[entry.name] = routesIn(routeFile);
  }
  const services = fs
    .readdirSync(SERVICES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && entry.name !== 'index.ts')
    .map((entry) => entry.name)
    .sort();
  return {
    version: 1,
    modules: Object.fromEntries(Object.keys(modules).sort().map((name) => [name, modules[name]])),
    services,
  };
}

function diff(expected, actual) {
  const changes = [];
  const expectedModules = new Set(Object.keys(expected.modules));
  const actualModules = new Set(Object.keys(actual.modules));
  for (const name of actualModules) if (!expectedModules.has(name)) changes.push(`module added: ${name}`);
  for (const name of expectedModules) if (!actualModules.has(name)) changes.push(`module removed: ${name}`);
  for (const name of expectedModules) {
    if (!actualModules.has(name)) continue;
    const before = new Set(expected.modules[name]);
    const after = new Set(actual.modules[name]);
    for (const route of after) if (!before.has(route)) changes.push(`route added: ${name} ${route}`);
    for (const route of before) if (!after.has(route)) changes.push(`route removed: ${name} ${route}`);
  }
  const beforeServices = new Set(expected.services);
  const afterServices = new Set(actual.services);
  for (const name of afterServices) if (!beforeServices.has(name)) changes.push(`service added: ${name}`);
  for (const name of beforeServices) if (!afterServices.has(name)) changes.push(`service removed: ${name}`);
  return changes;
}

const check = process.argv.includes('--check');
const actual = buildInventory();
const content = `${JSON.stringify(actual, null, 2)}\n`;

if (check) {
  let expected;
  try {
    expected = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  } catch {
    console.error(`[inventory] snapshot is missing or unreadable: ${path.relative(ROOT, SNAPSHOT)}`);
    console.error('[inventory] run: node scripts/inventory.mjs');
    process.exit(1);
  }
  if (
    expected.version !== 1 ||
    typeof expected.modules !== 'object' ||
    expected.modules === null ||
    !Array.isArray(expected.services)
  ) {
    console.error(`[inventory] snapshot has an unknown shape or version: ${path.relative(ROOT, SNAPSHOT)}`);
    console.error('[inventory] run: node scripts/inventory.mjs');
    process.exit(1);
  }
  const changes = diff(expected, actual);
  if (changes.length > 0) {
    console.error(`[inventory] snapshot is stale: ${path.relative(ROOT, SNAPSHOT)}`);
    for (const change of changes) console.error(`  ${change}`);
    console.error('[inventory] run: node scripts/inventory.mjs');
    process.exit(1);
  }
  console.log(
    `[inventory] snapshot is current (${Object.keys(actual.modules).length} modules, ${actual.services.length} services)`
  );
} else {
  fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
  fs.writeFileSync(SNAPSHOT, content);
  console.log(
    `[inventory] wrote ${path.relative(ROOT, SNAPSHOT)} (${Object.keys(actual.modules).length} modules, ${actual.services.length} services)`
  );
}
