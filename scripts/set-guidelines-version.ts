import { prisma } from '../src/db/prisma';

/**
 * Test-only data setup for the re-acceptance browser journey.
 *
 * Registration always accepts the current version, so the only way to exercise
 * a returning member with an older acceptance is to change the stored row. This
 * writes real database state; the browser still proves the UI and the API.
 *
 *   npx tsx scripts/set-guidelines-version.ts <email> <version>
 */
async function main() {
  const [email, version] = process.argv.slice(2);
  if (!email || !version) {
    throw new Error('usage: set-guidelines-version.ts <email> <version>');
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('refusing to run the test fixture against production');
  }
  if (!email.endsWith('@example.test')) {
    throw new Error('refusing to change a non-test account');
  }

  const result = await prisma.user.updateMany({
    where: { email },
    data: { guidelinesVersion: version },
  });
  if (result.count !== 1) {
    throw new Error(`expected one member for ${email}, updated ${result.count}`);
  }
  console.info(`[playwright] ${email} now accepts guidelines ${version}`);
}

main()
  .catch((error) => {
    console.error('[playwright] guidelines setup failed:', (error as Error).message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
