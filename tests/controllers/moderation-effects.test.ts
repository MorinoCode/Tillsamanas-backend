import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, person, report } from './support/fixtures';
import { asMod, authAsReauthenticated } from './support/moderator';

vi.mock('../../src/services/moderation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/moderation')>();
  return { ...actual, finishSuspension: vi.fn(actual.finishSuspension) };
});

import { finishSuspension } from '../../src/services/moderation';

const finishSuspensionMock = vi.mocked(finishSuspension);

function arrangeProfileSuspension() {
  authAsReauthenticated();
  prismaMock.report.findUnique.mockResolvedValueOnce(
    report({ targetType: 'PROFILE', targetUserId: 'u2' })
  );
  prismaMock.report.updateMany.mockResolvedValueOnce({ count: 1 });
  prismaMock.user.findUnique
    .mockResolvedValueOnce(person('u2', 'Member Two'))
    .mockResolvedValueOnce(person('u1', 'Reporter'));
  prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.user.update.mockResolvedValue({});
  prismaMock.notification.create.mockResolvedValue({
    id: 'n1',
    type: 'REPORT_RESOLVED',
    data: '{}',
    createdAt: NOW,
  });
}

describe('moderation post-resolution suspension effects', () => {
  it('returns success after a committed suspension when the email queue fails', async () => {
    arrangeProfileSuspension();
    prismaMock.emailOutbox.createMany.mockRejectedValueOnce(new Error('outbox down'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const res = await asMod(request(app)
        .post('/api/v1/moderation/reports/r1/resolve')
        .send({ suspensionDays: 3, suspensionReason: 'abuse' }));

      expect(res.status).toBe(200);
      expect(consoleError).toHaveBeenCalledWith(
        '[moderation] suspension email could not be queued:',
        'outbox down'
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it('still notifies the reporter when the committed suspension effect rejects', async () => {
    arrangeProfileSuspension();
    finishSuspensionMock.mockRejectedValueOnce(new Error('suspension unavailable'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const res = await asMod(request(app)
        .post('/api/v1/moderation/reports/r1/resolve')
        .send({ suspensionDays: 3, suspensionReason: 'abuse' }));

      expect(res.status).toBe(200);
      expect(finishSuspensionMock).toHaveBeenCalledTimes(1);
      expect(prismaMock.notification.create).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(
        '[moderation] post-resolution suspension effect failed:',
        'suspension unavailable'
      );
    } finally {
      consoleError.mockRestore();
    }
  });
});
