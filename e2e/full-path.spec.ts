import { expect, test } from './fixtures.js';
import { eventsNamed, isBrowserSpan, spansNamed, waitForTelemetry } from './harness.js';

// Spec 12.1 e2e layer / 12.3 e2e/full-path: browser -> relay ->
// upstream for traces and logs, SSR trace link present and consumed,
// fetch span parents the server span.
test('full path: SSR link, relay traces+logs, fetch parenting', async ({ page, example }) => {
  const response = await page.goto(`${example.baseURL}/`);
  expect(response?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();

  // SSR meta link: injected exactly once into the HTML as sent
  // (the client reads and removes it at init, spec 10.5).
  const html = (await response?.text()) ?? '';
  const metas = [...html.matchAll(/<meta name="spectro-traceparent" content="([^"]+)">/g)];
  expect(metas).toHaveLength(1);
  const traceparent = metas[0]?.[1] ?? '';
  const metaTraceId = /^00-([0-9a-f]{32})-[0-9a-f]{16}-01$/.exec(traceparent)?.[1];
  expect(metaTraceId).toBeTruthy();
  // Consumed: no longer in the live DOM after client init.
  await expect(page.locator('meta[name="spectro-traceparent"]')).toHaveCount(0);

  await page.getByRole('button', { name: /Call API/ }).click();
  await expect(page.getByTestId('fetch-result')).toHaveText('pong');

  const captured = await waitForTelemetry(
    example,
    (c) =>
      eventsNamed(c, 'spectro.browser.navigation').length >= 1 &&
      c.spans.some((s) => isBrowserSpan(s) && s.name === 'HTTP GET') &&
      c.logs.some((l) => l.message === 'ping handled') &&
      c.logs.some((l) => l.message === 'api call completed'),
    'navigation event, browser fetch span, server log, browser log',
  );

  // The initial navigation event LINKS to the SSR trace (not a child).
  const navigation = eventsNamed(captured, 'spectro.browser.navigation')[0];
  expect(navigation?.attributes['spectro.linked_trace_id']).toBe(metaTraceId);

  // The server root span for the page load is that same trace.
  const rootSpans = captured.spans.filter(
    (s) => s.traceId === metaTraceId && s.attributes['http.route'] === '/',
  );
  expect(rootSpans.length).toBeGreaterThanOrEqual(1);

  // Fetch parenting: the browser fetch span's traceparent makes the
  // /api/ping server span its true child (spec 10.5).
  const fetchSpan = captured.spans.find(
    (s) => isBrowserSpan(s) && s.name === 'HTTP GET' && s.attributes['url.path'] === '/api/ping',
  );
  expect(fetchSpan).toBeTruthy();
  const pingServerSpans = captured.spans.filter(
    (s) => !isBrowserSpan(s) && s.attributes['http.route'] === '/api/ping',
  );
  expect(
    pingServerSpans.some(
      (s) => s.traceId === fetchSpan?.traceId && s.parentSpanId === fetchSpan?.spanId,
    ),
  ).toBe(true);
});

test('form action produces a traced action span and log', async ({ page, example }) => {
  await page.goto(`${example.baseURL}/form`);
  await page.getByTestId('form-name').fill('Example');
  await page.getByRole('button', { name: 'Submit' }).click();
  await expect(page.getByTestId('greeting')).toHaveText('Hello, Example');

  await waitForTelemetry(
    example,
    (c) =>
      spansNamed(c, 'example.form_action').length >= 1 &&
      c.logs.some((l) => l.message === 'form submitted'),
    'form action span and log',
  );
});

test('universal traced() spans in SSR and in the browser', async ({ page, example }) => {
  // SSR: direct load runs the universal load on the server.
  await page.goto(`${example.baseURL}/universal`);
  await expect(page.getByTestId('universal-message')).toHaveText('universal load complete');
  // Browser: client navigation runs the same load in the browser.
  await page.getByRole('link', { name: 'Home' }).click();
  await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();
  await page.getByRole('link', { name: 'Universal' }).click();
  await expect(page.getByTestId('universal-message')).toHaveText('universal load complete');

  const captured = await waitForTelemetry(
    example,
    (c) => spansNamed(c, 'example.universal_load').length >= 2,
    'two universal load spans (SSR + browser)',
  );
  const spans = spansNamed(captured, 'example.universal_load');
  expect(spans.some((s) => !isBrowserSpan(s))).toBe(true);
  expect(spans.some((s) => isBrowserSpan(s))).toBe(true);
});
