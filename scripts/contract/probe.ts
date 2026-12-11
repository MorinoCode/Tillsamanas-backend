import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { createApp } from '../../src/app';
import { swaggerDocument } from '../../src/config/swagger';

type Route = { method: string; path: string };

function mountPrefix(layer: any): string {
  const source = String(layer?.regexp?.source || '');
  const cleaned = source
    .replace(/^\^/, '')
    .replace(/\\\//g, '/')
    .replace(/\/\?\(\?=\/\|\$\)$/, '');
  return cleaned === '/' ? '' : cleaned;
}

function normalizeRoutePath(path: string): string {
  return path
    .replace(/:([A-Za-z0-9_]+)(?:\([^)]*\))?/g, '{$1}')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '') || '/';
}

function walk(stack: any[], prefix = ''): Route[] {
  const routes: Route[] = [];
  for (const layer of stack) {
    if (layer?.route) {
      const routePath = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const item of routePath) {
        const full = normalizeRoutePath(`${prefix}${item}`);
        for (const method of Object.keys(layer.route.methods || {})) {
          if (method === '_all') continue;
          routes.push({ method: method.toLowerCase(), path: full });
        }
      }
    } else if (layer?.name === 'router' && layer.handle?.stack) {
      const nextPrefix = `${prefix}${mountPrefix(layer)}`;
      routes.push(...walk(layer.handle.stack, nextPrefix));
    }
  }
  return routes;
}

async function probeEndpoint(): Promise<void> {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/openapi.json`);
    if (response.status !== 200) {
      throw new Error(`GET /api/openapi.json returned ${response.status}`);
    }
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error(`GET /api/openapi.json content-type is ${contentType}`);
    }
    const body = await response.json();
    if (!isDeepStrictEqual(body, swaggerDocument)) {
      throw new Error('GET /api/openapi.json does not return the swaggerDocument object');
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
}

async function main(): Promise<void> {
  // The correlation middleware writes one access-log line per request to
  // stdout. The probe's stdout is a JSON protocol for snapshot.mjs, so silence
  // only that short in-process request and restore logging afterwards.
  const originalLog = console.log;
  console.log = () => {};
  try {
    await probeEndpoint();
  } finally {
    console.log = originalLog;
  }
  const app = createApp();
  const routes = walk((app as any)._router.stack)
    .map((route) => ({ ...route, path: route.path.replace(/\/+/g, '/') }))
    .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  // A duplicate can appear when a router is mounted more than once; keep the
  // inventory deterministic without hiding distinct methods.
  const unique = [...new Map(routes.map((route) => [`${route.method} ${route.path}`, route])).values()];
  console.log(JSON.stringify({ swagger: swaggerDocument, routes: unique }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
