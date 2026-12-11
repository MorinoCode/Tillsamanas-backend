import { encryptTotpSecret, hashRecoveryCodes } from '../../../src/services/moderatorMfa';

const NOW = new Date('2026-12-06T12:00:00.000Z');
export const MOD_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

export function user(overrides: Record<string, any> = {}): any {
  return {
    id: 'u1',
    email: 'u1@example.test',
    name: 'Member One',
    age: 30,
    city: 'Stockholm',
    bio: 'Hello',
    avatarUrl: '/avatar.png',
    photos: '[]',
    interests: 'fika',
    languages: 'FA,SV,EN',
    password: 'hash:correct',
    isVerified: true,
    isDemo: false,
    locale: 'en',
    latitude: 59.33,
    longitude: 18.06,
    guidelinesVersion: '2026-01',
    guidelinesAcceptedAt: NOW,
    emailNotifications: true,
    eventReminders: true,
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
    suspendedAt: null,
    suspendedUntil: null,
    ...overrides,
  };
}

export function session(overrides: Record<string, any> = {}): any {
  return {
    id: 's1',
    userId: 'u1',
    revokedAt: null,
    lastUsedAt: new Date(),
    idleExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    absoluteExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    user: { deletedAt: null, suspendedAt: null, suspendedUntil: null },
    ...overrides,
  };
}

export function participant(overrides: Record<string, any> = {}): any {
  return {
    id: 'u2',
    name: 'Member Two',
    age: 29,
    city: 'Malmö',
    avatarUrl: null,
    isVerified: false,
    isDemo: false,
    deletedAt: null,
    ...overrides,
  };
}

export function event(overrides: Record<string, any> = {}): any {
  return {
    id: 'e1',
    hostId: 'u2',
    title: 'Fika',
    persianTitle: 'فیکا',
    category: 'CAFE',
    startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    endsAt: new Date(Date.now() + 26 * 60 * 60 * 1000),
    city: 'Stockholm',
    venue: 'Cafe',
    publicArea: null,
    privateVenue: null,
    privateVenueHistory: [],
    description: 'Come along',
    privateDetails: null,
    priceSEK: 0,
    isFree: true,
    spotsLeft: 10,
    joinPolicy: 'OPEN',
    cancelledReason: null,
    isDemo: false,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    host: { id: 'u2', name: 'Member Two', email: 'u2@example.test' },
    attendees: [],
    ...overrides,
  };
}

export function invite(overrides: Record<string, any> = {}): any {
  return {
    id: 'i1',
    type: 'PLAN',
    senderId: 'u1',
    recipientId: 'u2',
    eventId: null,
    planType: 'Fika',
    planWhen: 'Friday',
    planLocation: 'Cafe',
    planNote: 'See you',
    status: 'PENDING',
    createdAt: NOW,
    sender: participant({ id: 'u1', name: 'Member One' }),
    recipient: participant({ id: 'u2', name: 'Member Two' }),
    event: null,
    ...overrides,
  };
}

export function message(overrides: Record<string, any> = {}): any {
  return {
    id: 'm1',
    conversationId: 'c1',
    senderId: 'u2',
    text: 'Hello',
    isRead: false,
    hiddenAt: null,
    clientMessageId: null,
    createdAt: NOW,
    ...overrides,
  };
}

export function conversation(overrides: Record<string, any> = {}): any {
  return {
    id: 'c1',
    user1Id: 'u1',
    user2Id: 'u2',
    contextType: 'EVENT',
    contextTitle: 'Fika',
    invite: { eventId: 'e1', event: { isDemo: false }, status: 'ACCEPTED' },
    user1: participant({ id: 'u1', name: 'Member One' }),
    user2: participant(),
    messages: [],
    updatedAt: NOW,
    ...overrides,
  };
}

export function future(minutes = 24 * 60): Date {
  return new Date(Date.now() + minutes * 60 * 1000);
}

export function eventBody(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    title: 'Fika gathering',
    category: 'CULTURE',
    startsAt: future().toISOString(),
    city: 'Stockholm',
    venue: 'Cafe',
    imageUrl: '/assets/event.png',
    description: 'Come and meet people',
    priceSEK: 0,
    joinPolicy: 'OPEN',
    ...overrides,
  };
}

export function registrationBody(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    email: 'New@Example.test',
    password: 'long-enough-password',
    name: 'New Member',
    age: 28,
    city: 'Stockholm',
    acceptGuidelines: true,
    lang: 'sv',
    ...overrides,
  };
}

export function pendingEventInvite(overrides: Record<string, any> = {}): any {
  return invite({
    recipientId: 'u2',
    type: 'EVENT',
    eventId: 'e1',
    event: event({ hostId: 'u1', joinPolicy: 'OPEN' }),
    ...overrides,
  });
}

export function inviteRecipient(overrides: Record<string, any> = {}): any {
  return user({
    id: 'u2',
    name: 'Member Two',
    email: 'u2@example.test',
    locale: 'en',
    ...overrides,
  });
}

export function person(
  id: string,
  name: string,
  email = `${id}@example.test`
): Record<string, any> {
  return { id, name, email, deletedAt: null };
}

export function mod(overrides: Record<string, any> = {}): any {
  return {
    id: 'm1',
    email: 'mod@example.test',
    name: 'Moderator',
    passwordHash: 'hash:pass',
    isActive: true,
    mfaEnabled: true,
    totpSecretEnc: encryptTotpSecret(MOD_SECRET),
    recoveryCodeHashes: hashRecoveryCodes(['AAAA-BBBB']),
    lastTotpStep: null,
    lastLoginAt: null,
    createdAt: NOW,
    ...overrides,
  };
}

export function modSession(overrides: Record<string, any> = {}): any {
  return {
    id: 's1',
    moderatorId: 'm1',
    ip: '127.0.0.1',
    userAgent: null,
    reauthenticatedAt: null,
    idleExpiresAt: future(30),
    absoluteExpiresAt: future(480),
    revokedAt: null,
    moderator: { isActive: true, mfaEnabled: true },
    ...overrides,
  };
}

export function report(overrides: Record<string, any> = {}): any {
  return {
    id: 'r1',
    reporterId: 'u1',
    targetType: 'MESSAGE',
    targetId: 'msg1',
    targetUserId: null,
    reason: 'SPAM',
    details: 'details',
    status: 'PENDING',
    readAt: null,
    createdAt: NOW,
    resolvedAt: null,
    resolvedBy: null,
    resolutionNote: null,
    evidence: null,
    reporter: person('u1', 'Reporter'),
    targetUser: null,
    ...overrides,
  };
}

export function appeal(overrides: Record<string, any> = {}): any {
  return {
    id: 'ap1',
    userId: 'u2',
    status: 'PENDING',
    message: 'Please review',
    suspensionReason: 'Harassment',
    suspendedUntil: future(1440),
    createdAt: NOW,
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    user: { ...person('u2', 'Member Two'), locale: 'en' },
    ...overrides,
  };
}

export { NOW };
