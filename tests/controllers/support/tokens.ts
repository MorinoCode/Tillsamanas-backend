import { createAppealToken } from '../../../src/services/appealTokens';
import { createPreferencesToken, createUnsubscribeToken } from '../../../src/services/emailTokens';
import { NOW } from './fixtures';

export function appealToken(
  userId = 'u1',
  email = 'u1@example.test',
  suspendedAt = new Date(NOW)
): string {
  return createAppealToken(userId, { email, suspendedAt });
}

export function preferencesToken(
  userId = 'u1',
  email: string | null = 'u1@example.test'
): string {
  return createPreferencesToken(userId, email ?? undefined);
}

export function unsubscribeToken(
  userId = 'u1',
  email: string | null = 'u1@example.test'
): string {
  return createUnsubscribeToken(userId, email ?? undefined);
}
