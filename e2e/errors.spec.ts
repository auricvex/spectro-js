import { expect, test } from './fixtures.js';
import { eventsNamed, waitForTelemetry } from './harness.js';

// Spec 10.4: handleError returns a generic message with the trace ID
// as the user-facing errorId, on both sides; client errors dedupe.
test('server error shows generic message and trace-id errorId', async ({
  page,
  request,
  example,
}) => {
  const response = await page.goto(`${example.baseURL}/boom`);
  expect(response?.status()).toBe(500);
  await expect(page.getByTestId('error-message')).toHaveText('Internal Error');
  const errorId = await page.getByTestId('error-id').textContent();
  expect(errorId).toMatch(/^[0-9a-f]{32}$/);
  expect(await page.content()).not.toContain('internal detail');

  // Exactly one traceparent meta on the 500 page (asserted on
  // the raw HTML: browser init removes the meta from the DOM).
  const html = await (await request.get(`${example.baseURL}/boom`)).text();
  expect(html.split('spectro-traceparent')).toHaveLength(2);

  await waitForTelemetry(
    example,
    (c) => c.logs.some((l) => l.level === 'error' && l.traceId === errorId),
    'server error log carrying the errorId trace',
  );
  // Settle past a flush, then exactly one error log for the
  // failure (downstream + handleError + span completion dedupe).
  await example.stop();
  await page.waitForTimeout(500);
  const errorLogs = example.upstream
    .captured()
    .logs.filter((l) => l.level === 'error' && l.traceId === errorId);
  expect(errorLogs).toHaveLength(1);
});

test('expected error(404) carries an errorId, warn-level only', async ({
  page,
  request,
  example,
}) => {
  const response = await page.goto(`${example.baseURL}/missing`);
  expect(response?.status()).toBe(404);
  const errorId = await page.getByTestId('error-id').textContent();
  expect(errorId).toMatch(/^[0-9a-f]{32}$/);
  const html = await (await request.get(`${example.baseURL}/missing`)).text();
  expect(html.split('spectro-traceparent')).toHaveLength(2);

  await example.stop();
  await page.waitForTimeout(500);
  const logs = example.upstream.captured().logs.filter((l) => l.traceId === errorId);
  expect(logs.some((l) => l.level === 'warn')).toBe(true);
  expect(logs.filter((l) => l.level === 'error')).toEqual([]);
});

test('repeated client error dedupes to one event', async ({ page, example }) => {
  page.on('pageerror', () => {
    // Expected: the button throws on purpose.
  });
  await page.goto(`${example.baseURL}/`);
  const button = page.getByRole('button', { name: 'Throw client error' });
  await button.click();
  await button.click();
  await button.click();

  const captured = await waitForTelemetry(
    example,
    (c) => eventsNamed(c, 'spectro.browser.error').length >= 1,
    'client error event',
  );
  // One throw is one event, and repeats within the dedupe
  // window do not multiply (spec 7.7). Settle beyond a full
  // browser flush interval (5s) before recounting, so a second
  // flush cannot hide a duplicate.
  await page.waitForTimeout(6_500);
  const errors = eventsNamed(example.upstream.captured(), 'spectro.browser.error');
  const fingerprints = new Set(errors.map((e) => e.attributes['spectro.error.fingerprint']));
  expect(fingerprints.size).toBe(1);
  expect(errors).toHaveLength(1);
  expect(captured.events.length).toBeGreaterThanOrEqual(1);
});

test('client handleError via SPA navigation to /client-boom', async ({ page, example }) => {
  await page.goto(`${example.baseURL}/`);
  await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();
  await page.getByRole('link', { name: 'Client boom' }).click();
  await expect(page.getByTestId('error-message')).toHaveText('Internal Error');
  const errorId = await page.getByTestId('error-id').textContent();
  expect(errorId).toMatch(/^[0-9a-f-]{36}$|^[0-9a-f]{32}$/);
  expect(await page.content()).not.toContain('example client load failure');

  await waitForTelemetry(
    example,
    (c) =>
      eventsNamed(c, 'spectro.browser.error').some(
        (e) => e.attributes['spectro.sveltekit.handle_error'] === true,
      ),
    'client handleError error event',
  );
  await page.waitForTimeout(6_500);
  const handleErrors = eventsNamed(example.upstream.captured(), 'spectro.browser.error').filter(
    (e) => e.attributes['spectro.sveltekit.handle_error'] === true,
  );
  expect(handleErrors).toHaveLength(1);
});
