import { expect, test } from './fixtures.js';
import { waitForTelemetry } from './harness.js';

// Spec 12.2 case 7: RED metrics keyed by route pattern, concrete IDs
// absent, streaming duration to body completion, abort recorded.
// Metrics export on the 60s reader and on shutdown flush, so this
// test stops the app and then asserts. Server-only: Chromium.
test('RED metrics: route patterns, streaming, abort', async ({ request, example, browserName }) => {
  test.skip(browserName !== 'chromium', 'server-only assertions run on Chromium');

  for (const id of ['concrete-id-alpha', 'concrete-id-beta']) {
    const response = await request.get(`${example.baseURL}/users/${id}`);
    expect(response.status()).toBe(200);
  }

  // Etag revalidation: Kit converts the 200 to a 304 and
  // discards the body; RED must record the 304 exactly once.
  const etag = await request.get(`${example.baseURL}/api/etag`, {
    headers: { 'if-none-match': '"example-etag"' },
  });
  expect(etag.status()).toBe(304);

  const stream = await request.get(`${example.baseURL}/api/stream`);
  expect(stream.status()).toBe(200);
  expect(await stream.text()).toContain('chunk-4');

  // Client abort against the slow endpoint.
  const controller = new AbortController();
  const slow = fetch(`${example.baseURL}/api/slow`, { signal: controller.signal }).catch(
    () => undefined,
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  controller.abort();
  await slow;
  // Give the server a moment to observe the disconnect before shutdown.
  await new Promise((resolve) => setTimeout(resolve, 500));

  await example.stop();

  const captured = await waitForTelemetry(
    example,
    (c) => c.metrics.some((m) => m.name === 'http.server.request.duration'),
    'RED duration metrics after shutdown flush',
  );

  const durations = captured.metrics.filter((m) => m.name === 'http.server.request.duration');
  const routes = durations.map((m) => m.attributes['http.route']);
  expect(routes).toContain('/users/[id]');
  expect(routes).toContain('/api/stream');
  expect(routes).toContain('/api/slow');
  expect(routes).toContain('/api/etag');

  // Concrete IDs never appear in any metric attribute (cardinality).
  const serialized = JSON.stringify(captured.metrics);
  expect(serialized).not.toContain('concrete-id-alpha');
  expect(serialized).not.toContain('concrete-id-beta');

  // Streaming: 5 chunks x 120ms, duration measured to body completion.
  const streamPoint = durations.find((m) => m.attributes['http.route'] === '/api/stream');
  expect(streamPoint?.sum ?? 0).toBeGreaterThanOrEqual(0.5);

  // Abort while resolve was pending: error.type=aborted and
  // NO status_code attribute (no response was ever sent).
  const slowPoint = durations.find(
    (m) =>
      m.attributes['http.route'] === '/api/slow' && m.attributes['http.request.method'] === 'GET',
  );
  expect(slowPoint?.attributes['error.type']).toBe('aborted');
  expect(slowPoint?.attributes['http.response.status_code']).toBeUndefined();
  expect(slowPoint?.count).toBe(1);

  // Etag: one 304 point, gauge released.
  const etagPoint = durations.find((m) => m.attributes['http.route'] === '/api/etag');
  expect(etagPoint?.attributes['http.response.status_code']).toBe(304);
  expect(etagPoint?.count).toBe(1);

  // active_requests returns to zero (decremented exactly
  // once): select the latest GET point by timestamp, never by
  // array order.
  const active = captured.metrics.filter(
    (m) =>
      m.name === 'http.server.active_requests' && m.attributes['http.request.method'] === 'GET',
  );
  expect(active.length).toBeGreaterThanOrEqual(1);
  const latestActive = active.reduce((latest, point) =>
    BigInt(point.timeUnixNano ?? '0') >= BigInt(latest.timeUnixNano ?? '0') ? point : latest,
  );
  expect(latestActive.value).toBe(0);
});
