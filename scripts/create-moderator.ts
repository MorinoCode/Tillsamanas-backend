/**
 * Create or update an internal moderator without putting a password in shell
 * history. Run with MODERATOR_EMAIL and MODERATOR_PASSWORD in the environment.
 */
import bcrypt from 'bcryptjs';
import { prisma } from '../src/db/prisma';
import { createEnrollment } from '../src/services/moderatorMfa';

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
  const existing = await prisma.moderator.findUnique({ where: { email } });
  const rotateMfa = process.env.MODERATOR_ROTATE_MFA === '1';
  const hasEnrollment = Boolean(existing?.mfaEnabled && existing?.totpSecretEnc);
  const enrollment = hasEnrollment && !rotateMfa ? null : createEnrollment(email);
  // The credential write and both revocations are one transaction: a partial
  // failure must not leave the new password/MFA live with old sessions alive.
  const moderator = await prisma.$transaction(async (tx) => {
    const row = await tx.moderator.upsert({
      where: { email },
      update: {
        passwordHash,
        name,
        isActive: true,
        ...(enrollment
          ? {
              mfaEnabled: true,
              totpSecretEnc: enrollment.encryptedSecret,
              recoveryCodeHashes: enrollment.recoveryCodeHashes,
              mfaEnrolledAt: new Date(),
              lastTotpStep: null,
            }
          : {}),
      },
      create: {
        email,
        passwordHash,
        name,
        mfaEnabled: true,
        totpSecretEnc: enrollment!.encryptedSecret,
        recoveryCodeHashes: enrollment!.recoveryCodeHashes,
        mfaEnrolledAt: new Date(),
      },
      select: { id: true, email: true, name: true, mfaEnabled: true },
    });
    await tx.moderatorSession.updateMany({
      where: { moderatorId: row.id, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'credential_rotation' },
    });
    await tx.moderatorMfaChallenge.updateMany({
      where: { moderatorId: row.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    // Test-only fault injection, deliberately after both revocation writes:
    // proves the whole credential + revocation transaction rolls back.
    if (
      process.env.NODE_ENV === 'test' &&
      process.env.MODERATOR_CLI_TEST_FAIL_BEFORE_COMMIT === '1'
    ) {
      throw new Error('injected moderator credential transaction failure');
    }
    return row;
  });
  console.log(`Moderator ready: ${moderator.email} (${moderator.id})`);
  if (enrollment) {
    console.log('\nMFA enrolled. Store these recovery codes offline and never commit them:');
    for (const code of enrollment.recoveryCodes) console.log(`  ${code}`);
    console.log(`\nAuthenticator URI: ${enrollment.uri}`);
    console.log('This is the only time the recovery codes are shown.\n');
  } else {
    console.log('Existing TOTP enrollment retained. Set MODERATOR_ROTATE_MFA=1 to rotate it.');
  }
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await prisma.$disconnect();
  process.exit(1);
});