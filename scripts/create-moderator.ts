/**
 * Create or update an internal moderator without putting a password in shell
 * history. Run with MODERATOR_EMAIL and MODERATOR_PASSWORD in the environment.
 */
import bcrypt from 'bcryptjs';
import { prisma } from '../src/db/prisma';

async function main() {
  const email = process.env.MODERATOR_EMAIL?.trim().toLowerCase();
  const password = process.env.MODERATOR_PASSWORD;
  const name = process.env.MODERATOR_NAME?.trim() || 'Safety moderator';

  if (!email || !password) {
    throw new Error('Set MODERATOR_EMAIL and MODERATOR_PASSWORD');
  }
  if (password.length < 12) {
    throw new Error('MODERATOR_PASSWORD must be at least 12 characters');
  }

  const passwordHash = await bcrypt.hash(password, 12);
  // The credential write and session revocation are one transaction so a
  // partial failure cannot leave the new password live with old sessions alive.
  const moderator = await prisma.$transaction(async (tx) => {
    const row = await tx.moderator.upsert({
      where: { email },
      update: {
        passwordHash,
        name,
        isActive: true,
      },
      create: {
        email,
        passwordHash,
        name,
      },
      select: { id: true, email: true, name: true },
    });
    await tx.moderatorSession.updateMany({
      where: { moderatorId: row.id, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'credential_rotation' },
    });
    if (
      process.env.NODE_ENV === 'test' &&
      process.env.MODERATOR_CLI_TEST_FAIL_BEFORE_COMMIT === '1'
    ) {
      throw new Error('injected moderator credential transaction failure');
    }
    return row;
  });
  console.log(`Moderator ready: ${moderator.email} (${moderator.id})`);
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await prisma.$disconnect();
  process.exit(1);
});
