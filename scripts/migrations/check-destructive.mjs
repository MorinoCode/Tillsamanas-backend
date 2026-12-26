#!/usr/bin/env node
/**
 * Destructive-migration gate (phase 3).
 *
 * Git is suspended, so "a new migration" cannot be defined by `git diff`.
 * Instead the applied migrations are fingerprinted once in
 * `.migration-baseline.json`:
 *
 *   - a migration in the baseline must still hash to the recorded sha256.
 *     Rewriting an applied migration is always an error.
 *   - a migration that is not in the baseline is new. If it contains a
 *     destructive statement it needs BOTH an explicit marker in the SQL
 *     (`-- destructive: approved <reason>`) and a matching, unexpired row in
 *     `destructive-allowlist.json` whose sha256 equals the file. Approving a
 *     name is therefore not enough: the SQL that was reviewed is the SQL that
 *     runs.
 *
 * Rules: DROP TABLE, TRUNCATE, DROP COLUMN, RENAME (table or column), column
 * type change, ALTER COLUMN ... SET NOT NULL, and ADD COLUMN ... NOT NULL
 * without a DEFAULT. PostgreSQL's short forms that omit the optional COLUMN
 * keyword are matched too. CREATE FUNCTION / CREATE PROCEDURE fail closed
 * because a PL/pgSQL body can run arbitrary DDL. A non-concurrent CREATE INDEX is a warning: Prisma runs
 * migrations inside a transaction, so CONCURRENTLY cannot be used there;
 * large-table index builds need a separate, planned operation.
 *
 * Usage:
 *   node scripts/migrations/check-destructive.mjs
 *   node scripts/migrations/check-destructive.mjs --dir <migrations> \
 *     --baseline <json> --allowlist <json>
 *   node scripts/migrations/check-destructive.mjs --write-baseline
 *
 * `--write-baseline` is additive-only: it refuses to change an existing hash
 * or drop an entry. `--force` exists for a reviewed reset and should not be
 * needed in normal work.
 *
 * Exit 0 = every new migration is additive and every baseline is intact.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '../..');
const DEFAULTS = {
  dir: path.join(backendDir, 'prisma/migrations'),
  baseline: path.join(here, '.migration-baseline.json'),
  allowlist: path.join(here, 'destructive-allowlist.json')
};

function parseArgs(argv) {
  const options = { ...DEFAULTS, writeBaseline: false, force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--write-baseline') {
      options.writeBaseline = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--dir' || arg === '--baseline' || arg === '--allowlist') {
      const value = argv[index + 1];
      if (!value) throw new Error(`${arg} needs a path`);
      options[arg.slice(2)] = path.resolve(value);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Replaces comments and literals with blanks before looking for keywords.
 *
 * This is a small lexer, not a chain of regexes: stripping `-- ...` before
 * strings would let a literal like '-- x' swallow the DDL that follows it on
 * the same line, which is a false negative a migration can trigger by accident.
 */
