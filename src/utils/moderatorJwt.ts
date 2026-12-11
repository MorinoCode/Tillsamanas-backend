import jwt from 'jsonwebtoken';
import { config } from '../config';

export interface ModeratorJwtPayload {
  moderatorId: string;
  sessionId: string;
  scope: 'moderator';
}

export interface ModeratorChallengePayload {
  moderatorId: string;
  challengeId: string;
  scope: 'mfa_challenge';
}

/** One policy constant shared by the JWT, database row, API response and tests. */
export const MFA_CHALLENGE_TTL_SECONDS = 5 * 60;
export const MFA_CHALLENGE_TTL_MS = MFA_CHALLENGE_TTL_SECONDS * 1000;

export function generateModeratorToken(moderatorId: string, sessionId: string): string {
  return jwt.sign({ moderatorId, sessionId, scope: 'moderator' }, config.moderatorJwtSecret, {
    expiresIn: config.moderatorJwtExpiresIn,
    audience: 'tillsamanas-moderator',
  } as jwt.SignOptions);
}

export function verifyModeratorToken(token: string): ModeratorJwtPayload {
  const payload = jwt.verify(token, config.moderatorJwtSecret, {
    audience: 'tillsamanas-moderator',
  }) as ModeratorJwtPayload;
  if (payload.scope !== 'moderator' || !payload.moderatorId || !payload.sessionId) {
    throw new Error('Invalid moderator token');
  }
  return payload;
}

/** A password check alone only earns this short-lived challenge, never access. */
export function generateModeratorChallenge(moderatorId: string, challengeId: string): string {
  return jwt.sign(
    { moderatorId, challengeId, scope: 'mfa_challenge' },
    config.moderatorJwtSecret,
    {
      expiresIn: MFA_CHALLENGE_TTL_SECONDS,
      audience: 'tillsamanas-moderator-mfa',
    } as jwt.SignOptions
  );
}

export function verifyModeratorChallenge(token: string): ModeratorChallengePayload {
  const payload = jwt.verify(token, config.moderatorJwtSecret, {
    audience: 'tillsamanas-moderator-mfa',
  }) as ModeratorChallengePayload;
  if (
    payload.scope !== 'mfa_challenge' ||
    !payload.moderatorId ||
    !payload.challengeId
  ) {
    throw new Error('Invalid moderator MFA challenge');
  }
  return payload;
}
