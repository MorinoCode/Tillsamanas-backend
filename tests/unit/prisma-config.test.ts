import { afterEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => vi.fn());

vi.mock('@prisma/client', () => ({ PrismaClient: client }));

describe('Prisma client configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    client.mockClear();
  });

  it('logs warnings and errors in development', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.resetModules();

    const { prisma } = await import('../../src/db/prisma');

    expect(prisma).toBeInstanceOf(client);
    expect(client).toHaveBeenCalledWith({ log: ['warn', 'error'] });
  });

  it('logs errors only outside development', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.resetModules();

    await import('../../src/db/prisma');

    expect(client).toHaveBeenCalledWith({ log: ['error'] });
  });
});
