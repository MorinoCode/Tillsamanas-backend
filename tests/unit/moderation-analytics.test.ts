import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockUserFindMany = vi.fn();
const mockUserGroupBy = vi.fn();
const mockEventFindMany = vi.fn();
const mockReportCount = vi.fn();
const mockReportFindMany = vi.fn();

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    user: {
      findMany: (...args: unknown[]) => mockUserFindMany(...args),
      groupBy: (...args: unknown[]) => mockUserGroupBy(...args),
    },
    event: {
      findMany: (...args: unknown[]) => mockEventFindMany(...args),
    },
    report: {
      count: (...args: unknown[]) => mockReportCount(...args),
      findMany: (...args: unknown[]) => mockReportFindMany(...args),
    },
  },
}));

import { analyticsMethods } from '../../src/modules/moderation/moderation.analytics.controller';

function makeRes() {
  const res: any = { statusCode: 200, body: null, headers: {} as Record<string, string> };
  res.setHeader = (name: string, value: string) => {
    res.headers[name.toLowerCase()] = value;
    return res;
  };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  return res;
}

describe('moderation analytics endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('computes weekly signups, top Swedish cities, fill/cancellation rates and avg report response', async () => {
    const now = new Date();
    mockUserFindMany.mockResolvedValue([
      { createdAt: now },
      { createdAt: new Date(now.getTime() - 2 * 24 * 3600_000) },
    ]);
    mockUserGroupBy.mockResolvedValue([
      { city: 'Stockholm', _count: { _all: 42 } },
      { city: 'Göteborg', _count: { _all: 15 } },
    ]);
    mockEventFindMany
      .mockResolvedValueOnce([
        { city: 'Stockholm', spotsLeft: 20, _count: { attendees: 15 } },
        { city: 'Göteborg', spotsLeft: 10, _count: { attendees: 5 } },
      ])
      .mockResolvedValueOnce([
        { cancelledAt: null },
        { cancelledAt: null },
        { cancelledAt: null },
        { cancelledAt: now },
      ]);
    mockReportCount.mockResolvedValue(3);
    mockReportFindMany.mockResolvedValue([
      { createdAt: new Date(now.getTime() - 4 * 3600_000), resolvedAt: now },
      { createdAt: new Date(now.getTime() - 2 * 3600_000), resolvedAt: now },
    ]);

    const res = makeRes();
    await analyticsMethods.analytics({ query: { refresh: '1' } } as any, res, vi.fn());

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body.data.weeklySignups).toHaveLength(8);
    expect(res.body.data.topCities[0]).toEqual({
      city: 'Stockholm',
      members: 42,
      upcomingEvents: 1,
    });
    expect(res.body.data.events).toEqual({
      totalUpcoming: 2,
      avgFillRatePercent: 63,
      cancellationRatePercent: 25,
    });
    expect(res.body.data.reports).toEqual({
      pending: 3,
      resolvedLast30d: 2,
      avgResponseHours: 3,
    });
  });
});
