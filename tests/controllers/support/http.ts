import { generateToken } from '../../../src/utils/jwt';
import { prismaMock } from './prisma';
import { session } from './fixtures';

/** Configure the real auth middleware's session lookup and mint a bearer token. */
export function loginAs(userId = 'u1', sessionId = 's1', row: Record<string, any> = {}) {
  prismaMock.session.findUnique.mockResolvedValue(session({ id: sessionId, userId, ...row }));
  return `Bearer ${generateToken({ userId, email: `${userId}@example.test`, sid: sessionId })}`;
}

/** One representation of the Authorization header for every request builder. */
export function authHeader(token: string): Record<string, string> {
  return { Authorization: token };
}

