import { expect, test } from './fixtures.js';
import { eventsNamed, startExample, waitForTelemetry } from './harness.js';

// Spec 12.2 case 6 / 10.3: relay interception under paths.base='/base';
// the client relayPath includes the base.
test('base path: relay works under /base', async ({ page }) => {
  const example = await startExample({ variant: 'kit3-base' });
  try {
    const relayUrls: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('__spectro')) {
        relayUrls.push(request.url());
      }
    });

    await page.goto(`${example.baseURL}/`);
    await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();
    await page.getByRole('button', { name: /Call API/ }).click();
    await expect(page.getByTestId('fetch-result')).toHaveText('pong');

    await waitForTelemetry(
      example,
      (c) => eventsNamed(c, 'spectro.browser.navigation').length >= 1,
      'navigation event relayed under base path',
    );
    expect(relayUrls.length).toBeGreaterThanOrEqual(1);
    expect(relayUrls.every((url) => url.includes('/base/__spectro/v1/'))).toBe(true);

    // Without the base, the relay path is not intercepted (404 from
    // the app router, upstream untouched by this probe).
    const probe = await page.request.post(`${example.origin}/__spectro/v1/logs`, {
      headers: {
        'content-type': 'application/json',
        'x-spectro-client': '1',
        origin: example.origin,
      },
      data: { resourceLogs: [] },
    });
    expect(probe.status()).toBe(404);
  } finally {
    await example.dispose();
  }
});
