/**
 * One-command regression runner for the authenticated chat path.
 *
 *   cd backend && npm run test:regression
 *
 * It starts an isolated compose project (Postgres + Redis on non-default
 * ports), applies Prisma migrations, boots the real Express + Socket.IO app
 * in-process on an ephemeral port, runs the checks in suite.ts against that
 * real Postgres, and removes the compose stack afterwards.
 *
 * Set TEST_DATABASE_URL (and optionally TEST_REDIS_URL) to run against an
 * existing database instead; nothing is truncated, only the users this run
 * created are deleted.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const PROJECT = 'tillsamanas-regression';
const POSTGRES_PORT = Number(process.env.TEST_POSTGRES_PORT || 55432);
const REDIS_PORT = Number(process.env.TEST_REDIS_PORT || 56379);
const POSTGRES_USER = process.env.TEST_POSTGRES_USER || 'tillsamanas_admin';
const POSTGRES_DB = process.env.TEST_POSTGRES_DB || 'tillsamanas_db';
const POSTGRES_PASSWORD = process.env.TEST_POSTGRES_PASSWORD || 'test_pw_local';
const JWT_SECRET = process.env.JWT_SECRET || 'regression-suite-secret-0123456789';

const scriptDir =
  typeof __dirname !== 'undefined' ? __dirname : path.join(process.cwd(), 'scripts', 'regression');
const backendDir = path.resolve(scriptDir, '..', '..');

if (!fs.existsSync(path.join(backendDir, 'docker-compose.yml'))) {
  console.error('Could not locate backend/docker-compose.yml. Run `npm run test:regression` from backend/.');
  process.exit(1);
}

const composeEnv: NodeJS.ProcessEnv = {
  ...process.env,
  POSTGRES_USER,
  POSTGRES_DB,
  POSTGRES_PASSWORD,
  POSTGRES_PORT: String(POSTGRES_PORT),
  REDIS_PORT: String(REDIS_PORT),
  JWT_SECRET,
  CORS_ORIGIN: 'http://localhost:3344',
};

function compose(args: string[], env: NodeJS.ProcessEnv = composeEnv, quiet = false) {
  return spawnSync('docker', ['compose', '-p', PROJECT, ...args], {
    cwd: backendDir,
    env,
    stdio: quiet ? 'ignore' : 'inherit',
  });
}

function teardownStack() {
  const down = compose(['down', '-v', '--remove-orphans'], composeEnv, true);
  if (down.status !== 0) {
    console.warn(
      `[regression] warning: docker compose down failed. Run \`docker compose -p ${PROJECT} down -v\` manually.`
    );
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForHttp(url: string, timeoutMs: number) {
  const startedAt = Date.now();
  let lastError = 'no response';
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (err) {
      lastError = (err as Error).message;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError}`);
}

async function main(): Promise<void> {
  const useExternalDatabase = Boolean(process.env.TEST_DATABASE_URL);
  let startedStack = false;

  const databaseUrl = useExternalDatabase
    ? (process.env.TEST_DATABASE_URL as string)
    : `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT}/${POSTGRES_DB}?schema=public`;
  const redisUrl = useExternalDatabase
    ? process.env.TEST_REDIS_URL || ''
    : `redis://127.0.0.1:${REDIS_PORT}`;

  // `migrate deploy` writes to the schema. Pointing the suite at a remote
  // database should be an explicit decision, never an accident.
  if (useExternalDatabase && process.env.TEST_ALLOW_MIGRATE !== '1') {
    let host = '';
    try {
      host = new URL(databaseUrl).hostname;
    } catch {
      host = '';
    }
    const isLoopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
    if (!isLoopback) {
      console.error(
        [
          '',
          `✗ Refusing to run migrations against a non-loopback database (${host || 'unparsable URL'}).`,
          '',
          '  The runner applies `prisma migrate deploy`. If this is a disposable test',
          '  database, opt in explicitly:',
          '',
          '    TEST_ALLOW_MIGRATE=1 TEST_DATABASE_URL=... npm run test:regression',
          '',
        ].join('\n')
      );
      process.exit(1);
    }
  }

  if (!useExternalDatabase) {
    const docker = spawnSync('docker', ['info'], { stdio: 'ignore' });
    if (docker.status !== 0) {
      console.error(
        [
          '',
          '✗ Docker is not available.',
          '',
          '  Start Docker Desktop and run `npm run test:regression` again, or point the',
          '  suite at an existing Postgres:',
          '',
          '    TEST_DATABASE_URL=postgresql://user:pass@host:5432/db?schema=public \\',
          '    TEST_REDIS_URL=redis://host:6379 npm run test:regression',
          '',
        ].join('\n')
      );
      process.exit(1);
    }

    console.log(`▶ Starting ${PROJECT} Postgres (${POSTGRES_PORT}) and Redis (${REDIS_PORT})...`);
    const up = compose(['up', '-d', '--wait', 'postgres', 'redis']);
    if (up.status !== 0) {
      throw new Error('docker compose up failed');
    }
    startedStack = true;
  } else {
    console.log('▶ Using the database from TEST_DATABASE_URL.');
  }

  // These must be in place before app/config/db modules are imported.
  (process.env as Record<string, string | undefined>).NODE_ENV =
    process.env.NODE_ENV || 'development';
  process.env.DATABASE_URL = databaseUrl;
  if (redisUrl) {
    process.env.REDIS_URL = redisUrl;
  } else {
    delete process.env.REDIS_URL;
  }
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.CORS_ORIGIN = 'http://localhost:3344';

  console.log('▶ Applying Prisma migrations...');
  const migrate = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: backendDir,
    env: process.env,
    stdio: 'inherit',
    shell: true,
  });
  if (migrate.status !== 0) {
    throw new Error('prisma migrate deploy failed');
  }

  const { createApp } = await import('../../src/app');
  const { initSocketIO } = await import('../../src/modules/chat/chat.gateway');
  const { prisma } = await import('../../src/db/prisma');
  const { initRedis, closeRedis } = await import('../../src/db/redis');
  const { initRateLimiters } = await import('../../src/middlewares/rateLimit');
  const { config } = await import('../../src/config');

  const redis = await initRedis();
  initRateLimiters();

  const app = createApp();
  const server = http.createServer(app);
  const io = await initSocketIO(server, config.corsOrigin, redis);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Could not determine the ephemeral test port');
  }
  const origin = `http://127.0.0.1:${address.port}`;
  const baseUrl = `${origin}/api/v1`;

  // The website's socket service reads this at import time.
  process.env.NEXT_PUBLIC_API_ORIGIN = origin;
  process.env.NEXT_PUBLIC_API_URL = baseUrl;

  await waitForHttp(`${origin}/api/ready`, 20_000);

  console.log(`▶ API + Socket.IO ready on ${origin} (real Postgres)`);
  console.log('');

  let passed: string[] = [];
  let failure: unknown = null;

  try {
    const { runSuite } = await import('./suite');
    passed = await runSuite({ baseUrl, io, prisma });
  } catch (err) {
    failure = err;
  } finally {
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    try {
      io.close();
    } catch {
      // already closed
    }
    await prisma.$disconnect().catch(() => undefined);
    await closeRedis();
  }

  if (failure) {
    console.error('');
    console.error('✗ Regression suite failed:');
    console.error(failure);
  } else {
    console.log('');
    console.log(`✓ All ${passed.length} regression checks passed.`);
  }

  if (startedStack) {
    console.log('▶ Removing the test stack...');
    teardownStack();
  }

  process.exit(failure ? 1 : 0);
}

main().catch((err) => {
  console.error('');
  console.error('✗ Regression runner failed before finishing:');
  console.error(err);
  // Best effort: never leave the test stack behind.
  teardownStack();
  process.exit(1);
});
