import { vi } from 'vitest';

type MockFn = ReturnType<typeof vi.fn>;
type Delegate = Record<string, MockFn>;

interface ServiceDbState {
  tracked: Set<MockFn>;
  models: Map<string, Delegate>;
  transaction: MockFn;
  queryRaw: MockFn;
  disconnect: MockFn;
  db: any;
}

const KEY = Symbol.for('tillsamanas.tests.service-db');

function createState(): ServiceDbState {
  const tracked = new Set<MockFn>();
  const models = new Map<string, Delegate>();

  function model(name: string): Delegate {
    let delegate = models.get(name);
    if (!delegate) {
      delegate = new Proxy({} as Delegate, {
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

  const transaction: MockFn = vi.fn();
  const queryRaw: MockFn = vi.fn();
  const disconnect: MockFn = vi.fn();

  const db = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === '$transaction') return transaction;
        if (property === '$queryRaw') return queryRaw;
        if (property === '$disconnect') return disconnect;
        if (property === 'then') return undefined;
        if (typeof property !== 'string') return undefined;
        return model(property);
      },
    }
  );

  const state = { tracked, models, transaction, queryRaw, disconnect, db };
  initializeState(state);
  return state;
}

const state: ServiceDbState =
  ((globalThis as Record<symbol, unknown>)[KEY] as ServiceDbState | undefined) ??
  createState();
(globalThis as Record<symbol, unknown>)[KEY] = state;

/**
 * One Prisma boundary for service tests that reload modules between cases.
 *
 * The whole state lives on `globalThis`, so `vi.resetModules()` can reload this
 * module (and its consumers) without handing the test a different fake than the
 * one the mocked `src/db/prisma` module received.
 */
export const serviceDb: any = state.db;

function resetTransaction(target: ServiceDbState): void {
  target.transaction.mockReset();
  target.transaction.mockImplementation((arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => unknown)(target.db)
      : Promise.all(arg as Promise<unknown>[])
  );
}

/** Initialise mutable defaults exactly once, when this state is first created. */
function initializeState(target: ServiceDbState): void {
  resetTransaction(target);
  target.queryRaw.mockResolvedValue([{ locked: true }]);
  target.disconnect.mockResolvedValue(undefined);
}

/** Reset every call and implementation, then restore the transaction/query defaults. */
export function resetServiceDb(): void {
  for (const fn of state.tracked) fn.mockReset();
  resetTransaction(state);
  state.queryRaw.mockReset().mockResolvedValue([{ locked: true }]);
  state.disconnect.mockReset().mockResolvedValue(undefined);
}
