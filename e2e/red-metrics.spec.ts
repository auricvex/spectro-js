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

  // Concrete IDs never appear in any metric attribute (cardinality).
  const serialized = JSON.stringify(captured.metrics);
  expect(serialized).not.toContain('concrete-id-alpha');
  expect(serialized).not.toContain('concrete-id-beta');

  // Streaming: 5 chunks x 120ms, duration measured to body completion.
  const streamPoint = durations.find((m) => m.attributes['http.route'] === '/api/stream');
  expect(streamPoint?.sum ?? 0).toBeGreaterThanOrEqual(0.5);

  // Abort: error.type normalized to "aborted".
  const slowPoint = durations.find((m) => m.attributes['http.route'] === '/api/slow');
  expect(slowPoint?.attributes['error.type']).toBe('aborted');

  // active_requests returns to zero (decremented exactly once).
  const active = captured.metrics.filter((m) => m.name === 'http.server.active_requests');
  expect(active.length).toBeGreaterThanOrEqual(1);
  expect(active[active.length - 1]?.value).toBe(0);
});
