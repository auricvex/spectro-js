import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { diagnostics, init, logger, traced } from '../../src/node/index.js';
import { SpectroConfigError } from '../../src/types.js';
import {
  type ConsoleCapture,
  captureConsole,
  type FakeUpstream,
  isolateEnv,
  resetInstance,
  restoreEnv,
  startFakeUpstream,
} from './helpers.js';

describe('node/lifecycle', () => {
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

  it('case 11: duplicate identical init returns one guard and counts initIgnored', async () => {
    upstream = await startFakeUpstream();
    const first = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    const second = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    expect(second).toBe(first);
    expect(first.diagnostics().initIgnored).toBe(1);

    await first.traced('example.once', async () => undefined);
    await first.flush();
    // One provider set: the span arrived exactly once.
    expect(upstream.spans().filter((span) => span['name'] === 'example.once')).toHaveLength(1);
  });

  it('differing serviceName or endpoint throws naming the field', async () => {
    upstream = await startFakeUpstream();
    init({ serviceName: 'example-service', endpoint: upstream.url, shutdownSignals: false });
    expect(() =>
      init({
        serviceName: 'other-service',
        endpoint: upstream?.url ?? 'http://127.0.0.1:9',
        shutdownSignals: false,
      }),
    ).toThrow(SpectroConfigError);
    expect(() =>
      init({
        serviceName: 'other-service',
        endpoint: upstream?.url ?? 'http://127.0.0.1:9',
        shutdownSignals: false,
      }),
    ).toThrow(/serviceName/);
    expect(() =>
      init({
        serviceName: 'example-service',
        endpoint: 'https://example.com/otel',
        shutdownSignals: false,
      }),
    ).toThrow(/endpoint/);
  });

  it('differing non-critical options warn once and are ignored', () => {
    const guard = init({ serviceName: 'example-service', shutdownSignals: false });
    const again = init({
      serviceName: 'example-service',
      shutdownSignals: false,
      logLevel: 'debug',
    });
    expect(again).toBe(guard);
    expect(guard.diagnostics().initIgnored).toBe(1);
    expect(consoleCapture.stderr.join('')).toContain('duplicate init() ignored');
    expect(consoleCapture.stderr.join('')).toContain('logLevel');
  });

  it('init after shutdown throws; helpers after shutdown are safe no-ops', async () => {
    const guard = init({ serviceName: 'example-service', shutdownSignals: false });
    await guard.shutdown();
    await guard.shutdown();
    expect(() => init({ serviceName: 'example-service', shutdownSignals: false })).toThrow(
      /shut down/,
    );
    await expect(traced('example.after', async () => 7)).resolves.toBe(7);
    expect(() => {
      logger.info('after shutdown');
    }).not.toThrow();
    await expect(guard.flush()).resolves.toBeUndefined();
    // Diagnostics stay readable after shutdown.
    expect(diagnostics().spansStarted).toBe(0);
  });

  it('concurrent shutdown calls share one shutdown and resolve', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    await guard.traced('example.before-shutdown', async () => undefined);
    await Promise.all([guard.shutdown(), guard.shutdown(), guard.shutdown()]);
    expect(upstream.spans().map((span) => span['name'])).toContain('example.before-shutdown');
  });

  it('concurrent flushes coalesce and export once', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    await guard.traced('example.flush', async () => undefined);
    await Promise.all([guard.flush(), guard.flush(), guard.flush()]);
    expect(upstream.spans().filter((span) => span['name'] === 'example.flush')).toHaveLength(1);
  });

  it('signal handlers register once and are removed on shutdown', async () => {
    const beforeTerm = process.listenerCount('SIGTERM');
    const beforeInt = process.listenerCount('SIGINT');
    const guard = init({ serviceName: 'example-service' });
    expect(process.listenerCount('SIGTERM')).toBe(beforeTerm + 1);
    expect(process.listenerCount('SIGINT')).toBe(beforeInt + 1);
    init({ serviceName: 'example-service' });
    expect(process.listenerCount('SIGTERM')).toBe(beforeTerm + 1);
    await guard.shutdown();
    expect(process.listenerCount('SIGTERM')).toBe(beforeTerm);
    expect(process.listenerCount('SIGINT')).toBe(beforeInt);
  });

  it('unknown config keys warn once and never throw', () => {
    const config = {
      serviceName: 'example-service',
      shutdownSignals: false,
      futureOption: true,
    } as Parameters<typeof init>[0];
    expect(() => init(config)).not.toThrow();
    expect(consoleCapture.stderr.join('')).toContain('unknown config key "futureOption"');
  });

  it('invalid configuration throws SpectroConfigError naming the field', () => {
    expect(() => init({ shutdownSignals: false })).toThrow(/serviceName/);
    expect(() => init({ serviceName: '  ', shutdownSignals: false })).toThrow(/serviceName/);
    expect(() =>
      init({ serviceName: 'example-service', sampling: { ratio: 2 }, shutdownSignals: false }),
    ).toThrow(/sampling\.ratio/);
    expect(() =>
      init({
        serviceName: 'example-service',
        endpoint: 'https://user:pass@example.com/otel',
        shutdownSignals: false,
      }),
    ).toThrow(/endpoint/);
    expect(() =>
      init({
        serviceName: 'example-service',
        endpoint: 'https://example.com/v1/traces',
        shutdownSignals: false,
      }),
    ).toThrow(/endpoint/);
  });

  it('wrong-runtime init throws immediately', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'node');
    Object.defineProperty(process.versions, 'node', { value: undefined, configurable: true });
    try {
      expect(() => init({ serviceName: 'example-service' })).toThrow(/requires Node\.js/);
    } finally {
      if (descriptor !== undefined) {
        Object.defineProperty(process.versions, 'node', descriptor);
      }
    }
  });
});

