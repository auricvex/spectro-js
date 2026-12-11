import { expect, test } from './fixtures.js';
import { eventsNamed, startExample, waitForTelemetry } from './harness.js';

// Peer-range lower bound (D37): the identical app source built on
// SvelteKit 2.70.4 + adapter-node 5.5.8. Build + smoke: home 200,
// relay interception, handleError shape. The full matrix runs on
// Kit 3; this smoke runs on Chromium.
test('kit2 compat: home, relay, handleError shape', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Kit 2 smoke runs on Chromium');
  const example = await startExample({ variant: 'kit2' });
  try {
    const response = await page.goto(`${example.baseURL}/`);
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();

    await page.getByRole('button', { name: /Call API/ }).click();
    await expect(page.getByTestId('fetch-result')).toHaveText('pong');

    await waitForTelemetry(
      example,
      (c) => eventsNamed(c, 'spectro.browser.navigation').length >= 1,
      'navigation event relayed on Kit 2',
    );

    const boom = await page.goto(`${example.baseURL}/boom`);
    expect(boom?.status()).toBe(500);
    await expect(page.getByTestId('error-message')).toHaveText('Internal Error');
    expect(await page.getByTestId('error-id').textContent()).toMatch(/^[0-9a-f]{32}$/);
  } finally {
    await example.dispose();
  }
});
