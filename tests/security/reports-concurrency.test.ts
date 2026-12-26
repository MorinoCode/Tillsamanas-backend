import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { NOW, user } from '../controllers/support/fixtures';
import { authHeader, loginAs } from '../controllers/support/http';
import { REPORT_REASONS } from '../../src/services/guidelines';

const reason = REPORT_REASONS[0];

function submitReport(token: string) {
  return request(app)
    .post('/api/v1/reports')
    .set(authHeader(token))
    .send({ targetType: 'PROFILE', targetId: 'u2', reason });
}

describe('report daily quota concurrency', () => {
  it('rejects a request whose in-lock recount reaches the daily cap', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u2' }));
    prismaMock.report.count.mockResolvedValueOnce(0).mockResolvedValueOnce(10);

    const res = await submitReport(token);

    expect(res.status).toBe(429);
    expect(prismaMock.report.create).not.toHaveBeenCalled();
    expect(prismaMock.$queryRaw).toHaveBeenCalled();
  });

  it('lets only one of two concurrent requests through when nine reports exist', async () => {
    const token = loginAs();
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u2' }));
    const state = { count: 9 };
    prismaMock.report.count.mockImplementation(async () => state.count);
    prismaMock.report.create.mockImplementation(async () => {
      state.count += 1;
      return { id: `r${state.count}`, status: 'PENDING', createdAt: NOW };
    });
    let tail = Promise.resolve();
    prismaMock.$transaction.mockImplementation((arg: unknown) => {
      const run = tail.then(() => (arg as (tx: unknown) => unknown)(prismaMock));
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    });

    const responses = await Promise.all([submitReport(token), submitReport(token)]);
    const statuses = responses.map((res) => res.status).sort();

    expect(statuses).toEqual([201, 429]);
    expect(state.count).toBe(10);
    expect(prismaMock.report.create).toHaveBeenCalledTimes(1);
  });
});
