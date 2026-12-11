import type { NextFunction, Request, Response } from 'express';
import { routeLabel } from '../utils/routeLabel';

/**
 * Buckets chosen for an API whose p95 budget is about 2s: enough resolution
 * below 250ms to see cache hits, and a +Inf catch-all so a stall is visible.
 */
export const HISTOGRAM_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

export type HistogramEntry = {
  method: string;
  route: string;
  buckets: number[];
  sum: number;
  count: number;
};

export type HistogramTotals = {
  buckets: number[];
  sum: number;
  count: number;
};

let requests = 0;
let serverErrors = 0;
let socketAuthFailures = 0;
let socketDisconnects = 0;

/**
 * Labels are only method and the *templated* route. That set is bounded by the
 * code (a few dozen series), so memory cannot grow with traffic. The histogram
 * is per process: a scraper must sum replicas, never average (see
 * docs/OBSERVABILITY.md).
 */
const durations = new Map<string, HistogramEntry>();

function seriesFor(method: string, route: string): HistogramEntry {
  const key = `${method}\u0000${route}`;
  let entry = durations.get(key);
  if (!entry) {
    entry = {
      method,
      route,
      buckets: HISTOGRAM_BUCKETS.map(() => 0),
      sum: 0,
      count: 0
    };
    durations.set(key, entry);
  }
  return entry;
}

/** Record one observation. Exported so the acceptance suite can pin boundaries. */
export function recordHttpDuration(method: string, route: string, seconds: number): void {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  const entry = seriesFor(method, route);
  entry.count += 1;
  entry.sum += seconds;
  for (let index = 0; index < HISTOGRAM_BUCKETS.length; index += 1) {
    if (seconds <= HISTOGRAM_BUCKETS[index]) entry.buckets[index] += 1;
  }
}

export function httpMetrics(req: Request, res: Response, next: NextFunction): void {
  requests += 1;
  const startedAt = process.hrtime.bigint();
  let recorded = false;

  const finish = () => {
    if (recorded) return;
    recorded = true;
    if (res.statusCode >= 500) serverErrors += 1;
    const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
    // Read the route at finish: by then Express has matched the handler, so
    // `/api/v1/events/<uuid>` collapses into `/api/v1/events/:id`.
    recordHttpDuration(req.method, routeLabel(req), seconds);
  };

  res.once('finish', finish);
  // A client that disconnects never fires `finish`; the observation is still
  // real work and belongs in the latency picture.
  res.once('close', finish);
  next();
}

export function httpHistogram(): HistogramEntry[] {
  return [...durations.values()]
    .map((entry) => ({ ...entry, buckets: [...entry.buckets] }))
    .sort((a, b) => a.method.localeCompare(b.method) || a.route.localeCompare(b.route));
}

export function httpHistogramTotals(entries: HistogramEntry[] = httpHistogram()): HistogramTotals {
  const buckets = HISTOGRAM_BUCKETS.map(() => 0);
  let sum = 0;
  let count = 0;
  for (const entry of entries) {
    for (let index = 0; index < buckets.length; index += 1) {
      buckets[index] += entry.buckets[index];
    }
    sum += entry.sum;
    count += entry.count;
  }
  return { buckets, sum, count };
}

/** Difference between two cumulative snapshots, clamped against a reset. */
export function histogramDelta(before: HistogramTotals, after: HistogramTotals): HistogramTotals {
  return {
    buckets: HISTOGRAM_BUCKETS.map((_bucket, index) =>
      Math.max(0, (after.buckets[index] ?? 0) - (before.buckets[index] ?? 0))
    ),
    sum: Math.max(0, after.sum - before.sum),
    count: Math.max(0, after.count - before.count)
  };
}

/**
 * Prometheus-style upper bound of the bucket containing `quantile`.
 * Returns `null` with no observations and `Infinity` when the quantile falls in
 * the +Inf bucket (i.e. slower than the largest finite bound).
 */
export function histogramQuantile(histogram: HistogramTotals, quantile: number): number | null {
  if (!(quantile > 0 && quantile <= 1)) {
    throw new Error('quantile must be in (0, 1]');
  }
  if (histogram.count <= 0) return null;
  const rank = quantile * histogram.count;
  for (let index = 0; index < HISTOGRAM_BUCKETS.length; index += 1) {
    if ((histogram.buckets[index] ?? 0) >= rank) return HISTOGRAM_BUCKETS[index];
  }
  return Number.POSITIVE_INFINITY;
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** Prometheus text exposition for the latency histogram, sorted and stable. */
export function renderHistogramLines(): string[] {
  const name = 'tillsamanas_http_request_duration_seconds';
  const lines = [
    `# HELP ${name} HTTP request duration in seconds on this replica (labels: method, templated route).`,
    `# TYPE ${name} histogram`
  ];
  for (const entry of httpHistogram()) {
    const labels = `method="${escapeLabel(entry.method)}",route="${escapeLabel(entry.route)}"`;
    HISTOGRAM_BUCKETS.forEach((bucket, index) => {
      lines.push(`${name}_bucket{${labels},le="${bucket}"} ${entry.buckets[index]}`);
    });
    // +Inf is implicitly the count; rendering it explicitly keeps the series
    // valid for scrapers that expect every bucket, including +Inf.
    lines.push(`${name}_bucket{${labels},le="+Inf"} ${entry.count}`);
    lines.push(`${name}_sum{${labels}} ${entry.sum.toFixed(6)}`);
    lines.push(`${name}_count{${labels}} ${entry.count}`);
  }
  return lines;
}

export function httpCounters() {
  return { requests, serverErrors, socketAuthFailures, socketDisconnects };
}

/** A revoked/expired socket credential is a reliability and safety signal. */
export function recordSocketAuthFailure(): void {
  socketAuthFailures += 1;
}

/** A disconnect spike is often the first sign of a proxy or Redis failure. */
export function recordSocketDisconnect(): void {
  socketDisconnects += 1;
}
