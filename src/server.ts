import http from 'http';
import { createApp } from './app';
import { config } from './config';
import { prisma } from './db/prisma';
import { closeRedis, getRedisClient, initRedis } from './db/redis';
import { initRateLimiters } from './middlewares/rateLimit';
import { initSocketIO } from './modules/chat/chat.gateway';
import { startEmailWorker } from './services/emailOutbox';
import { startEmailCanary } from './services/emailCanary';
import { createWeeklyDigests } from './services/weeklyDigest';
import { startOpsMonitor } from './services/opsMonitor';
import {
  captureUnhandled,
  flushErrorTracking,
  initErrorTracking
} from './services/errorTracking';

async function bootstrap() {
  initErrorTracking();
  const fatalProcessError = (error: unknown, source: string) => {
    captureUnhandled(error, source);
    console.error(`[process] ${source}:`, error);
    // The process may be in an inconsistent state. Flush the event, then hand
    // control to the supervisor instead of continuing to serve requests.
    const forceExit = setTimeout(() => process.exit(1), 2_000);
    forceExit.unref();
    void flushErrorTracking().finally(() => process.exit(1));
  };
  process.on('unhandledRejection', (reason) => {
    fatalProcessError(reason, 'unhandledRejection');
  });
  process.on('uncaughtException', (error) => {
    fatalProcessError(error, 'uncaughtException');
  });

  const redisClient = await initRedis();
  // Build the limiters after Redis is up (shared store) but before requests.
  initRateLimiters();

  const app = createApp();
  const server = http.createServer(app);

  // Socket.IO is installed before listening so no connection is missed.
  const io = await initSocketIO(server, config.corsOrigin, redisClient);
  // Durable notifications, reminders and retries. It runs in-process so a
  // single-container deployment needs no extra scheduler; the dedupe keys make
  // it safe if a second instance also runs it.
  const stopEmailWorker = startEmailWorker(createWeeklyDigests);
  // The first enqueue is awaited so the ops monitor cannot race it and report
  // a false "canary missing" on a fresh deployment.
  const stopEmailCanary = await startEmailCanary();
  const stopOpsMonitor = startOpsMonitor();

  server.listen(config.port, () => {
    console.log(`====================================================`);
    console.log(`🚀 Tillsamanas Backend running on: http://localhost:${config.port}`);
    console.log(`📖 Interactive Swagger Docs:       http://localhost:${config.port}/api/docs`);
    console.log(`⚡ WebSocket Server Active on port: ${config.port}`);
    console.log(`🔌 Redis: ${getRedisClient() ? 'connected' : 'disabled (single instance mode)'}`);
    console.log(`====================================================`);
  });

  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received: draining connections`);

    // Hard stop if something hangs; unref so it cannot keep the process alive.
    const forceExit = setTimeout(() => {
      console.error('Graceful shutdown timed out, exiting');
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    try {
      // Stops accepting connections and closes the HTTP server + Socket.IO.
      await new Promise<void>((resolve) => io.close(() => resolve()));
      stopEmailWorker();
      stopEmailCanary();
      stopOpsMonitor();
      await prisma.$disconnect();
      await closeRedis();
      await flushErrorTracking();
      console.log('HTTP server, sockets, database and redis closed');
      process.exit(0);
    } catch (err) {
      console.error('Error during shutdown:', err);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

bootstrap().catch(async (err) => {
  captureUnhandled(err, 'bootstrap');
  console.error('Failed to start server:', err);
  await flushErrorTracking();
  process.exit(1);
});
