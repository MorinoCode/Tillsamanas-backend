import express from 'express';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import { config } from './config';
import { isTrustedModerationProxy, normalizeIp } from './services/moderatorNetwork';
import { swaggerDocument } from './config/swagger';
import { prisma } from './db/prisma';
import { authRoutes } from './modules/auth/auth.routes';
import { userRoutes } from './modules/users/users.routes';
import { eventRoutes } from './modules/events/events.routes';
import { inviteRoutes } from './modules/invites/invites.routes';
import { chatRoutes } from './modules/chat/chat.routes';
import { reportRoutes } from './modules/reports/reports.routes';
import { notificationRoutes } from './modules/notifications/notifications.routes';
import { metaRoutes } from './modules/meta/meta.routes';
import { webhookRoutes } from './modules/webhooks/webhooks.routes';
import { emailRoutes } from './modules/email/email.routes';
import { moderationRoutes } from './modules/moderation/moderation.routes';
import { appealRoutes } from './modules/appeals/appeals.routes';
import { homeCardRoutes } from './modules/homeCards/homeCards.routes';
import { homeMemberRoutes } from './modules/homeMembers/homeMembers.routes';
import { uploadRoutes } from './modules/uploads/uploads.routes';
import { UploadsController } from './modules/uploads/uploads.controller';
import { errorHandler } from './middlewares/error';
import { apiLimiter, readyLimiter } from './middlewares/rateLimit';
import { publicCache } from './middlewares/publicCache';
import { correlation } from './middlewares/correlation';
import { httpMetrics } from './middlewares/metrics';
import { sanitizeInput } from './middlewares/sanitizeInput';
import { buildMetricsReport } from './services/metricsReport';
import { INSTANCE_ID } from './utils/instance';
import { timingSafeEqual } from 'crypto';

function tokenMatches(expected: string, supplied: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApp() {
  const app = express();

  // Global Middlewares
  app.disable('x-powered-by');
  // Baseline security headers on every API response (defense-in-depth alongside reverse proxy).
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (config.isProduction) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  // Express's default numeric trust-proxy trusts any immediate peer, which
  // lets a sibling container spoof req.ip (and evade per-IP rate limits).
  // Trust only the configured ingress proxy; the moderation helper applies the
  // same rule independently. There is deliberately no numeric escape hatch.
  app.set('trust proxy', (ip: string) =>
    isTrustedModerationProxy(normalizeIp(ip))
  );
  // Correlation runs before parsing and routing so even a malformed body is
  // logged with an id. The header is echoed for support; the CORS exposure
  // below is what lets a browser read it.
  app.use(correlation);
  app.use(
    cors({
      origin: config.corsOrigin,
      // Data exports and event calendar files are cross-origin downloads, so
      // the browser can only read the server-chosen filename when this header
      // is exposed.
      exposedHeaders: ['x-request-id', 'content-disposition'],
      // Flag-off keeps the pre-migration response headers byte-identical. The
      // cookie-refresh flow needs credentialed CORS for the same allowed
      // origins; the moderation console is served by this API and is unaffected.
      credentials: config.authRefreshCookie,
    })
  );
  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(sanitizeInput);
  app.use(httpMetrics);

  // Liveness: process is up (used by the container healthcheck). `instance`
  // lets the sticky-routing test (and an operator debugging one replica) tell
  // which process answered; it is a name, never a secret.
  app.get('/api/health', (req, res) => {
    res.set('cache-control', 'no-store');
    res.status(200).json({
      status: 'ok',
      instance: INSTANCE_ID,
      timestamp: new Date().toISOString(),
      service: 'Tillsamanas Unified Backend',
      region: 'Sweden'
    });
  });

  // Readiness: this instance can actually serve traffic (database reachable).
  // Every call runs a database query, so the probe is rate limited before it.
  app.get('/api/ready', readyLimiter, async (req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.status(200).json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'not_ready' });
    }
  });

  // Prometheus scrape endpoint. Counters and the histogram are process-local
  // and do not touch the database, so a scrape still succeeds (200) with
  // `tillsamanas_db_up 0` while the database is down. Hiding the endpoint when
  // unconfigured stays deliberate: the gauges reveal moderation backlog.
  app.get('/api/metrics', async (req, res) => {
    const supplied = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!config.metricsToken || !tokenMatches(config.metricsToken, supplied)) {
      return res.status(404).json({ success: false, message: 'Not found' });
    }
    try {
      const body = await buildMetricsReport();
      res.type('text/plain; version=0.0.4').status(200).send(body);
    } catch (err) {
      // Database and Redis failures are handled inside the report. This is the
      // last resort for an unexpected serialization bug, not a DB-down path.
      console.error('[metrics] report failed:', (err as Error).message);
      res.status(503).json({ success: false, message: 'Metrics unavailable' });
    }
  });

  // The JSON document is the source of truth for the contract snapshot; the
  // interactive page uses the same object, so the two cannot disagree.
  app.get('/api/openapi.json', apiLimiter, (req, res) => {
    res.set('cache-control', 'no-store');
    res.json(swaggerDocument);
  });

  // Interactive Swagger UI documentation
  app.use('/api/docs', apiLimiter, swaggerUi.serve, swaggerUi.setup(swaggerDocument));

  // Publicly serve processed WebP uploads with strict filename allowlist + rate limit.
  app.get('/uploads/:kind/:filename', apiLimiter, UploadsController.serveUploadedImage as any);

  // API V1: per-IP ceiling, then short-lived caches for anonymous feeds.
  app.use('/api/v1', apiLimiter);
  app.use('/api/v1/events', publicCache(15_000, 15));
  app.use('/api/v1/users/random', publicCache(30_000, 30));

  app.use('/api/v1/home-cards', publicCache(15_000, 15), homeCardRoutes);
  app.use('/api/v1/home-members', publicCache(15_000, 15), homeMemberRoutes);

  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/users', userRoutes);
  app.use('/api/v1/events', eventRoutes);
  app.use('/api/v1/invites', inviteRoutes);
  app.use('/api/v1/chat', chatRoutes);
  app.use('/api/v1/reports', reportRoutes);
  app.use('/api/v1/notifications', notificationRoutes);
  app.use('/api/v1/meta', metaRoutes);
  app.use('/api/v1/webhooks', webhookRoutes);
  app.use('/api/v1/email', emailRoutes);
  app.use('/api/v1/appeals', appealRoutes);
  app.use('/api/v1/moderation', moderationRoutes);
  app.use('/api/v1/uploads', uploadRoutes);

  // Global Error Handler
  app.use(errorHandler);

  return app;
}