describe('node/env-precedence', () => {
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

  it('OTEL_SERVICE_NAME and OTEL_EXPORTER_OTLP_ENDPOINT satisfy init; config wins', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_SERVICE_NAME'] = 'env-service';
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = upstream.url;
    process.env['NODE_ENV'] = 'staging';
    const guard = init({ shutdownSignals: false });
    await guard.traced('example.env', async () => undefined);
    await guard.flush();
    expect(upstream.spans()).toHaveLength(1);
    const resource = upstream.resourceAttributes('traces');
    expect(resource['service.name']).toBe('env-service');
    expect(resource['deployment.environment.name']).toBe('staging');
    expect(resource['telemetry.sdk.name']).toBe('spectro');
    expect(resource['process.runtime.name']).toBe('nodejs');
    expect(resource['host.name']).toBeUndefined();
  });

  it('explicit config overrides env endpoint and service name', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_SERVICE_NAME'] = 'env-service';
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = 'http://127.0.0.1:1';
    const guard = init({
      serviceName: 'config-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    await guard.traced('example.config-wins', async () => undefined);
    await guard.flush();
    expect(upstream.spans()).toHaveLength(1);
    expect(upstream.resourceAttributes('traces')['service.name']).toBe('config-service');
  });

  it('per-signal endpoint overrides are honoured and used as-is', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] = `${upstream.url}/custom/traces`;
    const guard = init({ serviceName: 'example-service', shutdownSignals: false });
    await guard.traced('example.per-signal', async () => undefined);
    guard.logger.info('log goes nowhere');
    await guard.flush();
    expect(upstream.requests.map((request) => request.url)).toContain('/custom/traces');
    expect(upstream.requests.some((request) => request.url.endsWith('/v1/logs'))).toBe(false);
  });

  it('OTEL_EXPORTER_OTLP_HEADERS are sent; malformed headers throw without echoing', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_EXPORTER_OTLP_HEADERS'] = 'authorization=Bearer%20example-token,x-team=core';
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    await guard.traced('example.headers', async () => undefined);
    await guard.flush();
    const request = upstream.requests.find((entry) => entry.url.endsWith('/v1/traces'));
    expect(request?.headers['authorization']).toBe('Bearer example-token');
    expect(request?.headers['x-team']).toBe('core');
    await resetInstance();

    process.env['OTEL_EXPORTER_OTLP_HEADERS'] = 'not-a-pair-secret-value';
    expect(() =>
      init({
        serviceName: 'example-service',
        endpoint: upstream?.url ?? 'http://127.0.0.1:9',
        shutdownSignals: false,
      }),
    ).toThrow(/OTEL_EXPORTER_OTLP_HEADERS/);
    try {
      init({
        serviceName: 'example-service',
        endpoint: upstream?.url ?? 'http://127.0.0.1:9',
        shutdownSignals: false,
      });
    } catch (error) {
      expect(String(error)).not.toContain('not-a-pair-secret-value');
    }
  });

  it('OTEL_RESOURCE_ATTRIBUTES merge under config and are allowlist-filtered', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_RESOURCE_ATTRIBUTES'] =
      'service.version=1.2.3,host.name=secret-host,deployment.environment.name=env-env';
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      resourceAttributes: { 'spectro.release': 'from-config' },
    });
    await guard.traced('example.resource', async () => undefined);
    await guard.flush();
    const resource = upstream.resourceAttributes('traces');
    expect(resource['service.version']).toBe('1.2.3');
    expect(resource['deployment.environment.name']).toBe('env-env');
    expect(resource['host.name']).toBeUndefined();
    expect(consoleCapture.stderr.join('')).toContain('host.name');
  });

  it('unknown OTEL_TRACES_SAMPLER is a config error', () => {
    process.env['OTEL_TRACES_SAMPLER'] = 'sometimes';
    expect(() => init({ serviceName: 'example-service', shutdownSignals: false })).toThrow(
      /OTEL_TRACES_SAMPLER/,
    );
  });
});

