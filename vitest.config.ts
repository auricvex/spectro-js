import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Honest baseline measured 2026-12-11 (lines 86.6, functions
      // 87.48, branches 79.41, statements 86.35), below the template's
      // 90% standard. Ratchet these up as coverage improves; never
      // lower them to make a change pass.
      thresholds: {
        lines: 86,
        functions: 87,
        branches: 79,
        statements: 86,
      },
    },
  },
});
