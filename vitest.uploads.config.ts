import { defineConfig } from 'vitest/config';

/**
 * Isolated suite: upload middlewares (`*_MAX_BYTES`) and their rate limiters read env at
 * module load, so these tests must not share a process with the default suite.
 */
export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./tests/setup/env.uploads.ts', './tests/setup/mockFirebase.ts'],
    include: ['tests/security/uploads.test.ts'],
    fileParallelism: false,
    pool: 'forks',
    poolOptions: {
      forks: { singleFork: true },
    },
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
