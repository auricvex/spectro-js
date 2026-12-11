import { expect, test } from './fixtures.js';
import { eventsNamed, waitForTelemetry } from './harness.js';

// Spec 10.4: handleError returns a generic message with the trace ID
// as the user-facing errorId, on both sides; client errors dedupe.
test('server error shows generic message and trace-id errorId', async ({ page, example }) => {
  const response = await page.goto(`${example.baseURL}/boom`);
  expect(response?.status()).toBe(500);
  await expect(page.getByTestId('error-message')).toHaveText('Internal Error');
  const errorId = await page.getByTestId('error-id').textContent();
  expect(errorId).toMatch(/^[0-9a-f]{32}$/);
  expect(await page.content()).not.toContain('internal detail');

  const captured = await waitForTelemetry(
    example,
    (c) => c.logs.some((l) => l.level === 'error' && l.traceId === errorId),
    'server error log carrying the errorId trace',
  );
  expect(captured.logs.some((l) => l.traceId === errorId)).toBe(true);
});

test('expected error(404) carries an errorId', async ({ page, example }) => {
  const response = await page.goto(`${example.baseURL}/missing`);
  expect(response?.status()).toBe(404);
  const errorId = await page.getByTestId('error-id').textContent();
  expect(errorId).toMatch(/^[0-9a-f]{32}$/);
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
  // One throw is one event, and repeats within the dedupe window do
  // not multiply (spec 7.7). Allow the flush that carried the first
  // event to settle, then recount.
  await page.waitForTimeout(1_000);
  const errors = eventsNamed(example.upstream.captured(), 'spectro.browser.error');
  const fingerprints = new Set(errors.map((e) => e.attributes['spectro.error.fingerprint']));
  expect(fingerprints.size).toBe(1);
  expect(errors).toHaveLength(1);
  expect(captured.events.length).toBeGreaterThanOrEqual(1);
});
