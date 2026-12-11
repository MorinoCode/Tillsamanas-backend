/**
 * Manual retention run.
 *
 *   npm run retention              # dry-run (default, never deletes)
 *   npm run retention -- --apply   # real run
 *
 * `RETENTION_DRY_RUN=1` in the environment forces a dry-run even with
 * `--apply`, which is the safe setting during a legal hold or the first run in
 * Staging. An unset variable also makes the scheduled worker dry-run; a real
 * scheduled prune needs an explicit `RETENTION_DRY_RUN=0`. The CLI is for an
 * operator who wants a report now.
 */
import { prisma } from '../../src/db/prisma';
import { runRetention } from '../../src/services/retention';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  // The scheduled worker defaults to dry-run when the variable is unset. For a
  // deliberate operator run, `--apply` is the explicit override; an explicit
  // `RETENTION_DRY_RUN=1` still wins and forces a dry-run.
  const forcedDryRun = ['1', 'true', 'yes', 'on'].includes(
    (process.env.RETENTION_DRY_RUN || '').trim().toLowerCase()
  );
  const dryRun = !apply || forcedDryRun;
  const report = await runRetention({ force: true, dryRun, quiet: true });
  console.log(JSON.stringify(report, null, 2));
  if (report.skipped === 'locked') {
    // Exit 0 would tell an operator or automation that the prune happened
    // when another replica held the lock and nothing was deleted.
    console.error('[retention] skipped: another replica holds the advisory lock; nothing was deleted');
    process.exitCode = 2;
  }
  await prisma.$disconnect();
  if (!dryRun && report.total > 0) {
    console.error(`[retention] applied: ${report.total} rows deleted`);
  }
}

main().catch(async (error) => {
  console.error('[retention] failed:', error instanceof Error ? error.message : error);
  await prisma.$disconnect().catch(() => undefined);
  process.exitCode = 1;
});
