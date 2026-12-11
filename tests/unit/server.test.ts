import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const server = {
    listen: vi.fn((_port: number, callback?: () => void) => {
      callback?.();
      return server;
    }),
    close: vi.fn((callback?: () => void) => callback?.()),
  };
  const io = {
    close: vi.fn((callback?: () => void) => callback?.()),
  };
  return {
    server,
    io,
    createServer: vi.fn((_app?: unknown) => server),
    initRedis: vi.fn(),
    getRedisClient: vi.fn(),
    closeRedis: vi.fn(),
    initRateLimiters: vi.fn(),
    initSocketIO: vi.fn(),
    startEmailWorker: vi.fn(),
    startEmailCanary: vi.fn(),
    startOpsMonitor: vi.fn(),
    captureUnhandled: vi.fn(),
    captureServerError: vi.fn(),
    flushErrorTracking: vi.fn(),
    initErrorTracking: vi.fn(),
    disconnect: vi.fn(),
  };
});

vi.mock('http', () => ({ default: { createServer: h.createServer } }));
vi.mock('../../src/db/prisma', () => ({
  prisma: { $disconnect: h.disconnect, $queryRaw: vi.fn() },
}));
vi.mock('../../src/db/redis', () => ({
  initRedis: h.initRedis,
  getRedisClient: h.getRedisClient,
  closeRedis: h.closeRedis,
}));
vi.mock('../../src/middlewares/rateLimit', async () => {
  const actual = await vi.importActual<typeof import('../../src/middlewares/rateLimit')>(
    '../../src/middlewares/rateLimit'
  );
  return { ...actual, initRateLimiters: h.initRateLimiters };
});
vi.mock('../../src/modules/chat/chat.gateway', async () => {
  const actual = await vi.importActual<typeof import('../../src/modules/chat/chat.gateway')>(
    '../../src/modules/chat/chat.gateway'
  );
  return { ...actual, initSocketIO: h.initSocketIO };
});
vi.mock('../../src/services/emailOutbox', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/emailOutbox')>(
    '../../src/services/emailOutbox'
  );
  return { ...actual, startEmailWorker: h.startEmailWorker };
});
vi.mock('../../src/services/emailCanary', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/emailCanary')>(
    '../../src/services/emailCanary'
  );
  return { ...actual, startEmailCanary: h.startEmailCanary };
});
vi.mock('../../src/services/opsMonitor', () => ({ startOpsMonitor: h.startOpsMonitor }));
vi.mock('../../src/services/errorTracking', () => ({
  captureUnhandled: h.captureUnhandled,
  captureServerError: h.captureServerError,
  flushErrorTracking: h.flushErrorTracking,
  initErrorTracking: h.initErrorTracking,
}));

const handlers = new Map<string, (value: unknown) => unknown>();

function resetMocks(): void {
  handlers.clear();
  h.server.listen.mockClear();
  h.server.close.mockClear();
  h.io.close.mockReset().mockImplementation((callback?: () => void) => callback?.());
  h.createServer.mockClear().mockReturnValue(h.server);
  h.initRedis.mockReset().mockResolvedValue({ client: true });
  h.getRedisClient.mockReset().mockReturnValue({ client: true });
  h.closeRedis.mockReset().mockResolvedValue(undefined);
  h.initRateLimiters.mockReset();
  h.initSocketIO.mockReset().mockResolvedValue(h.io);
  h.startEmailWorker.mockReset().mockReturnValue(vi.fn());
  h.startEmailCanary.mockReset().mockResolvedValue(vi.fn());
  h.startOpsMonitor.mockReset().mockReturnValue(vi.fn());
  h.captureUnhandled.mockReset();
  h.captureServerError.mockReset();
  h.flushErrorTracking.mockReset().mockResolvedValue(undefined);
  h.initErrorTracking.mockReset();
  h.disconnect.mockReset().mockResolvedValue(undefined);
}

function captureProcessHandlers(): void {
  vi.spyOn(process, 'on').mockImplementation(((event: string, handler: (value: unknown) => unknown) => {
    handlers.set(event, handler);
    return process;
  }) as any);
}

function exitSpy() {
  return vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined as never) as any);
}

async function boot() {
  await import('../../src/server');
  await vi.waitFor(() => expect(h.server.listen).toHaveBeenCalled());
}

