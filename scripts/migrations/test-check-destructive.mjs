#!/usr/bin/env node
/**
 * Fixtures for the destructive-migration gate. Each case builds a throwaway
 * migrations directory and runs the real CLI, so the gate is tested the way it
 * runs, not through a re-implementation.
 *
 * The negative cases are the point: a destructive migration without a reviewed
 * exception, an expired exception, an exception whose SQL changed after review,
 * and a rewritten applied migration must all exit non-zero.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, 'check-destructive.mjs');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

let passed = 0;
function check(name) {
  passed += 1;
  console.log(`  ✓ ${name}`);
}

async function runScenario(files, baselineMigrations, allowlist = [], extraArgs = [], options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'till-migrations-'));
  try {
    const migrationsDir = path.join(dir, 'migrations');
    await mkdir(migrationsDir, { recursive: true });
    for (const [name, sql] of Object.entries(files)) {
      await mkdir(path.join(migrationsDir, name), { recursive: true });
      await writeFile(path.join(migrationsDir, name, 'migration.sql'), sql, 'utf8');
    }
    const baseline = path.join(dir, 'baseline.json');
    const allow = path.join(dir, 'allowlist.json');
    if (options.writeBaseline !== false) {
      await writeFile(
        baseline,
        JSON.stringify({ migrations: baselineMigrations }, null, 2),
        'utf8'
      );
    }
    await writeFile(allow, JSON.stringify(allowlist, null, 2), 'utf8');
    const result = spawnSync(
      process.execPath,
      [cli, '--dir', migrationsDir, '--baseline', baseline, '--allowlist', allow, ...extraArgs],
      { encoding: 'utf8' }
    );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const INIT = 'CREATE TABLE "A" ("id" TEXT NOT NULL);\n';
const baselineOf = (name, sql) => [{ name, sha256: sha256(sql) }];
const ADDITIVE = 'ALTER TABLE "A" ADD COLUMN "b" TEXT;\n';
const DESTRUCTIVE = 'DROP TABLE "Legacy";\n';
const MARKED = `-- destructive: approved remove the unused legacy table\n${DESTRUCTIVE}`;
const approval = (sql, overrides = {}) => ({
  migration: '002_drop',
  reason: 'remove the unused legacy table',
  expiresAt: '2999-12-31',
  sha256: sha256(sql),
  ...overrides
});

const RULES = [
  ['drop table', 'drop-table', 'DROP TABLE "Legacy";\n'],
  ['drop schema', 'drop-schema', 'DROP SCHEMA public CASCADE;\n'],
  ['drop owned', 'drop-owned', 'DROP OWNED BY "someone";\n'],
  ['do block', 'do-block', 'DO $$ BEGIN DROP TABLE "Legacy"; END $$;\n'],
  ['truncate', 'truncate', 'TRUNCATE TABLE "User";\n'],
  ['drop column', 'drop-column', 'ALTER TABLE "A" DROP COLUMN "b";\n'],
  ['rename table', 'rename', 'ALTER TABLE "A" RENAME TO "B";\n'],
  ['rename column', 'rename', 'ALTER TABLE "A" RENAME COLUMN "b" TO "c";\n'],
  ['type change', 'type-change', 'ALTER TABLE "A" ALTER COLUMN "id" TYPE INTEGER USING "id"::integer;\n'],
  ['set not null', 'set-not-null', 'ALTER TABLE "A" ALTER COLUMN "b" SET NOT NULL;\n'],
  ['add not-null column', 'add-not-null-column', 'ALTER TABLE "A" ADD COLUMN "c" TEXT NOT NULL;\n'],
  // PostgreSQL accepts the short forms without the optional COLUMN keyword.
  ['drop column without COLUMN', 'drop-column', 'ALTER TABLE "A" DROP "b";\n'],
  ['rename column without COLUMN', 'rename', 'ALTER TABLE "A" RENAME "b" TO "c";\n'],
  ['type change without COLUMN', 'type-change', 'ALTER TABLE "A" ALTER "id" TYPE INTEGER USING "id"::integer;\n'],
  ['type change with SET DATA', 'type-change', 'ALTER TABLE "A" ALTER "id" SET DATA TYPE TEXT;\n'],
  ['set not null without COLUMN', 'set-not-null', 'ALTER TABLE "A" ALTER "b" SET NOT NULL;\n'],
  ['add not-null column without COLUMN', 'add-not-null-column', 'ALTER TABLE "A" ADD "c" TEXT NOT NULL;\n'],
  ['create function', 'create-function', 'CREATE OR REPLACE FUNCTION "f"() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;\n'],
  ['create procedure', 'create-function', 'CREATE PROCEDURE "p"() LANGUAGE sql AS $$ SELECT 1 $$;\n']
];

async function main() {
  console.log('\n▶ Destructive-migration gate fixtures\n');

  {
    const result = await runScenario({ '001_init': INIT }, baselineOf('001_init', INIT));
    assert.equal(result.status, 0, result.stderr);
    check('an untouched baseline passes');
  }

  {
    const rewritten = `${INIT}ALTER TABLE "A" DROP COLUMN "id";\n`;
    const result = await runScenario({ '001_init': rewritten }, baselineOf('001_init', INIT));
    assert.equal(result.status, 1, 'a rewritten baseline migration must fail');
    assert.match(result.stderr, /baseline checksum changed/);
    check('rewriting an applied migration fails on its checksum');
  }

  {
    const result = await runScenario({ '001_init': INIT }, [
      { name: '001_init', sha256: sha256(INIT) },
      { name: '000_first', sha256: sha256('CREATE TABLE "B" ("id" TEXT);') }
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /is missing from/);
    check('a baseline migration missing from disk fails');
  }

  {
    const result = await runScenario(
      { '001_init': INIT, '002_additive': ADDITIVE },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 0, result.stderr);
    check('a new additive migration passes without an exception');
  }

  for (const [label, rule, sql] of RULES) {
    const result = await runScenario(
      { '001_init': INIT, '002_new': sql },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 1, `${label} must fail without an exception`);
    assert.match(result.stderr, /destructive statements need/);
    assert.ok(result.stderr.includes(`: ${rule} —`), `${rule} not named in: ${result.stderr}`);
    check(`${label} is rejected without an exception`);
  }

  for (const [label, rule, sql] of RULES) {
    const result = await runScenario(
      { '001_init': INIT, '002_new': sql.toLowerCase() },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 1, `lowercase ${label} must fail`);
    assert.ok(result.stderr.includes(`: ${rule} —`), `${rule} not named in: ${result.stderr}`);
    check(`lowercase ${label} is rejected`);
  }

  {
    const result = await runScenario(
      { '001_init': INIT, '002_drop': MARKED },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no unexpired allowlist row/);
    check('a marker alone is not enough without an allowlist row');
  }

  {
    const result = await runScenario(
      { '001_init': INIT, '002_drop': MARKED },
      baselineOf('001_init', INIT),
      [approval(MARKED, { expiresAt: '2000-01-01' })]
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /expired on 2000-01-01/);
    check('an expired allowlist row fails even with the marker');
  }

  {
    const result = await runScenario(
      { '001_init': INIT, '002_drop': MARKED },
      baselineOf('001_init', INIT),
      [approval(MARKED)]
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ALLOWED 002_drop/);
    check('marker plus an unexpired, hash-matching row is the only way through');
  }

  {
    const edited = MARKED.replace('"Legacy"', '"User"');
    const result = await runScenario(
      { '001_init': INIT, '002_drop': edited },
      baselineOf('001_init', INIT),
      [approval(MARKED)]
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /changed after approval/);
    check('editing the SQL after approval invalidates the exception');
  }

  {
    const index = 'CREATE INDEX "A_b_idx" ON "A" ("b");\n';
    const result = await runScenario(
      { '001_init': INIT, '002_index': index },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /WARN 002_index: non-concurrent-index/);
    check('a non-concurrent index is a warning, not a failure');
  }

  {
    const sneaky = `INSERT INTO "A" VALUES ('-- x');\nDROP TABLE "Legacy";\n`;
    const result = await runScenario(
      { '001_init': INIT, '002_sneaky': sneaky },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 1, 'a string literal must not hide later DDL');
    assert.ok(result.stderr.includes('drop-table'), result.stderr);
    check('a -- inside a string literal does not hide a DROP TABLE');
  }

  {
    const commented = '-- DROP TABLE "Legacy" is not executed here\nALTER TABLE "A" ADD COLUMN "b" TEXT;\n';
    const result = await runScenario(
      { '001_init': INIT, '002_comment': commented },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 0, result.stderr);
    check('a destructive word inside a comment is ignored');
  }

  {
    const safe = 'ALTER TABLE "A" ADD COLUMN "c" TEXT NOT NULL DEFAULT \'\';\n';
    const result = await runScenario(
      { '001_init': INIT, '002_backfill': safe },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 0, result.stderr);
    check('ADD COLUMN ... NOT NULL with a DEFAULT is allowed');
  }

  {
    const safe = 'ALTER TABLE "A" ADD "c" TEXT NOT NULL DEFAULT \'\';\n';
    const result = await runScenario(
      { '001_init': INIT, '002_backfill': safe },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 0, result.stderr);
    check('short-form ADD ... NOT NULL with a DEFAULT is allowed');
  }

  for (const [label, sql] of [
    ['DROP CONSTRAINT', 'ALTER TABLE "A" DROP CONSTRAINT "A_fk";\n'],
    ['ALTER COLUMN ... DROP DEFAULT', 'ALTER TABLE "A" ALTER COLUMN "b" DROP DEFAULT;\n'],
    ['DROP NOT NULL', 'ALTER TABLE "A" ALTER COLUMN "b" DROP NOT NULL;\n'],
    ['RENAME CONSTRAINT', 'ALTER TABLE "A" RENAME CONSTRAINT "x" TO "y";\n'],
    ['ADD CONSTRAINT ... CHECK', 'ALTER TABLE "A" ADD CONSTRAINT "x" CHECK ("b" IS NOT NULL);\n'],
    ['ADD FOREIGN KEY', 'ALTER TABLE "A" ADD FOREIGN KEY ("b") REFERENCES "B"("id");\n'],
    ['ADD UNIQUE', 'ALTER TABLE "A" ADD UNIQUE ("b");\n']
  ]) {
    const result = await runScenario(
      { '001_init': INIT, '002_safe': sql },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 0, `${label} must be allowed: ${result.stderr}`);
    check(`${label} is not treated as destructive`);
  }

  {
    const mixed =
      'ALTER TABLE "A" ADD COLUMN "c" TEXT NOT NULL, ADD COLUMN "d" TEXT DEFAULT \'x\';\n';
    const result = await runScenario(
      { '001_init': INIT, '002_mixed': mixed },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(': add-not-null-column —'), result.stderr);
    check('a DEFAULT on another ADD COLUMN does not excuse a NOT NULL column');
  }

  {
    const rewritten = `${INIT}ALTER TABLE "A" DROP COLUMN "id";\n`;
    const result = await runScenario(
      { '001_init': rewritten },
      baselineOf('001_init', INIT),
      [],
      ['--write-baseline']
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to rewrite applied migration/);
    check('--write-baseline refuses to rewrite an applied migration');
  }

  {
    const result = await runScenario(
      { '001_init': INIT },
      [],
      [],
      ['--write-baseline'],
      { writeBaseline: false }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /baseline is missing/);
    check('--write-baseline refuses to recreate a missing baseline without --force');
  }

  {
    const tableNamedLikeARule = 'CREATE TABLE "TRUNCATE" ("id" TEXT);\n';
    const result = await runScenario(
      { '001_init': INIT, '002_quoted': tableNamedLikeARule },
      baselineOf('001_init', INIT)
    );
    assert.equal(result.status, 0, result.stderr);
    check('a quoted identifier named like a rule is not a false positive');
  }

  {
    // The real repository must be clean, and the committed baseline must match
    // the files it fingerprints.
    const result = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /\[migrations\] OK:/);
    check('the real prisma/migrations tree matches its baseline');
  }

  console.log(`\n✓ ${passed} migration-gate fixtures passed\n`);
}

main().catch((error) => {
  console.error(`\n✗ migration-gate fixtures failed: ${error.message}\n`);
  process.exitCode = 1;
});
