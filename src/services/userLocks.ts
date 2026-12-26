import type { Prisma } from '@prisma/client';

/**
 * Serialize blocks and invitation sends/accepts for one member pair. Both
 * callers lock the same sorted pair before any event lock, so a block racing
 * an invite always has a single order and the in-transaction block check sees
 * the committed result.
 */
export async function lockUserPair(
  tx: Prisma.TransactionClient,
  a: string,
  b: string
): Promise<void> {
  const [first, second] = [a, b].sort();
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${first}))::text AS locked`;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${second}))::text AS locked`;
}

/** Take the User row lock shared by MFA completion and every session/challenge revocation. */
export async function lockUserRow(
  tx: Prisma.TransactionClient,
  userId: string
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
}

/**
 * Take the per-user advisory lock used by erasure and read the live tombstone
 * flag. Callers must do all account-scoped writes after this returns true: a
 * false result means the account is already erased and nothing may be written.
 */
export async function lockLiveUser(
  tx: Prisma.TransactionClient,
  userId: string,
  options: { forUpdate?: boolean } = {}
): Promise<boolean> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))::text AS locked`;
  const rows = (options.forUpdate
    ? await tx.$queryRaw`SELECT id, "deletedAt" FROM "User" WHERE id = ${userId} FOR UPDATE`
    : await tx.$queryRaw`SELECT id, "deletedAt" FROM "User" WHERE id = ${userId}`) as Array<{
    id: string;
    deletedAt: Date | null;
  }>;
  return rows.length > 0 && !rows[0].deletedAt;
}
