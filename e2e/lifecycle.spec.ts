import { expect, test } from './fixtures.js';
import { eventsNamed, waitForTelemetry } from './harness.js';

// Spec 12.2 case 12 (e2e layer): pagehide flush, real tab-close
// flush, and bfcache back-forward navigation, per browser. These
// are reported per browser honestly; weakening any of them needs a
// decision record (spec 12.2), so failures here are evidence, not
// something to retry or skip away.

test('pagehide flush delivers queued events', async ({ page, example }) => {
  await page.goto(`${example.baseURL}/`);
  await page.getByRole('button', { name: /Increment/ }).click();
  await expect(page.getByTestId('count')).toHaveText('1');
  // Immediately hide: only the final flush can deliver the
  // user-action event queued a moment ago (interval is 5s).
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
  });

  await waitForTelemetry(
    example,
    (c) =>
      eventsNamed(c, 'spectro.browser.user_action').some(
        (e) => e.attributes['spectro.action.label'] === 'increment-counter',
      ),
    'user action delivered by pagehide flush',
    15_000,
  );
});

test('real tab close flush delivers queued events', async ({ browser, example }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${example.baseURL}/`);
  await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();
  await page.getByRole('button', { name: /Increment/ }).click();
  await expect(page.getByTestId('count')).toHaveText('1');

  // Close the tab (then the context) well inside the 5s flush
  // interval: delivery depends on the unload-safe final flush
  // (sendBeacon / keepalive) surviving page teardown.
  await page.close();
  await context.close();

  await waitForTelemetry(
    example,
    (c) =>
      eventsNamed(c, 'spectro.browser.user_action').some(
        (e) => e.attributes['spectro.action.label'] === 'increment-counter',
      ),
    'user action delivered after real tab close',
    20_000,
  );
});

test('bfcache back-forward navigation emits back-forward event', async ({ page, example }) => {
  await page.goto(`${example.baseURL}/`);
  await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();
  await page.goto(`${example.baseURL}/form`);
  await expect(page.getByRole('heading', { name: 'Form' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { name: 'Form' })).toBeVisible();

  await waitForTelemetry(
    example,
    (c) =>
      eventsNamed(c, 'spectro.browser.navigation').some(
        (e) => e.attributes['spectro.navigation.type'] === 'back-forward',
      ),
    'back-forward navigation event after bfcache restore',
    20_000,
  );
});
