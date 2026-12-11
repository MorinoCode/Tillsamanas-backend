import request from 'supertest';

import { app } from './context';
import { mod, modSession, MOD_SECRET } from './fixtures';
import { authHeader } from './http';
import { prismaMock } from './prisma';
import { totpCode } from '../../../src/services/moderatorMfa';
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

/** Begin the real password login and return its MFA challenge token. */
export async function startChallenge(): Promise<string> {
  prismaMock.moderator.findUnique.mockResolvedValueOnce(mod());
  prismaMock.moderatorMfaChallenge.create.mockResolvedValue({ id: 'ch1' });
  prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
  const login = await request(app)
    .post('/api/v1/moderation/auth/login')
    .send({ email: 'MOD@example.test', password: 'pass' });
  if (login.status !== 200) {
    throw new Error(`moderator login failed: ${login.status} ${JSON.stringify(login.body)}`);
  }
  return login.body.data.challengeToken;
}

/** Perform the successful recent-reauth step against an authenticated session. */
export async function reauthModerator(bearer: string): Promise<request.Response> {
  prismaMock.moderator.findUnique.mockResolvedValueOnce(mod());
  prismaMock.moderator.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.moderatorSession.update.mockResolvedValue({});
  prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
  return request(app)
    .post('/api/v1/moderation/auth/reauth')
    .set(authHeader(`Bearer ${bearer}`))
    .send({ password: 'pass', code: totpCode(MOD_SECRET) });
}

/** Run the complete login → MFA → recent-reauth context, with an optional pre-reauth check. */
export async function moderatorFlow(
  beforeReauth?: (bearer: string) => Promise<void>
): Promise<{ mfa: request.Response; bearer: string; reauth: request.Response }> {
  const mfa = await completeMfa(await startChallenge());
  if (mfa.status !== 200) {
    throw new Error(`moderator MFA failed: ${mfa.status} ${JSON.stringify(mfa.body)}`);
  }
  const bearer = mfa.body.data.token;
  if (beforeReauth) await beforeReauth(bearer);
  prismaMock.moderatorSession.findUnique.mockResolvedValue(modSession({ id: 's1' }));
  prismaMock.moderator.findUnique.mockReset();
  prismaMock.moderator.findUnique.mockResolvedValue(mod());
  const reauth = await reauthModerator(bearer);
  return { mfa, bearer, reauth };
}

/** Complete the real TOTP step; the test keeps the response for its assertions. */
export async function completeMfa(challengeToken: string): Promise<request.Response> {
  prismaMock.moderatorMfaChallenge.findUnique.mockResolvedValue({
    id: 'ch1',
    moderatorId: 'm1',
    attempts: 0,
    usedAt: null,
    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
  });
  prismaMock.moderator.findUnique.mockResolvedValueOnce(mod());
  prismaMock.moderator.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.moderatorMfaChallenge.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.moderatorSession.findFirst.mockResolvedValue(null);
  prismaMock.moderatorSession.create.mockResolvedValue({
    id: 's1',
    idleExpiresAt: new Date(Date.now() + 30 * 60 * 1000),
    absoluteExpiresAt: new Date(Date.now() + 480 * 60 * 1000),
  });
  prismaMock.moderator.update.mockResolvedValue({});
  prismaMock.moderatorAuthEvent.create.mockResolvedValue({ id: 'a1' });
  return request(app)
    .post('/api/v1/moderation/auth/mfa')
    .send({ challengeToken, code: totpCode(MOD_SECRET) });
}
