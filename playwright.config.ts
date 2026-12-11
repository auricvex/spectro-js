import { defineConfig, devices } from '@playwright/test';

// E2E sample-app suite (spec section 12.1): Playwright drives the
// examples/sveltekit app (Kit 3 matrix, Kit 2 smoke, base-path
// variant) against a fake OTLP upstream started per test by
// e2e/harness.ts. Retries are deliberately zero: a flaky tab-close
// or bfcache result must surface as evidence, not be retried away
// (weakening a section 12.2 case needs a decision record).
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  globalSetup: './e2e/global-setup.ts',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 2,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'e2e/playwright-report' }]],
  outputDir: 'e2e/test-results',
  use: {
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
