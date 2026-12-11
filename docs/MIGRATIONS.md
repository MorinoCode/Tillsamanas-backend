# Migration policy and gate

Git is suspended until v0.1, so "a new migration" cannot be defined with
`git diff`. The gate defines it by checksum instead: the applied migrations are
fingerprinted once in
`backend/scripts/migrations/.migration-baseline.json`.

## The two rules

1. **An applied migration is never rewritten.** Its sha256 in the baseline must
   match the file. Any edit — even a comment — fails `npm run test:migrations`.
   A typo in an already-applied migration is fixed with a new migration.
2. **A new migration may destroy data only with a reviewed exception.** A new
   migration (one not in the baseline) that contains `DROP TABLE`, `TRUNCATE`,
   `DROP COLUMN`, `RENAME`, a column type change, `ALTER COLUMN ... SET NOT NULL`
   or `ADD COLUMN ... NOT NULL` without a `DEFAULT` must carry a
   `-- destructive: approved <reason>` marker **and** a matching unexpired row in
   `backend/scripts/migrations/destructive-allowlist.json`:

   ```json
   [
     {
       "migration": "20270101090000_drop_legacy_table",
       "reason": "legacy table unreferenced since v0.1; data exported first",
       "expiresAt": "2027-02-01",
       "sha256": "<sha256 of prisma/migrations/20270101090000_drop_legacy_table/migration.sql>"
     }
   ]
   ```

   The hash binds the exception to the reviewed SQL: editing the migration after
   approval fails with `allowlist sha256 does not match the file`. Compute it with
   `sha256sum prisma/migrations/<name>/migration.sql`. An expired row is an error
   even if the SQL is fine, so an exception cannot silently become permanent.
   `CREATE INDEX` without `CONCURRENTLY` is a warning: Prisma runs migrations
   inside a transaction, so a large-table index build needs a separate planned
   operation (for example a manual DBA step).

## Adding a migration

1. Write the migration with `prisma migrate dev` (development only) or by
   creating `prisma/migrations/<timestamp>_<name>/migration.sql`.
2. Prefer additive, expand/contract steps:
   - **Rename:** add a new column, backfill it, dual-read/write, then drop the
     old column in a later release.
   - **Type change:** add a new column with the new type, backfill, switch reads,
     drop the old column later.
   - **Drop:** stop reading the column/table in a released app version first.
     Only then remove it (with an exception).
   - **NOT NULL:** add the column nullable (or with a default), backfill, then
     set the constraint in a later step.
3. Run the static gate:

   ```bash
   cd backend
   npm run test:migrations
   ```

4. Run the database gate (Docker; disposable PostgreSQL on 127.0.0.1:4217):

   ```bash
   cd backend
   npm run test:migrations:db
   ```

   With a real encrypted backup present it prints `SNAPSHOT=backup <file>` and
   restores that dump. With none it prints `SNAPSHOT=seeded` and proves
   migrations on a fresh database only — **that is not production evidence**.

## Baseline maintenance

`--write-baseline` adds newly applied migrations to the fingerprint file:

```bash
node backend/scripts/migrations/check-destructive.mjs --write-baseline
```

It is additive-only: it refuses to change an existing hash or drop an entry, so
it cannot be used to launder a rewrite. Treat the change like a production
release: run it when the new migrations are applied, review the added rows, and
never regenerate to make a rewrite pass. The baseline file must already exist;
a missing or empty baseline is refused without `--force`, so deleting the file
cannot launder a rewrite. `--force` exists for a reviewed reset of the baseline
and should not be needed in normal work. After Git day, `git diff --name-only`
can replace the baseline.

## What the database gate checks

1. The newest `backups/*.dump.enc` (or `BACKUP_FILE`) passes its sha256 and HMAC,
   is decrypted with `BACKUP_ENCRYPTION_KEY_FILE`, and restores into a disposable
   database. A backup without a key fails; it never falls back silently. A
   `SNAPSHOT=backup` run must also find at least one `User` row, so an empty dump
   cannot pass as restore evidence.
2. `prisma migrate deploy` applies any pending migration to that restored data.
   When the dump is already at the current migration level this is a no-op;
   step 6 is what proves that a pending migration actually runs.
3. `prisma migrate status` reports no pending migration.
4. `prisma migrate diff --from-url ... --to-schema-datamodel prisma/schema.prisma
   --exit-code` reports zero drift.
5. A read/write smoke touches a real table, then deletes its row.
6. A probe migration is appended to a temporary copy of `prisma/` and deployed,
   proving that a genuinely pending migration runs against the restored data.
   The repository's migration history is not modified.
7. The disposable container is removed and asserted gone; the developer or
   production database is never touched.

Keep `BACKUP_ENCRYPTION_KEY_FILE` LF-only. The HMAC helper strips CR/LF, but
`openssl enc -pass file:` uses the line as written, so a CRLF key gives the same
result on every platform only by accident; a single line with no CR is the safe
form.

Rollback policy: a bad migration is fixed forward, or the database is restored
from the backup taken before the deploy. Migrations are never edited after they
have run anywhere shared.
