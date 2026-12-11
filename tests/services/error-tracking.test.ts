import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sentry = vi.hoisted(() => ({
  init: vi.fn(),
  withScope: vi.fn(),
  captureException: vi.fn(),
  flush: vi.fn(),
}));

vi.mock('@sentry/node', () => ({
  init: sentry.init,
  withScope: sentry.withScope,
  captureException: sentry.captureException,
  flush: sentry.flush,
}));

interface ConfigOverrides {
  dsn?: string;
  nodeEnv?: string;
  environment?: string;
  release?: string;
}

async function load(overrides: ConfigOverrides = {}) {
  vi.resetModules();
  const { config } = await import('../../src/config');
  config.nodeEnv = overrides.nodeEnv ?? 'test';
  config.sentry.dsn = overrides.dsn ?? '';
  config.sentry.environment = overrides.environment ?? config.nodeEnv;
  config.sentry.release = overrides.release;
  return import('../../src/services/errorTracking');
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    method: 'POST',
    path: '/api/v1/reset',
    baseUrl: '/api/v1',
    requestId: 'req-1',
    route: { path: '/reset' },
    ...overrides,
  } as any;
}

beforeEach(() => {
  sentry.init.mockReset();
  sentry.withScope.mockReset();
  sentry.captureException.mockReset();
  sentry.flush.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('scrubSentryEvent', () => {
  it('removes payloads, breadcrumbs, identities and frame variables', async () => {
    const { scrubSentryEvent } = await load();
    const event = {
      request: {
        data: { password: 'secret' },
        headers: { authorization: 'Bearer secret' },
        cookies: { sid: 'secret' },
        query_string: 'token=secret',
        url: 'https://api.example.test/reset?token=secret',
      },
      extra: { email: 'member@example.test' },
      breadcrumbs: [{ message: 'secret' }],
      message: 'secret message',
      logentry: { message: 'secret' },
      user: { email: 'member@example.test' },
      contexts: { trace: { id: 'secret' } },
      exception: {
        values: [
          {
            value: 'secret exception',
            stacktrace: {
              frames: [
                {
                  vars: { password: 'secret' },
                  context_line: 'secret line',
                  pre_context: ['secret'],
                  post_context: ['secret'],
                },
              ],
            },
          },
        ],
      },
    } as any;

    const result = scrubSentryEvent(event) as any;

    expect(result.request).toEqual({
      query_string: undefined,
      url: 'https://api.example.test/reset',
    });
    expect(result.extra).toBeUndefined();
    expect(result.breadcrumbs).toBeUndefined();
    expect(result.message).toBeUndefined();
    expect(result.logentry).toBeUndefined();
    expect(result.user).toBeUndefined();
    expect(result.contexts).toBeUndefined();
    expect(result.exception.values[0].value).toBe(
      '[redacted by error-tracking policy]'
    );
    expect(result.exception.values[0].stacktrace.frames[0]).toEqual({});
  });

  it('tolerates a request without a URL', async () => {
    const { scrubSentryEvent } = await load();
    const result = scrubSentryEvent({ request: {} } as any) as any;
    expect(result.request.url).toBeUndefined();
    expect(result.request.query_string).toBeUndefined();
  });

  it('drops an unparseable URL and tolerates a sparse event', async () => {
    const { scrubSentryEvent } = await load();
    const event = {
      request: { url: 'not a url' },
    } as any;
    expect((scrubSentryEvent(event) as any).request.url).toBeUndefined();

    const sparse = { exception: { values: [{}] } } as any;
    expect((scrubSentryEvent(sparse) as any).exception.values[0].value).toBe(
      '[redacted by error-tracking policy]'
    );
    expect(scrubSentryEvent({} as any)).toEqual({});
  });
});

describe('initialisation and capture', () => {
  it('stays a no-op without a DSN or in tests', async () => {
    const withoutDsn = await load();
    withoutDsn.initErrorTracking();
    expect(sentry.init).not.toHaveBeenCalled();

    const testEnv = await load({
      dsn: 'https://key@sentry.example.test/1',
      nodeEnv: 'test',
    });
    testEnv.initErrorTracking();
    expect(sentry.init).not.toHaveBeenCalled();
  });

  it('initialises once with a scrubbing beforeSend and ignores a second call', async () => {
    const { initErrorTracking } = await load({
      dsn: 'https://key@sentry.example.test/1',
      nodeEnv: 'production',
      environment: 'production',
      release: 'rev-1',
    });

    initErrorTracking();
    initErrorTracking();

    expect(sentry.init).toHaveBeenCalledTimes(1);
    const options = sentry.init.mock.calls[0][0];
    expect(options).toMatchObject({
      dsn: 'https://key@sentry.example.test/1',
      environment: 'production',
      release: 'rev-1',
      tracesSampleRate: 0,
    });
    expect(options.beforeSend({ message: 'secret' })).toEqual({});
  });

  it('does not report an unhandled error before initialisation', async () => {
    const before = await load();
    before.captureUnhandled(new Error('before init'), 'worker');
    before.captureBackgroundError(new Error('bg before init'), 'email');
    expect(sentry.withScope).not.toHaveBeenCalled();
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it('captures only after initialisation and tags the request safely', async () => {
    const before = await load();
    before.captureServerError(new Error('before init'), request());
    expect(sentry.withScope).not.toHaveBeenCalled();

    const initialized = await load({
      dsn: 'https://key@sentry.example.test/1',
      nodeEnv: 'production',
    });
    initialized.initErrorTracking();
    const scope = { setTags: vi.fn(), setTag: vi.fn() };
    sentry.withScope.mockImplementation((run: (value: unknown) => void) => run(scope));

    const error = new Error('boom');
    initialized.captureServerError(error, request(), 503);
    expect(scope.setTags).toHaveBeenCalledWith({
      'http.method': 'POST',
      'http.route': '/api/v1/reset',
      'http.status_code': '503',
      request_id: 'req-1',
    });
    expect(sentry.captureException).toHaveBeenCalledWith(error);

    initialized.captureUnhandled('raw', 'worker');
    expect(scope.setTag).toHaveBeenCalledWith('source', 'worker');
    initialized.captureBackgroundError(new Error('bg'), 'email');
    expect(scope.setTag).toHaveBeenCalledWith('source', 'email');
    expect(sentry.captureException).toHaveBeenCalledTimes(3);
  });

  it('falls back to unknown request metadata', async () => {
    const { initErrorTracking, sentryRequestTags } = await load({
      dsn: 'https://key@sentry.example.test/1',
      nodeEnv: 'production',
    });
    initErrorTracking();
    expect(sentryRequestTags(request({ requestId: undefined }))).toMatchObject({
      request_id: 'unknown',
    });
  });

  it('flushes only after initialisation', async () => {
    const before = await load();
    await before.flushErrorTracking();
    expect(sentry.flush).not.toHaveBeenCalled();

    const initialized = await load({
      dsn: 'https://key@sentry.example.test/1',
      nodeEnv: 'production',
    });
    initialized.initErrorTracking();
    await initialized.flushErrorTracking(123);
    expect(sentry.flush).toHaveBeenCalledWith(123);
  });
});