function stripSql(sql) {
  let out = '';
  let index = 0;
  const length = sql.length;

  while (index < length) {
    const char = sql[index];
    const next = sql[index + 1];

    if (char === '-' && next === '-') {
      while (index < length && sql[index] !== '\n') index += 1;
      out += ' ';
      continue;
    }

    if (char === '/' && next === '*') {
      let depth = 1;
      index += 2;
      while (index < length && depth > 0) {
        if (sql[index] === '/' && sql[index + 1] === '*') {
          depth += 1;
          index += 2;
        } else if (sql[index] === '*' && sql[index + 1] === '/') {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      out += ' ';
      continue;
    }

    if (char === "'") {
      const escapeString = /(?:^|[^A-Za-z0-9_])[Ee]$/.test(out);
      index += 1;
      while (index < length) {
        if (escapeString && sql[index] === '\\') {
          index += 2;
          continue;
        }
        if (sql[index] === "'" && sql[index + 1] === "'") {
          index += 2;
          continue;
        }
        if (sql[index] === "'") {
          index += 1;
          break;
        }
        index += 1;
      }
      out += "''";
      continue;
    }

    if (char === '$') {
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(index));
      if (tag) {
        const end = sql.indexOf(tag[0], index + tag[0].length);
        if (end !== -1) {
          index = end + tag[0].length;
          out += "''";
          continue;
        }
      }
    }

    if (char === '"') {
      // Quoted identifiers are data for these rules: replace them so a table
      // literally named "TRUNCATE" is not reported as a truncate statement.
      let end = index + 1;
      while (end < length) {
        if (sql[end] === '"' && sql[end + 1] === '"') {
          end += 2;
          continue;
        }
        if (sql[end] === '"') {
          end += 1;
          break;
        }
        end += 1;
      }
      out += '""';
      index = end;
      continue;
    }

    out += char;
    index += 1;
  }

  return out;
}

// Handwritten migrations may use any case; Prisma emits uppercase today, but
// the gate must not depend on that.
const ERROR_RULES = [
  { rule: 'drop-table', pattern: /\bDROP\s+TABLE\b/i },
  { rule: 'drop-schema', pattern: /\bDROP\s+SCHEMA\b/i },
  { rule: 'drop-owned', pattern: /\bDROP\s+OWNED\b/i },
  { rule: 'truncate', pattern: /\bTRUNCATE\b/i },
  // A DO block or a function body can run arbitrary DDL; fail closed rather
  // than parse PL/pgSQL.
  { rule: 'do-block', pattern: /^\s*DO\b/i },
  {
    rule: 'create-function',
    pattern: /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b/i
  },
  // ALTER TABLE ... DROP [COLUMN] name; exclude non-column DROPs.
  {
    rule: 'drop-column',
    pattern:
      /\bALTER\s+TABLE\b[\s\S]*?\bDROP\s+(?!CONSTRAINT\b|EXPRESSION\b|IDENTITY\b|DEFAULT\b|NOT\b|OIDS\b)(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(?:""|[A-Za-z_][A-Za-z0-9_$]*)/i
  },
  // RENAME TO, RENAME COLUMN x TO and the short RENAME x TO; exclude constraints.
  {
    rule: 'rename',
    pattern:
      /\bRENAME\s+(?!CONSTRAINT\b)(?:(?:COLUMN\s+)?(?:""|[A-Za-z_][A-Za-z0-9_$]*)\s+)?TO\b/i
  },
  // ALTER [COLUMN] name [SET DATA] TYPE ... (COLUMN keyword is optional).
  {
    rule: 'type-change',
    pattern:
      /\bALTER\s+(?!TABLE\b)(?:COLUMN\s+)?(?:""|[A-Za-z_][A-Za-z0-9_$]*)\s+(?:SET\s+DATA\s+)?TYPE\b/i
  },
  // ALTER [COLUMN] name SET NOT NULL (COLUMN keyword is optional).
  {
    rule: 'set-not-null',
    pattern:
      /\bALTER\s+(?:COLUMN\s+)?(?:""|[A-Za-z_][A-Za-z0-9_$]*)\s+SET\s+NOT\s+NULL\b/i
  }
];

/** The clause starting at `start`, up to the next top-level comma. */
function addColumnClause(statement, start) {
  let depth = 0;
  for (let index = start; index < statement.length; index += 1) {
    const char = statement[index];
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (char === ',' && depth === 0) return statement.slice(start, index);
  }
  return statement.slice(start);
}

/**
 * True when any ADD [COLUMN] clause is NOT NULL without its own DEFAULT.
 * Table constraints (ADD CONSTRAINT / CHECK / UNIQUE / PRIMARY KEY / FOREIGN
 * KEY / EXCLUDE) are not column additions and are skipped.
 */
function hasUnsafeAddColumn(statement) {
  const pattern =
    /\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!CONSTRAINT\b|CHECK\b|UNIQUE\b|PRIMARY\b|FOREIGN\b|EXCLUDE\b)(?:""|[A-Za-z_][A-Za-z0-9_$]*)/gi;
  let match;
  while ((match = pattern.exec(statement))) {
    const clause = addColumnClause(statement, match.index);
    if (/\bNOT\s+NULL\b/i.test(clause) && !/\bDEFAULT\b/i.test(clause)) {
      return true;
    }
  }
  return false;
}

/** Returns { errors, warnings } for one migration's SQL. */
export function inspectSql(sql) {
  const stripped = stripSql(sql);
  const errors = [];
  const warnings = [];

  for (const raw of stripped.split(';')) {
    const statement = raw.replace(/\s+/g, ' ').trim();
    if (!statement) continue;
    const snippet =
      statement.length > 140 ? `${statement.slice(0, 137)}...` : statement;

    for (const { rule, pattern } of ERROR_RULES) {
      if (pattern.test(statement) && !errors.some((entry) => entry.rule === rule)) {
        errors.push({ rule, statement: snippet });
      }
    }
    // Adding a NOT NULL column to a populated table fails or rewrites the
    // table; with a DEFAULT the migration can backfill it in one step.
    if (
      hasUnsafeAddColumn(statement) &&
      !errors.some((entry) => entry.rule === 'add-not-null-column')
    ) {
      errors.push({ rule: 'add-not-null-column', statement: snippet });
    }
    if (
      /^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(statement) &&
      !/\bCONCURRENTLY\b/i.test(statement)
    ) {
      warnings.push({ rule: 'non-concurrent-index', statement: snippet });
    }
  }

  return { errors, warnings };
}

function markerReason(sql) {
  const match = sql.match(/^[ \t]*--[ \t]*destructive:[ \t]*approved[ \t]+(\S.*)$/im);
  return match ? match[1].trim() : null;
}

function startOfTodayUtc() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

function parseExpiry(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  return Date.parse(`${value}T00:00:00Z`);
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw new Error(`cannot read ${file}: ${error.message}`);
  }
}

