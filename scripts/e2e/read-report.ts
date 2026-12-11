/**
 * Read one stored report for the website E2E suite.
 *
 *   npx tsx scripts/e2e/read-report.ts <reportId>
 *
 * The chat-safety spec proves that the report a member filed from a message
 * bubble really reached the database. Going through the moderation API would
 * need a second moderator MFA login, and two concurrent workers racing the same
 * 30-second TOTP step is exactly what made the hosting journey flaky. This is a
 * read-only lookup on the suite's own disposable database; it prints one JSON
 * line and nothing else.
 */
import { prisma } from '../../src/db/prisma';

async function main(): Promise<void> {
  const id = process.argv[2];
  if (!id) throw new Error('usage: read-report.ts <reportId>');

  const report = await prisma.report.findUnique({
    where: { id },
    select: {
      id: true,
      reporterId: true,
      targetType: true,
      targetId: true,
      reason: true,
      status: true,
      details: true,
      createdAt: true,
    },
  });

  process.stdout.write(`${JSON.stringify(report)}\n`);
  await prisma.$disconnect();
}

main().catch(async (error) => {
  console.error('[read-report]', (error as Error).message);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
