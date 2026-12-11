import { app } from './support/context';
import { describe, expect, it } from 'vitest';
import request from 'supertest';

describe('public metadata', () => {
  it('serves guidelines and cities', async () => {
    const guidelines = await request(app).get('/api/v1/meta/guidelines');
    expect(guidelines.status).toBe(200);
    expect(guidelines.body.success).toBe(true);
    expect(guidelines.body.data.reportReasons.length).toBeGreaterThan(0);

    const cities = await request(app).get('/api/v1/meta/cities');
    expect(cities.status).toBe(200);
    expect(Array.isArray(cities.body.data)).toBe(true);
  });
});
