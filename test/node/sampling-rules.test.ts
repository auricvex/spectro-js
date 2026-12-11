import { context, propagation, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { init } from '../../src/node/index.js';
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

describe('node/sampling-rules', () => {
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

  it('ratio 0 samples out roots and counts them; force-keep rescues by name and route', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      sampling: {
        ratio: 0,
        forceKeep: [{ spanName: 'keep.*' }, { route: '/health' }],
      },
    });
    await guard.traced('drop.me', async () => undefined);
    await guard.traced('keep.this', async () => undefined);
    await guard.traced('example.route', async () => undefined, {
      attributes: { 'http.route': '/health' },
    });
    await guard.flush();

    const names = upstream.spans().map((span) => span['name']);
    expect(names).toContain('keep.this');
    expect(names).toContain('example.route');
    expect(names).not.toContain('drop.me');
    const diagnostics = guard.diagnostics();
    expect(diagnostics.spansStarted).toBe(3);
    expect(diagnostics.spansSampledOut).toBe(1);
    expect(diagnostics.spansForceKept).toBe(2);
  });

  it('children follow the parent; force-keep does not override an unsampled parent', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      sampling: { ratio: 0, forceKeep: [{ spanName: 'child.keep' }] },
    });
    await guard.traced('parent.drop', async () => {
      await guard.traced('child.keep', async () => undefined);
    });
    await guard.flush();
    expect(upstream.spans()).toEqual([]);
    expect(guard.diagnostics().spansForceKept).toBe(0);
  });

  it('force-keep does not override a sampled-out remote parent', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      sampling: { ratio: 1, forceKeep: [{ spanName: 'remote.child' }] },
    });
    const carrier = {
      traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-00`,
    };
    const parentContext = propagation.extract(context.active(), carrier);
    await context.with(parentContext, async () => {
      await guard.traced('remote.child', async () => undefined);
    });
    await guard.flush();
    expect(upstream.spans()).toEqual([]);
    expect(trace.getSpan(parentContext)?.spanContext().traceId).toBe('a'.repeat(32));
  });

  it('sampled remote parent keeps the child and baggage is dropped', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      sampling: { ratio: 0 },
    });
    const carrier = {
      traceparent: `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01`,
      baggage: 'secret-baggage-value=1',
    };
    const parentContext = propagation.extract(context.active(), carrier);
    const outgoing: Record<string, string> = {};
    await context.with(parentContext, async () => {
      await guard.traced('remote.sampled-child', async () => {
        propagation.inject(context.active(), outgoing);
      });
    });
    await guard.flush();
    const span = upstream.spans().find((entry) => entry['name'] === 'remote.sampled-child');
    expect(span).toBeDefined();
    expect(span?.['traceId']).toBe('c'.repeat(32));
    expect(outgoing['traceparent']).toContain('c'.repeat(32));
    expect(outgoing['baggage']).toBeUndefined();
  });

  it('env sampler parentbased_traceidratio with arg 0 samples out', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_TRACES_SAMPLER'] = 'parentbased_traceidratio';
    process.env['OTEL_TRACES_SAMPLER_ARG'] = '0';
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    await guard.traced('env.dropped', async () => undefined);
    await guard.flush();
    expect(upstream.spans()).toEqual([]);
    expect(guard.diagnostics().spansSampledOut).toBe(1);
  });

  it('explicit sampling config beats env sampler', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_TRACES_SAMPLER'] = 'always_off';
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      sampling: { ratio: 1 },
    });
    await guard.traced('config.kept', async () => undefined);
    await guard.flush();
    expect(upstream.spans().map((span) => span['name'])).toContain('config.kept');
  });

  it('attribute force-keep requires strict type equality', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      sampling: {
        ratio: 0,
        forceKeep: [{ attributes: { 'http.response.status_code': 200 } }],
      },
    });
    await guard.traced('string.status', async () => undefined, {
      attributes: { 'http.response.status_code': '200' },
    });
    await guard.traced('number.status', async () => undefined, {
      attributes: { 'http.response.status_code': 200 },
    });
    await guard.flush();
    const names = upstream.spans().map((span) => span['name']);
    expect(names).toContain('number.status');
    expect(names).not.toContain('string.status');
    const kept = upstream.spans().find((span) => span['name'] === 'number.status');
    expect(attributesToObject(kept?.['attributes'])['http.response.status_code']).toBe(200);
  });
});

describe('node/error-log-precedence', () => {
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

  it('ratio sampling: error-status span and captureException emit error logs sampled out', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      sampling: { ratio: 0 },
    });
    const failure = new Error('example boom');
    await expect(
      guard.traced('failing.operation', async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    guard.captureException(new Error('captured boom'), { 'example.key': 'value' });
    await guard.flush();

    expect(upstream.spans()).toEqual([]);
    const errorLogs = upstream.logs().filter((entry) => entry['severityNumber'] === 17);
    expect(errorLogs.length).toBeGreaterThanOrEqual(2);
    const bodies = errorLogs.map((entry) => JSON.stringify(entry['body']));
    expect(bodies.join(' ')).toContain('example boom');
    expect(bodies.join(' ')).toContain('captured boom');
    // The error-status span log carries its trace ID even though
    // the span was sampled out; captureException outside a span
    // has no trace to carry.
    expect(
      errorLogs.some(
        (log) => typeof log['traceId'] === 'string' && /^[0-9a-f]{32}$/.test(log['traceId']),
      ),
    ).toBe(true);
    expect(guard.diagnostics().errorsCaptured).toBe(1);
  });

  it('always_off drops error logs too', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_TRACES_SAMPLER'] = 'always_off';
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    await expect(
      guard.traced('off.failing', async () => {
        throw new Error('off boom');
      }),
    ).rejects.toThrow('off boom');
    guard.captureException(new Error('off captured'));
    await guard.flush();
    expect(upstream.spans()).toEqual([]);
    expect(upstream.logs().filter((entry) => entry['severityNumber'] === 17)).toEqual([]);
  });

  it('enabled off beats error force-keep; console continues; purge counted', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      sampling: { ratio: 0 },
    });
    // Queue a log, then disable: the queue purge is counted and the
    // queued record is never sent later.
    guard.logger.info('queued before disable');
    guard.setEnabled(false);
    expect(guard.enabled).toBe(false);
    await expect(
      guard.traced('disabled.failing', async () => {
        throw new Error('disabled boom');
      }),
    ).rejects.toThrow('disabled boom');
    guard.captureException(new Error('disabled captured'));
    guard.logger.info('console while disabled');
    await guard.flush();

    expect(upstream.requests).toEqual([]);
    expect(consoleCapture.stdout.join('')).toContain('console while disabled');
    const diagnostics = guard.diagnostics();
    expect(diagnostics.consentDropped).toBeGreaterThanOrEqual(3);
    expect(diagnostics.errorsCaptured).toBe(1);

    // Re-enabling resumes export for new telemetry only.
    guard.setEnabled(true);
    guard.logger.info('after re-enable');
    await guard.flush();
    const bodies = upstream.logs().map((entry) => JSON.stringify(entry['body']));
    expect(bodies.join(' ')).toContain('after re-enable');
    expect(bodies.join(' ')).not.toContain('queued before disable');
  });

  it('enabled false at init: no export, spans sampled out at processor, console works', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      enabled: false,
    });
    expect(guard.enabled).toBe(false);
    await guard.traced('disabled.span', async () => undefined);
    guard.logger.info('disabled console');
    await guard.flush();
    expect(upstream.requests).toEqual([]);
    expect(consoleCapture.stdout.join('')).toContain('disabled console');
    expect(guard.diagnostics().spansStarted).toBe(1);
    expect(guard.diagnostics().consentDropped).toBeGreaterThanOrEqual(2);
  });
});
