import { createAppealToken } from '../../../src/services/appealTokens';
import { createPreferencesToken, createUnsubscribeToken } from '../../../src/services/emailTokens';

export function appealToken(userId = 'u1'): string {
  return createAppealToken(userId);
}

export function preferencesToken(userId = 'u1'): string {
  return createPreferencesToken(userId);
}

export function unsubscribeToken(userId = 'u1'): string {
  return createUnsubscribeToken(userId);
}
