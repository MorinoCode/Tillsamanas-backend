import request from 'supertest';

import { app } from './context';
import { mod, modSession } from './fixtures';
import { authHeader } from './http';
import { prismaMock } from './prisma';
import { generateModeratorToken } from '../../../src/utils/moderatorJwt';

export function moderatorToken(): string {
  return generateModeratorToken('m1', 's1');
}

/** Inject an authenticated moderator session plus the defaults moderation controllers expect. */
export function authAs(sessionOverrides: Record<string, any> = {}): void {
  prismaMock.moderatorSession.findUnique.mockResolvedValue(modSession(sessionOverrides));
  prismaMock.moderator.findUnique.mockResolvedValue(mod());
  prismaMock.moderatorSession.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
  prismaMock.moderationAction.create.mockResolvedValue({ id: 'act1' });
  prismaMock.emailOutbox.createMany.mockResolvedValue({ count: 1 });
  prismaMock.emailOutbox.findMany.mockResolvedValue([]);
}

export function authAsReauthenticated(overrides: Record<string, any> = {}): void {
  authAs({ reauthenticatedAt: new Date(), ...overrides });
}

export function asMod(req: request.Test): request.Test {
  return req.set(authHeader(`Bearer ${moderatorToken()}`));
}

/** Prime the fake database for a successful password-only moderator login. */
export function mockModeratorLogin(overrides: Record<string, any> = {}): void {
  const moderator = mod(overrides);
  prismaMock.moderator.findUnique.mockResolvedValueOnce(moderator).mockResolvedValueOnce(moderator);
  prismaMock.moderatorSession.findFirst.mockResolvedValue(null);
  prismaMock.moderatorSession.create.mockResolvedValue({
    id: 's1',
    idleExpiresAt: new Date(Date.now() + 30 * 60 * 1000),
    absoluteExpiresAt: new Date(Date.now() + 480 * 60 * 1000),
  });
  prismaMock.moderator.update.mockResolvedValue({});
  prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
}

/** Log in with password only and return the response (its bearer token is in data.token). */
export async function loginModerator(): Promise<request.Response> {
  mockModeratorLogin();
  const login = await request(app)
    .post('/api/v1/moderation/auth/login')
    .send({ email: 'MOD@example.test', password: 'pass' });
  if (login.status !== 200) {
    throw new Error(`moderator login failed: ${login.status} ${JSON.stringify(login.body)}`);
  }
  return login;
}

/** Perform the successful recent-reauth step against an authenticated session. */
export async function reauthModerator(bearer: string): Promise<request.Response> {
  prismaMock.moderator.findUnique.mockResolvedValueOnce(mod());
  prismaMock.moderatorSession.update.mockResolvedValue({});
  prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
  return request(app)
    .post('/api/v1/moderation/auth/reauth')
    .set(authHeader(`Bearer ${bearer}`))
    .send({ password: 'pass' });
}

/** Run the complete login → recent-reauth context, with an optional pre-reauth check. */
export async function moderatorFlow(
  beforeReauth?: (bearer: string) => Promise<void>
): Promise<{ login: request.Response; bearer: string; reauth: request.Response }> {
  const login = await loginModerator();
  const bearer = login.body.data.token;
  prismaMock.moderatorSession.updateMany.mockResolvedValue({ count: 1 });
  if (beforeReauth) await beforeReauth(bearer);
  prismaMock.moderatorSession.findUnique.mockResolvedValue(modSession({ id: 's1' }));
  prismaMock.moderator.findUnique.mockReset();
  prismaMock.moderator.findUnique.mockResolvedValue(mod());
  const reauth = await reauthModerator(bearer);
  return { login, bearer, reauth };
}
