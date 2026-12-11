import { prisma } from '../db/prisma';
import { MFA_CHALLENGE_TTL_MS } from '../utils/moderatorJwt';

export const MFA_CHALLENGE_MAX_ATTEMPTS = 5;

/** Create the server-side half of the password-to-MFA handoff. */
export async function createModeratorMfaChallenge(moderatorId: string): Promise<string> {
  const challenge = await prisma.moderatorMfaChallenge.create({
    data: {
      moderatorId,
      expiresAt: new Date(Date.now() + MFA_CHALLENGE_TTL_MS),
    },
    select: { id: true },
  });
  return challenge.id;
}

/**
 * Validate that a challenge is still usable and belongs to the moderator in
 * the signed token.
 */
export async function findUsableModeratorMfaChallenge(
  id: string,
  moderatorId: string
): Promise<{ id: string } | null> {
  const challenge = await prisma.moderatorMfaChallenge.findUnique({
    where: { id },
    select: {
      id: true,
      moderatorId: true,
      attempts: true,
      usedAt: true,
      expiresAt: true,
    },
  });
  if (
    !challenge ||
    challenge.moderatorId !== moderatorId ||
    challenge.usedAt ||
    challenge.expiresAt.getTime() <= Date.now() ||
    challenge.attempts >= MFA_CHALLENGE_MAX_ATTEMPTS
  ) {
    return null;
  }
  return { id: challenge.id };
}

/** Wrong codes consume one of five attempts but leave the challenge usable. */
export async function recordModeratorMfaChallengeFailure(id: string): Promise<void> {
  await prisma.moderatorMfaChallenge.updateMany({
    where: { id, usedAt: null },
    data: { attempts: { increment: 1 } },
  });
}

/**
 * Atomically consume the challenge. Two valid codes racing each other can
 * create at most one session because only one update matches usedAt = null.
 */
export async function consumeModeratorMfaChallenge(id: string): Promise<boolean> {
  const result = await prisma.moderatorMfaChallenge.updateMany({
    where: {
      id,
      usedAt: null,
      expiresAt: { gt: new Date() },
      attempts: { lt: MFA_CHALLENGE_MAX_ATTEMPTS },
    },
    data: { usedAt: new Date() },
  });
  return result.count === 1;
}

/** Old challenge rows have no audit value once expired or consumed. */
export async function pruneModeratorMfaChallenges(now = Date.now()): Promise<number> {
  const cutoff = new Date(now - 24 * 60 * 60 * 1000);
  const result = await prisma.moderatorMfaChallenge.deleteMany({
    where: {
      OR: [
        { expiresAt: { lt: cutoff } },
        { usedAt: { lt: cutoff } },
      ],
    },
  });
  return result.count;
}
