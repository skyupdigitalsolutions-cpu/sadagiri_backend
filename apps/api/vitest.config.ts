import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Tests never need a database or Redis: env is stubbed in test/setup.ts.
    setupFiles: ['test/setup.ts'],
    testTimeout: 20_000,
  },
});
