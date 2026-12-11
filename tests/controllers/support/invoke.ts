import { vi } from 'vitest';

/**
 * Invoke a controller directly for a defensive branch that route middleware
 * makes unreachable over HTTP (for example requireAuth always supplies a
 * session id). The real controller still runs against the shared Prisma mock;
 * only Express's response and next boundary is stubbed.
 */
export async function invokeController(fn: any, req: Record<string, any>) {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const next = vi.fn();
  await fn(
    req,
    { status, json, setHeader: vi.fn(), cookie: vi.fn(), clearCookie: vi.fn() } as any,
    next
  );
  return { status, json, next };
}
