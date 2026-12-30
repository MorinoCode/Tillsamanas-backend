import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMocks = vi.hoisted(() => ({ queryRaw: vi.fn() }));
const metricsMocks = vi.hoisted(() => ({ build: vi.fn() }));

vi.mock('../../src/db/prisma', () => ({
  prisma: { $queryRaw: prismaMocks.queryRaw },
}));
vi.mock('../../src/services/metricsReport', () => ({
  buildMetricsReport: metricsMocks.build,
}));

import { afterEach } from 'vitest';
import { config } from '../../src/config';
import { createApp } from '../../src/app';
import { authCounters } from '../../src/services/authMetrics';

const originalMetricsToken = config.metricsToken;
const originalIsProduction = config.isProduction;

afterEach(() => {
  config.metricsToken = originalMetricsToken;
  config.isProduction = originalIsProduction;
});

describe('Express app', () => {
  beforeEach(() => {
    prismaMocks.queryRaw.mockReset();
  });

  it('delegates the Express trust-proxy decision to the moderation matcher', () => {
    const app = createApp();
    const trust = app.get('trust proxy');
    expect(typeof trust).toBe('function');
    expect(trust('203.0.113.9')).toBe(false);
  });

  it('answers the public liveness check without touching the database', async () => {
    const app = createApp();
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      service: 'Tillsamanas Unified Backend',
      region: 'Sweden',
    });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(prismaMocks.queryRaw).not.toHaveBeenCalled();
  });

  it('exposes the headers a browser download and support flow need', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/api/health')
      .set('Origin', 'http://localhost:3344');
    const exposed = String(res.headers['access-control-expose-headers'] || '').toLowerCase();
    expect(exposed).toContain('x-request-id');
    // Without this a data export or event calendar always downloads as the
    // client fallback name.
    expect(exposed).toContain('content-disposition');
  });

  it('reports readiness only when the database answers', async () => {
    const app = createApp();
    prismaMocks.queryRaw.mockResolvedValueOnce([{ '?column?': 1 }]);
    await expect(request(app).get('/api/ready')).resolves.toMatchObject({
      status: 200,
      body: { status: 'ready' },
    });

    prismaMocks.queryRaw.mockRejectedValueOnce(new Error('db down'));
    await expect(request(app).get('/api/ready')).resolves.toMatchObject({
      status: 503,
      body: { status: 'not_ready' },
    });
  });

  it('serves the same OpenAPI object used by the docs', async () => {
    const app = createApp();
    const res = await request(app).get('/api/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toMatch(/^3\./);
    expect(res.body.info.version).toBe('1.0.0');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('hides the metrics endpoint until a token is configured', async () => {
    const app = createApp();
    await expect(request(app).get('/api/metrics')).resolves.toMatchObject({
      status: 404,
      body: { success: false, message: 'Not found' },
    });
  });

  it('serves a metrics scrape only with the configured bearer token', async () => {
    config.metricsToken = 'metrics-secret';
    metricsMocks.build.mockResolvedValue('tillsamanas_db_up 1\n');
    const app = createApp();

    const denied = await request(app)
      .get('/api/metrics')
      .set('Authorization', 'Bearer wrong');
    expect(denied.status).toBe(404);
    expect(denied.body).toEqual({ success: false, message: 'Not found' });

    const res = await request(app)
      .get('/api/metrics')
      .set('Authorization', 'Bearer metrics-secret');
    expect(res.status).toBe(200);
    expect(res.text).toBe('tillsamanas_db_up 1\n');
    expect(res.headers['content-type']).toContain('text/plain');
    expect(metricsMocks.build).toHaveBeenCalledTimes(1);
  });

  it('answers 503 when the metrics report throws unexpectedly', async () => {
    config.metricsToken = 'metrics-secret';
    metricsMocks.build.mockRejectedValue(new Error('serialization bug'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();

    const res = await request(app)
      .get('/api/metrics')
      .set('Authorization', 'Bearer metrics-secret');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ success: false, message: 'Metrics unavailable' });
    expect(console.error).toHaveBeenCalledWith(
      '[metrics] report failed:',
      'serialization bug'
    );
  });

  it('mounts the versioned API and counts an unauthenticated member route once', async () => {
    const app = createApp();
    const before = authCounters().unauthorized;
    const res = await request(app).get('/api/v1/users/me');
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ success: false });
    expect(authCounters().unauthorized).toBe(before + 1);
  });

  it('serves public metadata without a database', async () => {
    const app = createApp();
    const res = await request(app).get('/api/v1/meta/cities');
    expect(res.status).toBe(200);
  });

  it('keeps the interactive docs mounted', async () => {
    const app = createApp();
    const res = await request(app).get('/api/docs/');
    expect(res.status).toBe(200);
  });

  it('sets Strict-Transport-Security in production mode', async () => {
    config.isProduction = true;
    const app = createApp();
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers['strict-transport-security']).toBe(
      'max-age=31536000; includeSubDomains'
    );
  });
});