beforeEach(() => {
  vi.resetModules();
  resetMocks();
  captureProcessHandlers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('server bootstrap', () => {
  it('wires every process boundary, logs the listen address and shuts down once', async () => {
    const exit = exitSpy();
    await boot();

    expect(h.initErrorTracking).toHaveBeenCalledTimes(1);
    expect(h.initRedis).toHaveBeenCalledTimes(1);
    expect(h.initRateLimiters).toHaveBeenCalledTimes(1);
    expect(h.createServer).toHaveBeenCalledTimes(1);
    const serverApp = h.createServer.mock.calls[0]?.[0] as any;
    expect(typeof serverApp.get).toBe('function');
    expect(typeof serverApp.get('trust proxy')).toBe('function');
    const health = await request(serverApp).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ status: 'ok' });

    const malformed = await request(serverApp)
      .post('/api/v1/auth/register')
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ success: false });
    expect(h.captureServerError).not.toHaveBeenCalled();
    expect(h.initSocketIO).toHaveBeenCalledWith(h.server, expect.any(Array), { client: true });
    expect(h.startEmailWorker).toHaveBeenCalledTimes(1);
    expect(h.startEmailCanary).toHaveBeenCalledTimes(1);
    expect(h.startOpsMonitor).toHaveBeenCalledTimes(1);
    expect(h.server.listen).toHaveBeenCalledWith(expect.any(Number), expect.any(Function));
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('Backend running on: http://localhost:')
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('Redis: connected')
    );

    expect(handlers.has('SIGTERM')).toBe(true);
    expect(handlers.has('SIGINT')).toBe(true);
    handlers.get('SIGTERM')!('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));

    expect(h.io.close).toHaveBeenCalledTimes(1);
    expect(h.startEmailWorker.mock.results[0].value).toHaveBeenCalledTimes(1);
    expect(await h.startEmailCanary.mock.results[0].value).toHaveBeenCalledTimes(1);
    expect(h.startOpsMonitor.mock.results[0].value).toHaveBeenCalledTimes(1);
    expect(h.disconnect).toHaveBeenCalledTimes(1);
    expect(h.closeRedis).toHaveBeenCalledTimes(1);
    expect(h.flushErrorTracking).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith('SIGTERM received: draining connections');
    expect(console.log).toHaveBeenCalledWith(
      'HTTP server, sockets, database and redis closed'
    );

    handlers.get('SIGTERM')!('SIGTERM');
    expect(h.io.close).toHaveBeenCalledTimes(1);
    // Boots the whole app; under the default 64-way parallel suite the 5s
    // default flaked while every other assertion stayed green.
  }, 20_000);

  it('handles SIGINT through the same guarded shutdown', async () => {
    const exit = exitSpy();
    await boot();

    handlers.get('SIGINT')!('SIGINT');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(console.log).toHaveBeenCalledWith('SIGINT received: draining connections');
  });

  it('logs disabled Redis when no shared client is configured', async () => {
    h.getRedisClient.mockReturnValue(null);
    await boot();
    expect(console.log).toHaveBeenCalledWith('🔌 Redis: disabled (single instance mode)');
  });

  it('exits 1 when graceful shutdown fails', async () => {
    const exit = exitSpy();
    h.disconnect.mockRejectedValue(new Error('db close failed'));
    await boot();

    handlers.get('SIGTERM')!('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(console.error).toHaveBeenCalledWith(
      'Error during shutdown:',
      expect.objectContaining({ message: 'db close failed' })
    );
  });

  it('forces a stuck graceful shutdown to exit after ten seconds', async () => {
    const exit = exitSpy();
    await boot();
    vi.useFakeTimers();
    h.io.close.mockImplementation(() => {});

    handlers.get('SIGTERM')!('SIGTERM');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(exit).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(
      'Graceful shutdown timed out, exiting'
    );
  });

  it('captures a rejected promise and an uncaught exception before exiting', async () => {
    const exit = exitSpy();
    await boot();

    const rejection = new Error('background broke');
    handlers.get('unhandledRejection')!(rejection);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(h.captureUnhandled).toHaveBeenCalledWith(rejection, 'unhandledRejection');
    expect(console.error).toHaveBeenCalledWith(
      '[process] unhandledRejection:',
      rejection
    );

    const thrown = new Error('callback threw');
    handlers.get('uncaughtException')!(thrown);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(2));
    expect(h.captureUnhandled).toHaveBeenCalledWith(thrown, 'uncaughtException');
    expect(h.flushErrorTracking).toHaveBeenCalledTimes(2);
  });

  it('force-exits a fatal process error when the error flush hangs', async () => {
    const exit = exitSpy();
    h.flushErrorTracking.mockReturnValue(new Promise(() => {}));
    await boot();
    vi.useFakeTimers();

    handlers.get('unhandledRejection')!(new Error('hang'));
    await vi.advanceTimersByTimeAsync(2_000);

    expect(exit).toHaveBeenCalledWith(1);
  });

  it('reports a bootstrap failure, flushes and exits 1 without listening', async () => {
    const exit = exitSpy();
    const failure = new Error('redis unavailable');
    h.initRedis.mockRejectedValue(failure);

    await import('../../src/server');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(h.captureUnhandled).toHaveBeenCalledWith(failure, 'bootstrap');
    expect(console.error).toHaveBeenCalledWith('Failed to start server:', failure);
    expect(h.flushErrorTracking).toHaveBeenCalledTimes(1);
    expect(h.server.listen).not.toHaveBeenCalled();
  });
});
