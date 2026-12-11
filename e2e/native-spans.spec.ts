import { expect, test } from './fixtures.js';
import { waitForTelemetry } from './harness.js';

// Spec 12.2 case 6: SvelteKit native spans are not duplicated (one
// root span per request); relay traffic exports no application spans.
// Server-only assertions: run once, on Chromium.
test('one root span per request, no relay spans', async ({ request, example, browserName }) => {
  test.skip(browserName !== 'chromium', 'server-only assertions run on Chromium');

  const page = await request.get(`${example.baseURL}/users/example-user-42`);
  expect(page.status()).toBe(200);

  // A relay request (anonymous variant): accepted, but must not
  // export as an application trace (spec 10.3).
  const relayTraceId = '11111111111111111111111111111111';
  const relay = await request.post(`${example.baseURL}/__spectro/v1/logs`, {
    headers: {
      'content-type': 'application/json',
      'x-spectro-client': '1',
      origin: example.origin,
      traceparent: `00-${relayTraceId}-2222222222222222-01`,
    },
    data: {
      resourceLogs: [
        {
          resource: { attributes: [] },
          scopeLogs: [
            {
              scope: { name: 'e2e-probe' },
              logRecords: [{ body: { stringValue: 'relay probe' }, severityText: 'INFO' }],
            },
          ],
        },
      ],
    },
  });
  expect([200, 202]).toContain(relay.status());

  const captured = await waitForTelemetry(
    example,
    (c) =>
      c.spans.some((s) => s.attributes['http.route'] === '/users/[id]') &&
      c.logs.some((l) => l.message === 'relay probe'),
    'user page span and relayed probe log',
  );

  const userSpans = captured.spans.filter((s) => s.attributes['http.route'] === '/users/[id]');
  const traceIds = new Set(userSpans.map((s) => s.traceId));
  expect(traceIds.size).toBe(1);
  const [traceId] = [...traceIds];
  const traceSpans = captured.spans.filter((s) => s.traceId === traceId);
  const spanIds = new Set(traceSpans.map((s) => s.spanId));
  const roots = traceSpans.filter(
    (s) => s.parentSpanId === undefined || !spanIds.has(s.parentSpanId),
  );
  expect(roots).toHaveLength(1);

  expect(
    captured.spans.some((s) => String(s.attributes['http.route'] ?? '').startsWith('/__spectro')),
  ).toBe(false);

  // Absence must survive settle + shutdown flush: stop the app
  // (force flush), wait, then recount from the full capture.
  await example.stop();
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const settled = example.upstream.captured();
  const relaySpans = settled.spans.filter((s) => {
    const url = s.attributes['http.url'];
    if (typeof url !== 'string') {
      return false;
    }
    try {
      return new URL(url).pathname.startsWith('/__spectro');
    } catch {
      return false;
    }
  });
  expect(relaySpans).toEqual([]);
  expect(settled.spans.filter((s) => s.traceId === relayTraceId)).toEqual([]);
  expect(
    settled.spans.filter(
      (s) => s.traceId === relayTraceId && s.name.startsWith('sveltekit.handle.'),
    ),
  ).toEqual([]);
});
