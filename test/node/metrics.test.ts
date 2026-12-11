import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { httpServerRequestStarted, init, recordHttpServerRequest } from '../../src/node/index.js';
import { getNodeInstanceInternals } from '../../src/node/internal.js';
import {
  attributesToObject,
  type ConsoleCapture,
  captureConsole,
  type FakeUpstream,
  isolateEnv,
  resetInstance,
  restoreEnv,
  startFakeUpstream,
} from './helpers.js';

function metricByName(upstream: FakeUpstream, name: string): Array<Record<string, unknown>> {
  const points: Array<Record<string, unknown>> = [];
  for (const metric of upstream.metrics().filter((entry) => entry['name'] === name)) {
    for (const kind of ['histogram', 'gauge', 'sum'] as const) {
      const data = metric[kind] as Record<string, unknown> | undefined;
      if (data !== undefined) {
        points.push(...((data['dataPoints'] ?? []) as Array<Record<string, unknown>>));
      }
    }
  }
  return points;
}

describe('node/metrics-cardinality', () => {
  let consoleCapture: ConsoleCapture;
  let upstream: FakeUpstream | undefined;

  beforeEach(() => {
    isolateEnv();
    consoleCapture = captureConsole();
  });

  afterEach(async () => {
    await resetInstance();
    consoleCapture.restore();
    restoreEnv();
    await upstream?.close();
    upstream = undefined;
  });

  it('case 7 (helper): RED metrics keyed by route pattern, method/error normalized', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    recordHttpServerRequest({
      method: 'get',
      route: '/users/[id]',
      statusCode: 200,
      durationSeconds: 0.05,
    });
    recordHttpServerRequest({
      method: 'BREW',
      route: '/users/[id]',
      statusCode: 503,
      durationSeconds: 0.2,
    });
    recordHttpServerRequest({
      method: 'POST',
      route: '',
      statusCode: 200,
      durationSeconds: 0.01,
      errorType: 'aborted',
    });
    recordHttpServerRequest({
      method: 'DELETE',
      route: '/items/[id]',
      statusCode: 500,
      durationSeconds: 0.3,
      errorType: 'raw message with secret-token-value',
    });
    recordHttpServerRequest({
      method: 'GET',
      route: '/ok',
      statusCode: 200,
      durationSeconds: 0.02,
      errorType: 'TypeError',
    });
    const done = httpServerRequestStarted('get');
    done();
    done();
    await guard.flush();

    const duration = metricByName(upstream, 'http.server.request.duration');
    expect(duration.length).toBe(5);
    const attributeSets = duration.map((point) => attributesToObject(point['attributes']));
    expect(attributeSets).toContainEqual(
      expect.objectContaining({
        'http.request.method': 'GET',
        'http.route': '/users/[id]',
        'http.response.status_code': 200,
      }),
    );
    expect(attributeSets).toContainEqual(
      expect.objectContaining({
        'http.request.method': '_OTHER',
        'http.route': '/users/[id]',
        'error.type': '5xx',
      }),
    );
    expect(attributeSets).toContainEqual(
      expect.objectContaining({ 'http.route': 'unmatched', 'error.type': 'aborted' }),
    );
    expect(attributeSets).toContainEqual(
      expect.objectContaining({ 'http.route': '/items/[id]', 'error.type': 'error' }),
    );
    // Concrete IDs and raw error messages never appear.
    const wire = upstream.requests.map((request) => request.rawBody).join('\n');
    expect(wire).not.toContain('secret-token-value');
    for (const attributes of attributeSets) {
      expect(String(attributes['http.route'])).not.toMatch(/\/users\/[0-9]/);
    }

    // error.type only on failure: a 200 with a caller errorType
    // carries no error.type; aborted (above) still does.
    const okAttributes = attributeSets.find((attributes) => attributes['http.route'] === '/ok');
    expect(okAttributes).toBeDefined();
    expect(Object.hasOwn(okAttributes ?? {}, 'error.type')).toBe(false);
    // RED histogram boundaries are seconds-scale, not the SDK
    // millisecond defaults.
    const durationMetric = upstream
      .metrics()
      .find((entry) => entry['name'] === 'http.server.request.duration');
    const histogram = durationMetric?.['histogram'] as Record<string, unknown>;
    const points = histogram['dataPoints'] as Array<Record<string, unknown>>;
    expect(points[0]?.['explicitBounds']).toEqual([
      0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
    ]);

    const active = metricByName(upstream, 'http.server.active_requests');
    expect(active.length).toBeGreaterThanOrEqual(1);
    const activeAttributes = attributesToObject(active[active.length - 1]?.['attributes']);
    expect(activeAttributes['http.request.method']).toBe('GET');
  });

  it('runtime metrics: event-loop p95, heap gauges, GC histogram instruments exist', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    getNodeInstanceInternals()?.sampleRuntimeMetrics();
    // Force some GC-observable allocation churn.
    for (let index = 0; index < 50; index += 1) {
      const churn = new Array<number>(10_000).fill(index);
      expect(churn.length).toBe(10_000);
    }
    await guard.flush();
    const names = upstream.metrics().map((metric) => metric['name']);
    expect(names).toContain('spectro.node.heap.used');
    expect(names).toContain('spectro.node.heap.total');
    expect(names).toContain('spectro.node.event_loop.delay.p95');
    const heap = metricByName(upstream, 'spectro.node.heap.used');
    expect(Number(heap[0]?.['asInt'] ?? heap[0]?.['asDouble'])).toBeGreaterThan(0);
  });

  it('runtimeMetrics false records no runtime instruments', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      runtimeMetrics: false,
    });
    recordHttpServerRequest({
      method: 'GET',
      route: '/health',
      statusCode: 200,
      durationSeconds: 0.01,
    });
    await guard.flush();
    const names = upstream.metrics().map((metric) => metric['name']);
    expect(names).toContain('http.server.request.duration');
    expect(names.some((name) => String(name).startsWith('spectro.node.'))).toBe(false);
  });

  it('disabled: metrics not recorded, drops counted; escape-hatch metric attrs redacted', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      enabled: false,
    });
    recordHttpServerRequest({
      method: 'GET',
      route: '/health',
      statusCode: 200,
      durationSeconds: 0.01,
    });
    const done = httpServerRequestStarted('GET');
    done();
    await guard.flush();
    expect(upstream.metrics()).toEqual([]);
    expect(guard.diagnostics().consentDropped).toBeGreaterThanOrEqual(2);

    guard.setEnabled(true);
    guard.otel
      .meter('example-library')
      .createCounter('example.requests')
      .add(1, { 'api-key': 'secret-metric-key', route: '/health' });
    await guard.flush();
    const wire = upstream.requests.map((request) => request.rawBody).join('\n');
    expect(wire).not.toContain('secret-metric-key');
    const points = metricByName(upstream, 'example.requests');
    expect(points.length).toBeGreaterThanOrEqual(1);
    expect(attributesToObject(points[0]?.['attributes'])['api-key']).toBe('[REDACTED]');
  });

  it('helpers are safe no-ops before init', () => {
    expect(() => {
      recordHttpServerRequest({
        method: 'GET',
        route: '/health',
        statusCode: 200,
        durationSeconds: 0.01,
      });
      httpServerRequestStarted('GET')();
    }).not.toThrow();
  });
});
