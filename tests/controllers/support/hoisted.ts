import { vi } from 'vitest';

/**
 * Plain mutable mock functions. `vi.mock` factories load this module lazily, so
 * these objects exist by the time the real app imports the mocked boundary and
 * no `vi.hoisted` value has to be re-exported.
 */
export const bcryptMock = {
  hash: vi.fn(),
  compare: vi.fn(),
};

export const ioMock = (() => {
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));
  const disconnectSessionSockets = vi.fn(async () => undefined);
  return { emit, to, disconnectSessionSockets, io: { to } };
})();
