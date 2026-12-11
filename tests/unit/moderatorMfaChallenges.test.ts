import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMocks = vi.hoisted(() => ({
  create: vi.fn(),
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  deleteMany: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({
  prisma: { moderatorMfaChallenge: prismaMocks },
}));

import { MFA_CHALLENGE_TTL_MS } from '../../src/utils/moderatorJwt';
import {
  MFA_CHALLENGE_MAX_ATTEMPTS,
  consumeModeratorMfaChallenge,
  createModeratorMfaChallenge,
  findUsableModeratorMfaChallenge,
  pruneModeratorMfaChallenges,
  recordModeratorMfaChallengeFailure,
} from '../../src/services/moderatorMfaChallenges';

const NOW = new Date('2026-12-06T12:00:00.000Z');

function challenge(overrides: Record<string, any> = {}) {
  return {
    id: 'c1',
    moderatorId: 'm1',
    attempts: 0,
    usedAt: null,
    expiresAt: new Date(NOW.getTime() + 60_000),
    ...overrides,
  };
}

describe('moderatorMfaChallenges', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    prismaMocks.create.mockResolvedValue({ id: 'c1' });
    prismaMocks.findUnique.mockResolvedValue(challenge());
    prismaMocks.updateMany.mockResolvedValue({ count: 1 });
    prismaMocks.deleteMany.mockResolvedValue({ count: 2 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a challenge with the signed token TTL', async () => {
    await expect(createModeratorMfaChallenge('m1')).resolves.toBe('c1');
    expect(prismaMocks.create).toHaveBeenCalledWith({
      data: {
        moderatorId: 'm1',
        expiresAt: new Date(NOW.getTime() + MFA_CHALLENGE_TTL_MS),
      },
      select: { id: true },
    });
  });

  it('accepts a live challenge that belongs to the moderator', async () => {
    await expect(findUsableModeratorMfaChallenge('c1', 'm1')).resolves.toEqual({ id: 'c1' });
  });

  it.each([
    ['missing', null],
    ['owned by another moderator', challenge({ moderatorId: 'm2' })],
    ['already used', challenge({ usedAt: NOW })],
    ['expired', challenge({ expiresAt: NOW })],
    ['out of attempts', challenge({ attempts: MFA_CHALLENGE_MAX_ATTEMPTS })],
  ])('rejects a %s challenge', async (_name, row) => {
    prismaMocks.findUnique.mockResolvedValue(row);
    await expect(findUsableModeratorMfaChallenge('c1', 'm1')).resolves.toBeNull();
  });

  it('counts a wrong code against only an unused challenge', async () => {
    await recordModeratorMfaChallengeFailure('c1');
    expect(prismaMocks.updateMany).toHaveBeenCalledWith({
      where: { id: 'c1', usedAt: null },
      data: { attempts: { increment: 1 } },
    });
  });

  it('consumes only one live, unused challenge out of a race', async () => {
    await expect(consumeModeratorMfaChallenge('c1')).resolves.toBe(true);
    expect(prismaMocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'c1',
        usedAt: null,
        expiresAt: { gt: NOW },
        attempts: { lt: MFA_CHALLENGE_MAX_ATTEMPTS },
      },
      data: { usedAt: NOW },
    });

    prismaMocks.updateMany.mockResolvedValue({ count: 0 });
    await expect(consumeModeratorMfaChallenge('c1')).resolves.toBe(false);
  });

  it('prunes challenges a day past expiry or use', async () => {
    await expect(pruneModeratorMfaChallenges(NOW.getTime())).resolves.toBe(2);
    const cutoff = new Date(NOW.getTime() - 24 * 60 * 60 * 1000);
    expect(prismaMocks.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { expiresAt: { lt: cutoff } },
          { usedAt: { lt: cutoff } },
        ],
      },
    });
  });
});
