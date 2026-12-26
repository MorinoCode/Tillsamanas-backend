import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { NOW, user } from '../controllers/support/fixtures';
import { authHeader, loginAs } from '../controllers/support/http';

describe('host-review daily quota concurrency', () => {
  it('creates one pending request and one alert when two requests race', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(
      user({ isVerified: false, canHostOverride: false })
    );
    const rows: Array<{ id: string; status: string; createdAt: Date }> = [];
    prismaMock.hostReviewRequest.findFirst.mockImplementation(
      async () => rows.find((row) => row.status === 'PENDING') ?? null
    );
    prismaMock.hostReviewRequest.count.mockImplementation(async () => rows.length);
    prismaMock.hostReviewRequest.create.mockImplementation(async () => {
      const row = { id: `h${rows.length + 1}`, status: 'PENDING', createdAt: NOW };
      rows.push(row);
      return row;
    });
    // Serialize the interactive transactions the way the advisory lock does.
    let tail = Promise.resolve();
    prismaMock.$transaction.mockImplementation((arg: unknown) => {
      const run = tail.then(() => (arg as (tx: unknown) => unknown)(prismaMock));
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    });

    const [first, second] = await Promise.all([
      request(app)
        .post('/api/v1/users/me/host-review')
        .set(authHeader(token))
        .send({ note: 'first' }),
      request(app)
        .post('/api/v1/users/me/host-review')
        .set(authHeader(token))
        .send({ note: 'second' }),
    ]);

    expect([first.status, second.status].filter((status) => status === 202)).toHaveLength(1);
    expect(rows).toHaveLength(1);
    expect(prismaMock.hostReviewRequest.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.$queryRaw).toHaveBeenCalled();
  });
});
