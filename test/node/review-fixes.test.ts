import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { init, recordHttpServerRequest } from '../../src/node/index.js';
import {
  anyValueToJs,
  type ConsoleCapture,
  captureConsole,
  type FakeUpstream,
  isolateEnv,
  resetInstance,
  restoreEnv,
  startFakeUpstream,
} from './helpers.js';

function metricPoints(upstream: FakeUpstream, name: string): Array<Record<string, unknown>> {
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

describe('node/review-fixes', () => {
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

  it('disabled cumulative metrics do not surface after re-enable; no recount', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    const counter = guard.otel.meter('example-library').createCounter('example.requests');
    counter.add(5, { route: '/a' });
    recordHttpServerRequest({
      method: 'GET',
      route: '/a',
      statusCode: 200,
      durationSeconds: 0.05,
    });
    guard.setEnabled(false);
    // Recorded while disabled through the escape hatch: gated.
    counter.add(7, { route: '/a' });
    await guard.flush();
    const droppedAfterFirstDisabledFlush = guard.diagnostics().consentDropped;
    expect(droppedAfterFirstDisabledFlush).toBeGreaterThanOrEqual(1);
    // Periodic-style repeated collects while disabled must not
    // recount the same cumulative datapoints.
    await guard.flush();
    await guard.flush();
    expect(guard.diagnostics().consentDropped).toBe(droppedAfterFirstDisabledFlush);
    expect(upstream.metrics()).toEqual([]);

    guard.setEnabled(true);
    counter.add(2, { route: '/a' });
    recordHttpServerRequest({
      method: 'GET',
      route: '/a',
      statusCode: 200,
      durationSeconds: 0.07,
    });
    await guard.flush();
    const counterPoints = metricPoints(upstream, 'example.requests');
    expect(counterPoints.length).toBeGreaterThanOrEqual(1);
    const lastCounter = counterPoints[counterPoints.length - 1];
    // Only the 2 recorded after re-enable; the 5 before disable and
    // 7 while disabled never surface.
    expect(Number(lastCounter?.['asInt'] ?? lastCounter?.['asDouble'])).toBe(2);
    const durationPoints = metricPoints(upstream, 'http.server.request.duration');
    const lastDuration = durationPoints[durationPoints.length - 1];
    expect(Number(lastDuration?.['count'])).toBe(1);
  });

  it('escape-hatch observable instruments work and gate while disabled', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      runtimeMetrics: false,
    });
    const meter = guard.otel.meter('example-library');
    const observable = meter.createObservableGauge('example.observable');
    let callbackRuns = 0;
    observable.addCallback((result) => {
      callbackRuns += 1;
      result.observe(3, { route: '/a' });
    });
    const batchObservable = meter.createObservableCounter('example.batch');
    meter.addBatchObservableCallback(
      (result) => {
        result.observe(batchObservable, 4, { route: '/a' });
      },
      [batchObservable],
    );
    await guard.flush();
    expect(callbackRuns).toBeGreaterThanOrEqual(1);
    expect(metricPoints(upstream, 'example.observable').length).toBeGreaterThanOrEqual(1);
    expect(metricPoints(upstream, 'example.batch').length).toBeGreaterThanOrEqual(1);
    guard.setEnabled(false);
    const runsWhileEnabled = callbackRuns;
    await guard.flush();
    expect(callbackRuns).toBe(runsWhileEnabled);
  });

  it('export attempts/failures count retries separately: 503, 503, 200', async () => {
    let traceRequests = 0;
    upstream = await startFakeUpstream((request, response) => {
      if (request.url.endsWith('/v1/traces')) {
        traceRequests += 1;
        if (traceRequests <= 2) {
          response.writeHead(503, { 'retry-after': '0' });
          response.end('{}');
          return;
        }
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      runtimeMetrics: false,
    });
    await guard.traced('example.retry', async () => undefined);
    await guard.flush();
    expect(traceRequests).toBe(3);
    const diagnostics = guard.diagnostics();
    expect(diagnostics.exportAttempts).toBe(3);
    expect(diagnostics.exportFailures).toBe(2);
    expect(diagnostics.exportDropped).toBe(0);
    expect(upstream.spans().map((span) => span['name'])).toContain('example.retry');
  });

  it('partial per-signal endpoint warns naming missing signals and counts discards', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] = `${upstream.url}/v1/traces`;
    const guard = init({ serviceName: 'example-service', shutdownSignals: false });
    const stderr = consoleCapture.stderr.join('');
    expect(stderr).toContain('no OTLP endpoint configured for logs, metrics');
    guard.logger.info('discarded log');
    await guard.traced('example.kept', async () => undefined);
    await guard.flush();
    expect(upstream.spans().map((span) => span['name'])).toContain('example.kept');
    expect(upstream.logs()).toEqual([]);
    expect(guard.diagnostics().exportDropped).toBeGreaterThanOrEqual(1);
  });

  it('diag logger: replacement after init survives shutdown; providers identity-checked', async () => {
    upstream = await startFakeUpstream();
    const api = await import('@opentelemetry/api');
    const sdkMetrics = await import('@opentelemetry/sdk-metrics');
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    // Application replaces the diag logger and the meter provider
    // after init (disable + register its own).
    const appDiag: string[] = [];
    api.diag.setLogger(
      {
        error: (message: string) => appDiag.push(`error:${message}`),
        warn: (message: string) => appDiag.push(`warn:${message}`),
        info: () => {},
        debug: () => {},
        verbose: () => {},
      },
      { logLevel: api.DiagLogLevel.WARN, suppressOverrideMessage: true },
    );
    const appMeterProvider = new sdkMetrics.MeterProvider();
    api.metrics.disable();
    expect(api.metrics.setGlobalMeterProvider(appMeterProvider)).toBe(true);
    try {
      await guard.shutdown();
      // Shutdown must not remove the application's replacements.
      api.diag.warn('still mine');
      expect(appDiag).toContain('warn:still mine');
      expect(api.metrics.getMeterProvider()).toBe(appMeterProvider);
    } finally {
      api.diag.disable();
      api.metrics.disable();
      await appMeterProvider.shutdown();
    }
  });

  it('SDK_DISABLED escape hatch returns no-op API objects, never globals', async () => {
    upstream = await startFakeUpstream();
    const api = await import('@opentelemetry/api');
    const sdkTrace = await import('@opentelemetry/sdk-trace');
    const foreign = new sdkTrace.TracerProvider();
    expect(api.trace.setGlobalTracerProvider(foreign)).toBe(true);
    process.env['OTEL_SDK_DISABLED'] = 'true';
    try {
      const guard = init({
        serviceName: 'example-service',
        endpoint: upstream.url,
        shutdownSignals: false,
      });
      const span = guard.otel.tracer('example-library').startSpan('noop.span');
      expect(span.isRecording()).toBe(false);
      expect(span.spanContext().traceId).toBe('00000000000000000000000000000000');
      span.end();
      expect(() =>
        guard.otel.meter('example-library').createCounter('example.x').add(1),
      ).not.toThrow();
      expect(() => guard.otel.logger('example-library').emit({ body: 'noop' })).not.toThrow();
      await guard.flush();
      expect(upstream.requests).toEqual([]);
    } finally {
      api.trace.disable();
      await foreign.shutdown();
    }
  });

  it('captureException and error-span force-keep beat logLevel', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      logLevel: 'fatal',
      sampling: { ratio: 0 },
    });
    guard.logger.error('regular error is filtered by logLevel');
    guard.captureException(new Error('captured despite fatal level'));
    await expect(
      guard.traced('failing.operation', async () => {
        throw new Error('span failure despite fatal level');
      }),
    ).rejects.toThrow('span failure despite fatal level');
    await guard.flush();
    const bodies = upstream.logs().map((entry) => String(anyValueToJs(entry['body'])));
    expect(bodies.join(' ')).toContain('captured despite fatal level');
    expect(bodies.join(' ')).toContain('span failure despite fatal level');
    expect(bodies.join(' ')).not.toContain('regular error is filtered');
  });

  it('duplicate init: invalid non-critical options warn-ignore, critical still throws', async () => {
    const guard = init({ serviceName: 'example-service', shutdownSignals: false });
    const again = init({
      serviceName: 'example-service',
      shutdownSignals: false,
      // Invalid non-critical options that will never take effect.
      sampling: { ratio: 2 },
      logLevel: 'bogus' as never,
    });
    expect(again).toBe(guard);
    expect(guard.diagnostics().initIgnored).toBe(1);
    expect(consoleCapture.stderr.join('')).toContain('duplicate init() ignored');
    expect(() =>
      init({
        serviceName: 'other-service',
        shutdownSignals: false,
        sampling: { ratio: 2 },
      }),
    ).toThrow(/serviceName/);
  });

  it('OTEL_EXPORTER_OTLP_PROTOCOL non-http warns once and still exports JSON', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_EXPORTER_OTLP_PROTOCOL'] = 'grpc';
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    const warnings = consoleCapture.stderr.join('').match(/OTEL_EXPORTER_OTLP_PROTOCOL=grpc/g);
    expect(warnings).toHaveLength(1);
    await guard.traced('example.protocol', async () => undefined);
    await guard.flush();
    expect(upstream.spans().map((span) => span['name'])).toContain('example.protocol');
    expect(upstream.requests[0]?.headers['content-type']).toContain('application/json');
  });

  it('flush during shutting-down joins the shutdown; raced records counted', async () => {
    upstream = await startFakeUpstream(() => {
      // Never respond.
    });
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    await guard.traced('example.hanging', async () => undefined);
    guard.logger.info('hanging log');
    const started = Date.now();
    const shuttingDown = guard.shutdown(400);
    // Enqueued during the drain: must be counted, not lost silently.
    guard.logger.info('raced log');
    guard.captureException(new Error('raced failure'));
    const flushing = guard.flush();
    await Promise.all([shuttingDown, flushing]);
    const elapsed = Date.now() - started;
    // Flush joined the shutdown instead of resolving immediately.
    expect(elapsed).toBeGreaterThanOrEqual(300);
    expect(elapsed).toBeLessThan(3000);
    // In-flight span+log batches, raced log + error log queued.
    expect(guard.diagnostics().shutdownDropped).toBeGreaterThanOrEqual(3);
    expect(guard.diagnostics().errorsCaptured).toBe(1);
    // Flush after shutdown resolves immediately.
    await expect(guard.flush()).resolves.toBeUndefined();
  });
});
