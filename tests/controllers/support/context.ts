import { beforeEach, vi } from 'vitest';
import type { Express } from 'express';

import { resetPrisma, prismaMock } from './prisma';
import { bcryptMock, ioMock } from './hoisted';
import { user } from './fixtures';
import { createApp } from '../../../src/app';
import { config } from '../../../src/config';

export { bcryptMock, config, ioMock };

/**
 * The controller suite's single process boundary. Mocks are registered here,
 * before the real app is loaded, so every controller module sees the same fake
 * Prisma/session/Redis/mail/socket boundary. A test file only imports `app`;
 * it never recreates the wiring.
 */
vi.mock('../../../src/db/prisma', async () => ({
  prisma: (await import('./prisma')).prismaMock,
}));
vi.mock('../../../src/db/redis', () => ({ getRedisClient: () => null }));
vi.mock('bcryptjs', async () => ({
  default: (await import('./hoisted')).bcryptMock,
}));
vi.mock('../../../src/services/mailer', () => ({ sendMail: vi.fn() }));
vi.mock('../../../src/services/errorTracking', () => ({
  captureServerError: vi.fn(),
  captureBackgroundError: vi.fn(),
}));
vi.mock('../../../src/modules/chat/chat.gateway', async () => {
  const { ioMock } = await import('./hoisted');
  return {
    getSocketIO: () => ioMock.io,
    disconnectSessionSockets: ioMock.disconnectSessionSockets,
  };
});

export let app: Express;

const baseAllowlist = [...config.moderationIpAllowlist];

/** Everything mutable that tests touch is reset before every request. */
function resetControllerContext(): void {
  vi.clearAllMocks();
  resetPrisma();
  bcryptMock.hash.mockImplementation(async (value: string) => `hash:${value}`);
  bcryptMock.compare.mockImplementation(
    async (value: string, hash: string) => hash === `hash:${value}`
  );
  ioMock.to.mockReturnValue({ emit: ioMock.emit });
  config.reportEmail = 'safety@example.test';
  config.mail.webhookSecret = 'test-webhook-secret';
  config.opsAlertWebhookUrl = '';
  config.moderationIpAllowlist = [...baseAllowlist];

  prismaMock.emailOutbox.createMany.mockResolvedValue({ count: 1 });
  prismaMock.emailOutbox.findMany.mockResolvedValue([]);
  prismaMock.emailOutbox.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.emailOutbox.deleteMany.mockResolvedValue({ count: 0 });
  prismaMock.session.findMany.mockResolvedValue([]);
  prismaMock.memberMfa.findUnique.mockResolvedValue(null);
  prismaMock.webAuthnCredential.findMany.mockResolvedValue([]);
  prismaMock.webAuthnCredential.count.mockResolvedValue(0);
  prismaMock.eventAttendee.findMany.mockResolvedValue([]);
  prismaMock.session.create.mockResolvedValue({ id: 's1' });
  prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.securityEvent.create.mockResolvedValue({});
  prismaMock.knownDevice.findUnique.mockResolvedValue({
    id: 'd1',
    lastSeenAt: new Date(),
    createdAt: new Date(),
  });
  prismaMock.knownDevice.update.mockResolvedValue({});
  prismaMock.authToken.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.authToken.findUnique.mockResolvedValue({ userId: 'u1' });
  prismaMock.user.update.mockResolvedValue(user());
  prismaMock.emailChangeRequest.deleteMany.mockResolvedValue({ count: 0 });

  // A fresh Express instance per test: middleware/router state cannot leak
  // from one case into the next. The module-level app exists only so imports
  // have a live binding before the first beforeEach.
  app = createApp();
}

// Registered once here, not copied into every domain file.
beforeEach(resetControllerContext);
