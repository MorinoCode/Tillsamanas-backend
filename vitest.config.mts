import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    restoreMocks: true,
    clearMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary', 'json-summary', 'html'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts', 'src/**/*.mjs'],
      // Ratchet: never let the measured floor slip while coverage grows.
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
        // The controller layer has its own floor: one weak module cannot hide
        // behind the global aggregate.
        'src/modules/**/*.controller.ts': { lines: 90, perFile: true },
      },
    },
  },
});