describe('node/sdk-disabled', () => {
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

  it('OTEL_SDK_DISABLED is strongest: no providers, no export, console continues', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_SDK_DISABLED'] = 'true';
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      enabled: true,
    });
    expect(guard.enabled).toBe(false);
    guard.setEnabled(true);
    expect(guard.enabled).toBe(false);

    const result = await guard.traced('example.disabled', async () => 'ran');
    expect(result).toBe('ran');
    guard.logger.info('console still works');
    guard.captureException(new Error('example failure'));
    await guard.flush();

    expect(upstream.requests).toEqual([]);
    expect(consoleCapture.stdout.join('')).toContain('console still works');
    const diagnostics = guard.diagnostics();
    expect(diagnostics.errorsCaptured).toBe(1);
    expect(diagnostics.consentDropped).toBeGreaterThanOrEqual(2);
    expect(diagnostics.exportAttempts).toBe(0);
    // No console-only line: SDK-disabled is not console-only mode.
    expect(consoleCapture.stderr.join('')).not.toContain('no OTLP endpoint configured');
  });
});

describe('node/internal-seam-and-globals', () => {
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

  it('capture sink receives redacted batches in console-only mode (testing seam)', async () => {
    const { setCaptureSinkForTests } = await import('../../src/node/internal.js');
    const capturedSpans: string[] = [];
    const capturedLogs: string[] = [];
    const capturedMetrics: string[] = [];
    setCaptureSinkForTests({
      onSpans: (spans) => {
        for (const span of spans) {
          capturedSpans.push(`${span.name}:${JSON.stringify(span.attributes)}`);
        }
      },
      onLogs: (logs) => {
        for (const log of logs) {
          capturedLogs.push(String(log.body));
        }
      },
      onMetrics: (metrics) => {
        for (const scope of metrics.scopeMetrics) {
          for (const metric of scope.metrics) {
            capturedMetrics.push(metric.descriptor.name);
          }
        }
      },
    });
    const guard = init({ serviceName: 'example-service', shutdownSignals: false });
    await guard.traced('seam.span', async () => undefined, {
      attributes: { password: 'secret-seam' },
    });
    guard.logger.info('seam log');
    await guard.flush();
    expect(capturedSpans.join(' ')).toContain('seam.span');
    expect(capturedSpans.join(' ')).not.toContain('secret-seam');
    expect(capturedLogs).toContain('seam log');
    expect(capturedMetrics).toContain('spectro.node.heap.used');
  });

  it('universal root traced/logger dispatch to the node instance', async () => {
    upstream = await startFakeUpstream();
    const root = await import('../../src/index.js');
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    await root.traced('universal.span', async () => undefined);
    root.logger.info('universal log');
    await guard.flush();
    expect(upstream.spans().map((span) => span['name'])).toContain('universal.span');
    expect(upstream.logs().length).toBeGreaterThanOrEqual(1);
  });

  it('endpoint path prefix is preserved', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: `${upstream.url}/otel/`,
      shutdownSignals: false,
    });
    await guard.traced('prefix.span', async () => undefined);
    await guard.flush();
    expect(upstream.requests.map((request) => request.url)).toContain('/otel/v1/traces');
  });

  it('pre-registered global provider: init warns, spectro API still exports (D39)', async () => {
    upstream = await startFakeUpstream();
    const api = await import('@opentelemetry/api');
    const sdkTrace = await import('@opentelemetry/sdk-trace');
    const foreign = new sdkTrace.TracerProvider();
    expect(api.trace.setGlobalTracerProvider(foreign)).toBe(true);
    try {
      const guard = init({
        serviceName: 'example-service',
        endpoint: upstream.url,
        shutdownSignals: false,
      });
      expect(consoleCapture.stderr.join('')).toContain('already registered globally');
      await guard.traced('spectro.own-provider', async () => undefined);
      await guard.flush();
      expect(upstream.spans().map((span) => span['name'])).toContain('spectro.own-provider');
      await guard.shutdown();
      // Spectro must not tear down the foreign provider (the API
      // returns a proxy whose delegate is the foreign provider).
      const proxy = api.trace.getTracerProvider() as unknown as {
        getDelegate: () => unknown;
      };
      expect(proxy.getDelegate()).toBe(foreign);
    } finally {
      api.trace.disable();
      await foreign.shutdown();
    }
  });
});
