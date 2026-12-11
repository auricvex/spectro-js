import { test as base } from '@playwright/test';

import { type ExampleApp, startExample } from './harness.js';

/**
 * Default fixture: a fresh Kit 3 example app (anonymous relay) plus
 * its own fake upstream, per test. Tests that need another variant
 * (base path, relay auth, Kit 2) call startExample() themselves and
 * dispose it in a finally block.
 */
export const test = base.extend<{ example: ExampleApp }>({
  example: async ({ request: _request }, use) => {
    const app = await startExample();
    try {
      await use(app);
    } finally {
      await app.dispose();
    }
  },
});

export { expect } from '@playwright/test';
