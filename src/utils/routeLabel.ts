import type { Request } from 'express';

/**
 * The route Express matched, with parameters left in place
 * (`/api/v1/events/:id`), never the raw URL.
 *
 * Using `req.path` here would create one metric series (and one Sentry tag) per
 * id, which is an unbounded cardinality leak. A request that never matched a
 * route is reported as `unmatched` so 404 scanners collapse into one series.
 */
export function routeLabel(req: Request): string {
  const routePath = req.route?.path;
  if (typeof routePath !== 'string') return 'unmatched';
  const mount = req.baseUrl || '';
  if (mount) return `${mount}${routePath}`;

  // Express restores baseUrl when the router unwinds, which can happen before
  // an async finish listener or an error handler runs. req.path still holds the
  // full path (without the query), so rebuild the mount prefix from the number
  // of segments in the route template. Only the prefix is taken from req.path;
  // parameter values never enter the label.
  const routeSegments = routePath.split('/').filter(Boolean).length;
  if (routeSegments === 0) return req.path || routePath;
  const pathSegments = req.path.split('/').filter(Boolean);
  if (pathSegments.length < routeSegments) return routePath;
  const prefix = pathSegments
    .slice(0, pathSegments.length - routeSegments)
    .join('/');
  return prefix ? `/${prefix}${routePath}` : routePath;
}
