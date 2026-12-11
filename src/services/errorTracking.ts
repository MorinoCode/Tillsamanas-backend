import * as Sentry from '@sentry/node';
import type { Request } from 'express';
import { config } from '../config';
import { routeLabel } from '../utils/routeLabel';

let initialized = false;

/** Keep stack/path context while removing request payloads and free text. */
export function scrubSentryEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (event.request) {
    delete event.request.data;
    delete event.request.headers;
    delete event.request.cookies;
    event.request.query_string = undefined;
    if (event.request.url) {
      try {
        const url = new URL(event.request.url);
        event.request.url = `${url.origin}${url.pathname}`;
      } catch {
        event.request.url = undefined;
      }
    }
  }
  // Exception and background-worker messages can contain an email,
  // message fragment or evidence value. Keep the stack and path, not the
  // free-text payload. Breadcrumbs/extra are commonly request-derived too.
  delete event.extra;
  delete event.breadcrumbs;
  delete event.message;
  delete event.logentry;
  delete event.user;
  delete event.contexts;
  if (event.exception?.values) {
    for (const exception of event.exception.values) {
      exception.value = '[redacted by error-tracking policy]';
      for (const frame of exception.stacktrace?.frames || []) {
        delete frame.vars;
        delete frame.context_line;
        delete frame.pre_context;
        delete frame.post_context;
      }
    }
  }
  return event;
}

/**
 * Initialise Sentry before the Express app starts. It is deliberately a no-op
 * in tests and when SENTRY_DSN is empty, so every local/e2e command keeps
 * working without an external account.
 *
 * No product analytics live here: this is only for 5xx and unhandled errors.
 */
export function initErrorTracking(): void {
  if (initialized || !config.sentry.dsn || config.nodeEnv === 'test') return;

  Sentry.init({
    dsn: config.sentry.dsn,
    environment: config.sentry.environment,
    release: config.sentry.release,
    // Error tracking only. Traces, sessions and product analytics are opt-in
    // later, after the event model is defined.
    tracesSampleRate: 0,
    beforeSend(event) {
      return scrubSentryEvent(event);
    }
  });
  initialized = true;
}

/**
 * Tags are the only request metadata that survive `scrubSentryEvent` (contexts
 * are removed with the rest of the payload). The route is the templated one, so
 * an id never becomes a tag value; `request_id` is what joins a user-visible
 * id, the server log line and the Sentry event.
 */
export function sentryRequestTags(req: Request, statusCode = 500): Record<string, string> {
  return {
    'http.method': req.method,
    'http.route': routeLabel(req),
    'http.status_code': String(statusCode),
    request_id: req.requestId || 'unknown'
  };
}

/** Capture only unexpected server faults, never an expected 4xx. */
export function captureServerError(
  error: unknown,
  req: Request,
  statusCode = 500
): void {
  if (!initialized) return;
  Sentry.withScope((scope) => {
    scope.setTags(sentryRequestTags(req, statusCode));
    Sentry.captureException(error);
  });
}

export function captureUnhandled(error: unknown, source: string): void {
  if (!initialized) return;
  Sentry.withScope((scope) => {
    scope.setTag('source', source);
    Sentry.captureException(error);
  });
}

/** Report background worker failures without leaking message/email content. */
export function captureBackgroundError(error: unknown, source: string): void {
  captureUnhandled(error, source);
}

export async function flushErrorTracking(timeoutMs = 2_000): Promise<void> {
  if (!initialized) return;
  await Sentry.flush(timeoutMs);
}
