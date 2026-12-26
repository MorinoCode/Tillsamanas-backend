import jwt from 'jsonwebtoken';
import { config } from '../config';

export interface ModeratorJwtPayload {
  moderatorId: string;
  sessionId: string;
  scope: 'moderator';
}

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
