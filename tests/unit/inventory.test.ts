import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('module inventory', () => {
  it('matches the route modules and services in src', () => {
    const result = spawnSync(process.execPath, ['scripts/inventory.mjs', '--check'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });

    expect(result.status, result.stderr || result.stdout).toBe(0);
  });
});
