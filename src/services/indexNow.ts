import { config } from '../config';

const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';
const INDEXNOW_TIMEOUT_MS = 5000;

/** Event fields that decide whether the public page exists and belongs in search. */
export interface IndexNowEvent {
  id: string;
  title: string;
  venue: string;
  city: string;
  startsAt: Date | string;
  endsAt?: Date | string | null;
  isDemo?: boolean | null;
  joinPolicy?: string | null;
  cancelledAt?: Date | string | null;
  hiddenAt?: Date | string | null;
}

/** A public event has a page; demo and invite-only rows do not. */
export function isPublicEvent(
  event: Pick<IndexNowEvent, 'isDemo' | 'joinPolicy'>
): boolean {
  return event.isDemo !== true && event.joinPolicy !== 'INVITE_ONLY';
}

/**
 * Mirrors the sitemap and event page rules: public, not cancelled or hidden,
 * titled, with a place, and not yet over.
 */
export function isIndexableEvent(
  event: IndexNowEvent,
  now: number = Date.now()
): boolean {
  if (!isPublicEvent(event) || event.cancelledAt || event.hiddenAt) return false;
  if (!event.title.trim()) return false;
  if (!event.venue.trim() && !event.city.trim()) return false;

  const parsedEnd = event.endsAt ? new Date(event.endsAt).getTime() : Number.NaN;
  const endMs = Number.isFinite(parsedEnd)
    ? parsedEnd
    : new Date(event.startsAt).getTime();
  return Number.isFinite(endMs) && endMs > now;
}

/** Localized public web URLs for one event. */
export function eventPageUrls(id: string): string[] {
  const origin = config.publicWebUrl.replace(/\/+$/, '');
  const encoded = encodeURIComponent(id);
  return [
    `${origin}/events/${encoded}`,
    `${origin}/sv/events/${encoded}`,
    `${origin}/en/events/${encoded}`,
  ];
}

/** Localized URLs to submit for an event, or none when it has no listed page. */
export function indexNowEventUrls(
  event: IndexNowEvent,
  now: number = Date.now()
): string[] {
  return isIndexableEvent(event, now) ? eventPageUrls(event.id) : [];
}

/**
 * Tell IndexNow (Bing, Yandex and other engines) that a public event page
 * changed. Best effort: a missing key or a failed request never affects the
 * event write; failures are logged for operators.
 */
export async function pingIndexNow(urls: string[]): Promise<boolean> {
  const key = config.indexNowKey;
  if (!key || urls.length === 0) return false;
  try {
    const origin = new URL(config.publicWebUrl);
    const response = await fetch(INDEXNOW_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        host: origin.host,
        key,
        keyLocation: `${origin.origin}/${key}.txt`,
        urlList: urls,
      }),
      signal: AbortSignal.timeout(INDEXNOW_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error(`[indexnow] submission failed with status ${response.status}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error('[indexnow] submission failed:', (error as Error).message);
    return false;
  }
}
