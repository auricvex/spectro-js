import { expect, test } from './fixtures.js';
import { eventsNamed, isBrowserSpan, startExample, waitForTelemetry } from './harness.js';

// Variant coverage: sequence() composition, nativeTracing:false
// fallback spans, custom relayPath, prerendered route, and the
// navigation helper's exact route pattern on SPA + fetch.

test('sequence composition: app hook runs, relay bypasses it, meta once', async ({
  page,
  request,
  example,
}) => {
  const response = await page.goto(`${example.baseURL}/`);
  expect(response?.status()).toBe(200);
  expect(response?.headers()['x-example-app-hook']).toBe('1');
  // Raw HTML: browser init removes the meta from the live DOM.
  const html = await (await request.get(`${example.baseURL}/`)).text();
  expect(html).toContain('example-app-hook');
  expect(html.split('spectro-traceparent')).toHaveLength(2);

  const relay = await request.post(`${example.baseURL}/__spectro/v1/logs`, {
    headers: {
      'content-type': 'application/json',
      'x-spectro-client': '1',
      origin: example.origin,
    },
    data: { resourceLogs: [] },
  });
  expect([200, 202]).toContain(relay.status());
  expect(relay.headers()['x-example-app-hook']).toBeUndefined();
});

test('prerendered route serves static HTML with no traceparent meta', async ({
  request,
  example,
}) => {
  const response = await request.get(`${example.baseURL}/prerendered`);
  expect(response.status()).toBe(200);
  const html = await response.text();
  expect(html).toContain('Prerendered');
  expect(html).not.toContain('spectro-traceparent');
});

test('navigation helper: exact pattern on SPA navigation and fetch span', async ({
  page,
  example,
}) => {
  await page.goto(`${example.baseURL}/`);
  await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();
  await page.getByRole('link', { name: 'User' }).click();
  await expect(page).toHaveURL(/\/users\/example-user-42$/);
  await page.evaluate(async () => {
    await fetch('/api/ping');
  });

  const captured = await waitForTelemetry(
    example,
    (c) =>
      eventsNamed(c, 'spectro.browser.navigation').some(
        (e) => e.attributes['url.path'] === '/users/[id]',
      ) && c.spans.some((s) => isBrowserSpan(s) && s.attributes['http.route'] === '/users/[id]'),
    'exact route pattern on navigation event and fetch span',
  );
  expect(
    eventsNamed(captured, 'spectro.browser.navigation').some(
      (e) => e.attributes['url.path'] === '/users/[id]',
    ),
  ).toBe(true);
});

test('nativeTracing false: fallback span, meta once, relay and RED work', async ({
  page,
  request,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'variant assertions run on Chromium');
  const example = await startExample({ variant: 'kit3-notracing' });
  try {
    const response = await page.goto(`${example.baseURL}/`);
    expect(response?.status()).toBe(200);
    const html = await (await request.get(`${example.baseURL}/`)).text();
    expect(html.split('spectro-traceparent')).toHaveLength(2);

    const captured = await waitForTelemetry(
      example,
      (c) =>
        c.spans.some((s) => s.name === 'GET /') &&
        eventsNamed(c, 'spectro.browser.navigation').length >= 1,
      'fallback server span and relayed navigation event',
    );
    expect(captured.spans.some((s) => s.name === 'sveltekit.handle.root')).toBe(false);

    await example.stop();
    const settled = example.upstream.captured();
    expect(
      settled.metrics.some(
        (m) => m.name === 'http.server.request.duration' && m.attributes['http.route'] === '/',
      ),
    ).toBe(true);
  } finally {
    await example.dispose();
  }
});

test('custom relayPath: telemetry via /telemetry, default path not intercepted', async ({
  page,
  request,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'variant assertions run on Chromium');
  const example = await startExample({ variant: 'kit3-relaypath' });
  try {
    await page.goto(`${example.baseURL}/`);
    await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();
    await waitForTelemetry(
      example,
      (c) => eventsNamed(c, 'spectro.browser.navigation').length >= 1,
      'navigation event relayed via custom relayPath',
    );

    const fallback = await request.post(`${example.baseURL}/__spectro/v1/logs`, {
      headers: {
        'content-type': 'application/json',
        'x-spectro-client': '1',
        origin: example.origin,
      },
      data: { resourceLogs: [] },
    });
    expect(fallback.status()).toBe(404);
  } finally {
    await example.dispose();
  }
});
