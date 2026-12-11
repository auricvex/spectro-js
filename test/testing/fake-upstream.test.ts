import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';

import {
  clearCapturedTelemetry,
  expectEvent,
  expectLog,
  expectMetric,
  expectNoSecretInCapturedTelemetry,
  expectSpan,
  type FakeUpstream,
  findSpans,
  getCapturedTelemetry,
  startFakeUpstream,
} from '../../src/testing/index.js';
import { logsPayload, metricsPayload, SPAN_ID, TRACE_ID, tracesPayload } from './fixtures.js';

async function post(
  upstream: FakeUpstream,
  path: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${upstream.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

let upstream: FakeUpstream | undefined;

afterEach(async () => {
  await upstream?.close();
  upstream = undefined;
  clearCapturedTelemetry();
});

describe('testing/fake-upstream capture and decoding', () => {
  it('decodes OTLP/JSON traces, logs, events, and metrics', async () => {
    upstream = await startFakeUpstream();
    expect(upstream.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // A path prefix on the endpoint is accepted, as with a real collector.
    expect((await post(upstream, '/otel/v1/traces', tracesPayload())).status).toBe(200);
    expect((await post(upstream, '/v1/logs', logsPayload())).status).toBe(200);
    expect((await post(upstream, '/v1/metrics', metricsPayload())).status).toBe(200);

    const span = expectSpan(upstream, 'example.operation', {
      attributes: { 'http.response.status_code': 200, apiKey: '[REDACTED]' },
    });
    expect(span.traceId).toBe(TRACE_ID);
    expect(span.spanId).toBe(SPAN_ID);
    expect(span.parentSpanId).toBe('b9c7c989b97918e1');
    expect(span.kind).toBe('server');
    expect(span.status).toEqual({ code: 'error', message: 'example failure' });
    expect(span.attributes['example.ratio']).toBe(0.5);
    expect(span.attributes['example.ok']).toBe(true);
    expect(span.attributes['example.tags']).toEqual(['a', 2]);
    expect(span.attributes['example.nested']).toEqual({ inner: 'value' });
    expect(span.events).toHaveLength(1);
    expect(span.events[0]?.name).toBe('exception');
    expect(span.resourceAttributes['service.name']).toBe('example-service');
    expect(span.scopeName).toBe('example-scope');
    expect(span.scopeVersion).toBe('1.2.3');
    expect(span.startTimeUnixNano).toBe('1700000000000000000');
    expect(findSpans(upstream, (entry) => entry.kind === 'server')).toHaveLength(1);

    const log = expectLog(upstream, 'operation complete', {
      attributes: { 'example.outcome': 'ok' },
    });
    expect(log.level).toBe('info');
    expect(log.severityNumber).toBe(9);
    expect(log.traceId).toBe(TRACE_ID);
    expect(log.spanId).toBe(SPAN_ID);

    // Events are captured separately, never double-counted as logs.
    expect(upstream.logs).toHaveLength(1);
    const event = expectEvent(upstream, 'page.view');
    expect(event.message).toBe('navigation');
    expect(event.level).toBe('info');

    const counter = expectMetric(upstream, 'example.requests', {
      attributes: { 'http.request.method': 'GET' },
    });
    expect(counter.kind).toBe('sum');
    expect(counter.value).toBe(42);
    expect(counter.unit).toBe('{request}');

    const histogram = expectMetric(upstream, 'http.server.request.duration');
    expect(histogram.kind).toBe('histogram');
    expect(histogram.count).toBe(3);
    expect(histogram.sum).toBe(1.5);
    expect(histogram.value).toBe(1.5);
    expect(histogram.bucketCounts).toEqual([1, 2, 0]);
    expect(histogram.explicitBounds).toEqual([0.1, 0.5]);

    const gauge = expectMetric(upstream, 'spectro.node.heap.used');
    expect(gauge.kind).toBe('gauge');
    expect(gauge.value).toBe(12345.5);

    expect(upstream.requests.map((request) => request.signal)).toEqual([
      'traces',
      'logs',
      'metrics',
    ]);
    expect(getCapturedTelemetry().spans).toHaveLength(1);
  });

  it('decodes canonical protobuf-JSON spellings (base64 IDs, enum names)', async () => {
    upstream = await startFakeUpstream();
    const traceIdBase64 = Buffer.from(TRACE_ID, 'hex').toString('base64');
    const spanIdBase64 = Buffer.from(SPAN_ID, 'hex').toString('base64');
    await post(upstream, '/v1/traces', {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: traceIdBase64,
                  spanId: spanIdBase64,
                  name: 'example.proto',
                  kind: 'SPAN_KIND_CLIENT',
                  status: { code: 'STATUS_CODE_OK' },
                },
              ],
            },
          ],
        },
      ],
    });
    await post(upstream, '/v1/logs', {
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                {
                  severityNumber: 'SEVERITY_NUMBER_WARN',
                  body: { stringValue: 'careful' },
                  traceId: traceIdBase64,
                  spanId: spanIdBase64,
                },
              ],
            },
          ],
        },
      ],
    });

    const span = expectSpan(upstream, 'example.proto');
    expect(span.traceId).toBe(TRACE_ID);
    expect(span.spanId).toBe(SPAN_ID);
    expect(span.kind).toBe('client');
    expect(span.status).toEqual({ code: 'ok' });
    const log = expectLog(upstream, 'careful');
    expect(log.level).toBe('warn');
    expect(log.severityNumber).toBe(13);
    expect(log.traceId).toBe(TRACE_ID);
  });

  it('accepts gzip-encoded OTLP/JSON', async () => {
    upstream = await startFakeUpstream();
    const response = await fetch(`${upstream.url}/v1/logs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      body: gzipSync(JSON.stringify(logsPayload())),
    });
    expect(response.status).toBe(200);
    expectLog(upstream, 'operation complete');
  });

  it('assertion helpers fail with what was captured, never echoing secrets', async () => {
    upstream = await startFakeUpstream();
    await post(upstream, '/v1/traces', tracesPayload());

    expect(() => expectSpan(upstream as FakeUpstream, 'missing.span')).toThrow(
      /missing\.span.*example\.operation/,
    );
    expect(() => expectLog(upstream as FakeUpstream, 'missing log')).toThrow(/missing log/);
    expect(() => expectMetric(upstream as FakeUpstream, 'missing.metric')).toThrow(
      /missing\.metric/,
    );
    expectNoSecretInCapturedTelemetry(upstream, 'example-secret-value');
    expect(() =>
      expectNoSecretInCapturedTelemetry(upstream as FakeUpstream, 'example.operation'),
    ).toThrow(/redacted before export/);
    try {
      expectNoSecretInCapturedTelemetry(upstream, 'example.operation');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(String(error)).not.toContain('example.operation');
    }
  });

  it('waitFor resolves when telemetry arrives and times out with counts', async () => {
    upstream = await startFakeUpstream();
    const waiting = upstream.waitFor((captured) => captured.spans.length >= 1, {
      description: 'one span',
    });
    await post(upstream, '/v1/traces', tracesPayload());
    const captured = await waiting;
    expect(captured.spans).toHaveLength(1);

    await expect(
      upstream.waitFor((entry) => entry.metrics.length >= 1, {
        timeoutMs: 50,
        intervalMs: 5,
        description: 'one metric',
      }),
    ).rejects.toThrow(/timed out.*one metric.*1 span/);
  });

  it('records malformed, protobuf, and unknown-path requests honestly', async () => {
    upstream = await startFakeUpstream();

    const malformed = await fetch(`${upstream.url}/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(malformed.status).toBe(400);

    const protobuf = await fetch(`${upstream.url}/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-protobuf' },
      body: new Uint8Array([0x0a, 0x00]),
    });
    expect(protobuf.status).toBe(415);

    const unknown = await fetch(`${upstream.url}/not-otlp`, { method: 'POST' });
    expect(unknown.status).toBe(404);

    expect(upstream.spans).toHaveLength(0);
    expect(upstream.requests).toHaveLength(3);
    expect(upstream.requests[0]?.parseError).toBeDefined();
    expect(upstream.requests[1]?.parseError).toMatch(/protobuf/);
    expect(upstream.requests[2]?.signal).toBe('unknown');
  });

  it('redacts credential headers in captured requests', async () => {
    upstream = await startFakeUpstream();
    await post(upstream, '/v1/logs', logsPayload(), {
      authorization: 'Bearer example-secret-value',
      'x-api-key': 'example-secret-value',
    });
    const [request] = upstream.requests;
    expect(request?.headers['authorization']).toBe('[REDACTED]');
    expect(request?.headers['x-api-key']).toBe('[REDACTED]');
    expect(JSON.stringify(upstream.requests)).not.toContain('example-secret-value');
  });

  it('setResponse exercises export failure; clear and close are idempotent', async () => {
    upstream = await startFakeUpstream();
    upstream.setResponse({ status: 503, body: '{"error":"down"}' });
    expect((await post(upstream, '/v1/logs', logsPayload())).status).toBe(503);
    // The payload still arrived and was captured; only the reply failed.
    expect(upstream.logs).toHaveLength(1);

    upstream.setResponse(undefined);
    expect((await post(upstream, '/v1/logs', logsPayload())).status).toBe(200);
    expect(upstream.logs).toHaveLength(2);

    upstream.clear();
    expect(upstream.captured()).toEqual({ spans: [], logs: [], metrics: [], events: [] });
    expect(upstream.requests).toHaveLength(0);
    expect(getCapturedTelemetry().logs).toHaveLength(0);

    await upstream.close();
    expect(upstream.closed).toBe(true);
    await expect(upstream.close()).resolves.toBeUndefined();
  });

  it('onRequest observes each decoded request', async () => {
    const seen: string[] = [];
    upstream = await startFakeUpstream({
      onRequest: (request, captured) => {
        seen.push(`${request.signal}:${captured.spans.length}`);
      },
    });
    await post(upstream, '/v1/traces', tracesPayload());
    expect(seen).toEqual(['traces:1']);
  });
});
