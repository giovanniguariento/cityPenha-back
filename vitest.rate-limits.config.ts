import { defineConfig } from 'vitest/config';

/**
 * Isolated suite: rate-limit middleware reads env at module load, so these
 * tests must not share a process with the default suite (env.ts raises limits).
 */
export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./tests/setup/env.rateLimits.ts', './tests/setup/mockFirebase.ts'],
    include: ['tests/security/rate-limits.test.ts'],
    fileParallelism: false,
    pool: 'forks',
    poolOptions: {
      forks: { singleFork: true },
    },
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
