import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./tests/setup/env.ts', './tests/setup/mockFirebase.ts'],
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    // These suites need dedicated env at module load — run via their own configs:
    //   rate-limits.test.ts → vitest.rate-limits.config.ts
    //   uploads.test.ts     → vitest.uploads.config.ts
    exclude: ['tests/security/rate-limits.test.ts', 'tests/security/uploads.test.ts'],
    fileParallelism: false,
    pool: 'forks',
    poolOptions: {
      forks: { singleFork: true },
    },
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/generated/**', 'src/**/*.test.ts'],
      // Ratchet floors measured on this (default) suite only; the rate-limit and upload
      // suites run in separate processes and do not contribute. Raise when coverage grows.
      thresholds: {
        'src/helpers/**': { lines: 70, statements: 70, functions: 75, branches: 70 },
        'src/services/gamification/**': { lines: 80, statements: 80, functions: 75, branches: 80 },
        'src/middleware/**': { lines: 55, statements: 55, functions: 40, branches: 75 },
      },
    },
  },
});
