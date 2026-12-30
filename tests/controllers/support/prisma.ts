import { vi } from 'vitest';

/**
 * One fake Prisma boundary for HTTP tests. Delegates are created on first use so
 * a test can configure only the calls its request reaches, and every fn is
 * reset between tests. `$transaction` runs the callback against the same fake,
 * which is what the controllers expect from an interactive transaction.
 */
const tracked = new Set<ReturnType<typeof vi.fn>>();
const models = new Map<string, Record<string, ReturnType<typeof vi.fn>>>();

function model(name: string): Record<string, ReturnType<typeof vi.fn>> {
  let delegate = models.get(name);
  if (!delegate) {
    delegate = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
      get(target, method) {
        if (typeof method !== 'string') return undefined;
        if (!target[method]) {
          const fn = vi.fn();
          tracked.add(fn);
          target[method] = fn;
        }
        return target[method];
      },
    });
    models.set(name, delegate);
  }
  return delegate;
}

const transaction = vi.fn();
const queryRaw = vi.fn();
const executeRaw = vi.fn();

function defaultTransaction(arg: unknown) {
  return typeof arg === 'function'
    ? (arg as (tx: unknown) => unknown)(prismaMock)
    : Promise.all(arg as Promise<unknown>[]);
}

export const prismaMock: any = new Proxy(
  {},
  {
    get(_target, property) {
      if (property === '$transaction') return transaction;
      if (property === '$queryRaw') return queryRaw;
      if (property === '$executeRaw') return executeRaw;
      if (property === 'then') return undefined;
      if (typeof property !== 'string') return undefined;
      return model(property);
    },
  }
);

export function resetPrisma(): void {
  for (const fn of tracked) fn.mockReset();
  transaction.mockReset();
  transaction.mockImplementation(defaultTransaction);
  queryRaw.mockReset();
  // A generic row for the advisory-lock query and realistic columns for the
  // User credential-state reads used inside auth transactions. Tests override
  // this when they exercise a different account or a stale credential.
  queryRaw.mockResolvedValue([
    { '?column?': 1, id: 'u1', deletedAt: null, password: 'hash:correct' },
  ]);
  executeRaw.mockReset();
  executeRaw.mockResolvedValue(1);
  // Attendance history and viewer block lists are optional side reads; tests
  // that assert them override these with their own rows.
  prismaMock.attendanceRecord.groupBy.mockResolvedValue([]);
  prismaMock.attendanceRecord.findMany.mockResolvedValue([]);
  prismaMock.notification.findMany.mockResolvedValue([]);
  prismaMock.block.findMany.mockResolvedValue([]);
}
