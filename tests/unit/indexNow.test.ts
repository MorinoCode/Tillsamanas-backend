import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config';
import {
  eventPageUrls,
  indexNowEventUrls,
  isIndexableEvent,
  isPublicEvent,
  pingIndexNow,
  type IndexNowEvent,
} from '../../src/services/indexNow';

const originalKey = config.indexNowKey;
const originalWebUrl = config.publicWebUrl;
const NOW = Date.parse('2026-12-23T12:00:00.000Z');

function publicEvent(overrides: Partial<IndexNowEvent> = {}): IndexNowEvent {
  return {
    id: 'e1',
    title: 'Fika',
    venue: 'Cafe',
    city: 'Stockholm',
    startsAt: '2026-12-24T12:00:00.000Z',
    endsAt: '2026-12-24T14:00:00.000Z',
    joinPolicy: 'OPEN',
    ...overrides,
  };
}

afterEach(() => {
  config.indexNowKey = originalKey;
  config.publicWebUrl = originalWebUrl;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('indexNow', () => {
  it('builds the three localized public event URLs', () => {
    config.publicWebUrl = 'https://web.example.test/';
    expect(eventPageUrls('evt/1 x')).toEqual([
      'https://web.example.test/events/evt%2F1%20x',
      'https://web.example.test/sv/events/evt%2F1%20x',
      'https://web.example.test/en/events/evt%2F1%20x',
    ]);
  });

  it('follows the public event page and sitemap rules before submitting URLs', () => {
    expect(isPublicEvent(publicEvent())).toBe(true);
    expect(isPublicEvent(publicEvent({ isDemo: true }))).toBe(false);
    expect(isPublicEvent(publicEvent({ joinPolicy: 'INVITE_ONLY' }))).toBe(false);

    expect(isIndexableEvent(publicEvent(), NOW)).toBe(true);
    expect(indexNowEventUrls(publicEvent(), NOW)).toHaveLength(3);
    // No end time: the event counts as over at its start.
    expect(
      isIndexableEvent(publicEvent({ endsAt: null }), NOW)
    ).toBe(true);
    expect(indexNowEventUrls(publicEvent({ isDemo: true }), NOW)).toEqual([]);
    expect(indexNowEventUrls(publicEvent({ joinPolicy: 'INVITE_ONLY' }), NOW)).toEqual([]);
    expect(indexNowEventUrls(publicEvent({ cancelledAt: '2026-12-23T10:00:00.000Z' }), NOW)).toEqual([]);
    expect(indexNowEventUrls(publicEvent({ hiddenAt: '2026-12-23T10:00:00.000Z' }), NOW)).toEqual([]);
    expect(indexNowEventUrls(publicEvent({ title: '   ' }), NOW)).toEqual([]);
    expect(indexNowEventUrls(publicEvent({ venue: ' ', city: ' ' }), NOW)).toEqual([]);
    expect(indexNowEventUrls(publicEvent({ venue: '', city: 'Stockholm' }), NOW)).toHaveLength(3);
    expect(indexNowEventUrls(publicEvent({ endsAt: '2026-12-23T11:00:00.000Z' }), NOW)).toEqual([]);
    expect(
      indexNowEventUrls(
        publicEvent({ startsAt: '2026-12-23T11:00:00.000Z', endsAt: null }),
        NOW
      )
    ).toEqual([]);
    expect(indexNowEventUrls(publicEvent({ startsAt: 'not a date', endsAt: null }), NOW)).toEqual([]);
  });

  it('does nothing when the key is missing or the URL list is empty', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    config.indexNowKey = '';
    await expect(pingIndexNow(['https://web.example.test/events/e1'])).resolves.toBe(false);

    config.indexNowKey = 'abc12345-key';
    await expect(pingIndexNow([])).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('submits the changed URLs with the key file location', async () => {
    config.indexNowKey = 'abc12345-key';
    config.publicWebUrl = 'https://web.example.test/';
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    const urls = eventPageUrls('e1');

    await expect(pingIndexNow(urls)).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [endpoint, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(endpoint).toBe('https://api.indexnow.org/indexnow');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/json; charset=utf-8' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init.body))).toEqual({
      host: 'web.example.test',
      key: 'abc12345-key',
      keyLocation: 'https://web.example.test/abc12345-key.txt',
      urlList: urls,
    });
  });

  it('logs and returns false when IndexNow rejects the submission', async () => {
    config.indexNowKey = 'abc12345-key';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(null, { status: 429 }))
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(pingIndexNow(['https://web.example.test/events/e1'])).resolves.toBe(false);
    expect(error).toHaveBeenCalledWith('[indexnow] submission failed with status 429');
  });

  it('logs and returns false when the request fails', async () => {
    config.indexNowKey = 'abc12345-key';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(pingIndexNow(['https://web.example.test/events/e1'])).resolves.toBe(false);
    expect(error).toHaveBeenCalledWith('[indexnow] submission failed:', 'offline');
  });
});
