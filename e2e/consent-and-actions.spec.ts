import { expect, test } from './fixtures.js';
import { eventsNamed, waitForTelemetry } from './harness.js';

// Spec 12.2 case 3 (e2e layer): consent off sends nothing.
test('consent off: zero relay network', async ({ page, context, example }) => {
  await context.addCookies([{ name: 'example-consent', value: 'off', url: example.origin }]);
  const relayRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/__spectro/')) {
      relayRequests.push(request.url());
    }
  });

  await page.goto(`${example.baseURL}/`);
  await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();
  await page.getByRole('button', { name: /Increment/ }).click();
  await expect(page.getByTestId('count')).toHaveText('1');

  // Longer than the 5s browser flush interval: nothing may be sent.
  await page.waitForTimeout(6_500);
  expect(relayRequests).toEqual([]);
  const captured = example.upstream.captured();
  expect(captured.events).toEqual([]);
  expect(
    captured.spans.some((s) => s.resourceAttributes['telemetry.sdk.language'] === 'webjs'),
  ).toBe(false);
});

// Spec 12.1: user-action event contains no text/value.
test('user action records label only, no text or value', async ({ page, example }) => {
  await page.goto(`${example.baseURL}/`);
  await page.getByTestId('secret-input').fill('typed-secret-value');
  await page.getByRole('button', { name: /Increment/ }).click();
  await expect(page.getByTestId('count')).toHaveText('1');

  const captured = await waitForTelemetry(
    example,
    (c) =>
      eventsNamed(c, 'spectro.browser.user_action').some(
        (e) => e.attributes['spectro.action.label'] === 'increment-counter',
      ),
    'user action event with label',
  );
  const serialized = JSON.stringify(eventsNamed(captured, 'spectro.browser.user_action'));
  expect(serialized).not.toContain('secret-counter-text');
  expect(serialized).not.toContain('typed-secret-value');
});