async function listMigrations(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const migrations = [];
  for (const name of names) {
    const file = path.join(dir, name, 'migration.sql');
    let sql;
    try {
      sql = await readFile(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    migrations.push({ name, sql, sha256: sha256(sql) });
  }
  return migrations;
}

async function writeBaselineFile(file, migrations) {
  const payload = {
    generatedAt: new Date().toISOString(),
    note: 'Applied migrations at the phase-3 baseline. A recorded checksum must never change; a new migration needs the destructive gate. Regenerate additively and only as a reviewed change.',
    migrations: migrations.map(({ name, sha256: hash }) => ({ name, sha256: hash }))
  };
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export async function main(argv = process.argv.slice(2), log = console.log) {
  const options = parseArgs(argv);
  const migrations = await listMigrations(options.dir);
  const byName = new Map(migrations.map((migration) => [migration.name, migration]));

  if (options.writeBaseline) {
    let existing;
    try {
      existing = JSON.parse(await readFile(options.baseline, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!options.force) {
        console.error(
          `[migrations] ERROR baseline is missing: ${options.baseline}; --write-baseline is additive and needs the existing file (use --force for a reviewed reset)`
        );
        return 1;
      }
      existing = { migrations: [] };
    }
    const existingMigrations = Array.isArray(existing?.migrations)
      ? existing.migrations
      : [];
    const errors = [];
    if (!options.force && existingMigrations.length === 0) {
      errors.push(
        'baseline is empty; use --force for an intentional reset or restore the file from the snapshot'
      );
    }
    if (!options.force) {
      for (const entry of existingMigrations) {
        if (!entry?.name || !entry?.sha256) {
          errors.push(`baseline entry is malformed: ${JSON.stringify(entry)}`);
          continue;
        }
        const migration = byName.get(entry.name);
        if (!migration) {
          errors.push(
            `refusing to drop baseline entry ${entry.name}; use --force only for a reviewed reset`
          );
        } else if (migration.sha256 !== entry.sha256) {
          errors.push(
            `refusing to rewrite applied migration ${entry.name}; use --force only for a reviewed reset`
          );
        }
      }
    }
    if (errors.length > 0) {
      for (const error of errors) console.error(`[migrations] ERROR ${error}`);
      console.error('[migrations] FAILED: baseline was not written');
      return 1;
    }
    await writeBaselineFile(options.baseline, migrations);
    log(
      `[migrations] baseline written: ${options.baseline} (${migrations.length} migrations${options.force ? ', forced' : ''})`
    );
    return 0;
  }

  const baseline = await readJson(options.baseline);
  const baselineMigrations = Array.isArray(baseline?.migrations)
    ? baseline.migrations
    : null;
  if (!baselineMigrations) {
    throw new Error(`baseline has no migrations array: ${options.baseline}`);
  }
  const allowlist = await readJson(options.allowlist, []);
  if (!Array.isArray(allowlist)) {
    throw new Error(`allowlist must be a JSON array: ${options.allowlist}`);
  }

  const errors = [];
  const warnings = [];
  const baselineNames = new Set();

  // Baseline integrity: no rewrite, no vanished migration.
  for (const entry of baselineMigrations) {
    if (!entry?.name || !entry?.sha256) {
      errors.push(`baseline entry is malformed: ${JSON.stringify(entry)}`);
      continue;
    }
    baselineNames.add(entry.name);
    const migration = byName.get(entry.name);
    if (!migration) {
      errors.push(`baseline migration ${entry.name} is missing from ${options.dir}`);
      continue;
    }
    if (migration.sha256 !== entry.sha256) {
      errors.push(
        `${entry.name}: baseline checksum changed (applied migrations are never rewritten)`
      );
    }
  }

  // Allowlist integrity: shape, duplicates, expiry.
  const allowByMigration = new Map();
  for (const entry of allowlist) {
    if (!entry?.migration || !entry?.reason || !entry?.expiresAt) {
      errors.push(`allowlist entry is malformed: ${JSON.stringify(entry)}`);
      continue;
    }
    if (allowByMigration.has(entry.migration)) {
      errors.push(`allowlist has two entries for ${entry.migration}`);
      continue;
    }
    const expiry = parseExpiry(entry.expiresAt);
    if (Number.isNaN(expiry)) {
      errors.push(`allowlist entry ${entry.migration} has an invalid expiresAt`);
      continue;
    }
    if (expiry < startOfTodayUtc()) {
      errors.push(
        `allowlist entry ${entry.migration} expired on ${entry.expiresAt}; renew it explicitly`
      );
      continue;
    }
    allowByMigration.set(entry.migration, entry);
  }

  let newCount = 0;
  for (const migration of migrations) {
    if (baselineNames.has(migration.name)) continue;
    newCount += 1;

    const { errors: findings, warnings: indexWarnings } = inspectSql(migration.sql);
    for (const warning of indexWarnings) {
      warnings.push(`${migration.name}: ${warning.rule} — ${warning.statement}`);
    }
    if (findings.length === 0) continue;

    const reason = markerReason(migration.sql);
    let allowed = allowByMigration.get(migration.name);
    if (!reason) {
      errors.push(
        `${migration.name}: destructive statements need '-- destructive: approved <reason>' in the SQL`
      );
    }
    if (!allowed) {
      errors.push(
        `${migration.name}: no unexpired allowlist row in ${path.basename(options.allowlist)}`
      );
    } else if (allowed.sha256 !== migration.sha256) {
      errors.push(
        `${migration.name}: allowlist sha256 does not match the file (the SQL changed after approval)`
      );
      allowed = null;
    }
    if (!reason || !allowed) {
      // Name the statements only when the exception is incomplete; an approved
      // migration must not keep failing on its own findings.
      for (const finding of findings) {
        errors.push(`${migration.name}: ${finding.rule} — ${finding.statement}`);
      }
      continue;
    }
    log(
      `[migrations] ALLOWED ${migration.name} until ${allowed.expiresAt}: ${allowed.reason}`
    );
  }

  for (const name of allowByMigration.keys()) {
    if (!byName.has(name)) {
      warnings.push(`allowlist entry ${name} does not match any migration`);
    }
  }

  for (const warning of warnings) log(`[migrations] WARN ${warning}`);
  for (const error of errors) console.error(`[migrations] ERROR ${error}`);

  if (errors.length > 0) {
    console.error(
      `[migrations] FAILED: ${errors.length} error(s); ${baselineMigrations.length} baseline, ${newCount} new`
    );
    return 1;
  }

  log(
    `[migrations] OK: ${migrations.length} migrations (${baselineMigrations.length} baseline, ${newCount} new), ${warnings.length} warning(s)`
  );
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`[migrations] ERROR ${error.message}`);
      process.exitCode = 1;
    }
  );
}
