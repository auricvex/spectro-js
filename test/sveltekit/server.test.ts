import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { init, type NodeConfig } from '../../src/node/index.js';
import {
  handle,
  handleError,
  type SpectroRequestEvent,
  type SpectroResolve,
} from '../../src/sveltekit/index.js';
import {
  type FakeUpstream,
  resetSpectroForTests,
  startFakeUpstream,
} from '../../src/testing/index.js';
import type { SpectroGuard } from '../../src/types.js';

const ENV_KEYS = [
  'OTEL_SERVICE_NAME',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_RESOURCE_ATTRIBUTES',
  'OTEL_TRACES_SAMPLER',
  'OTEL_TRACES_SAMPLER_ARG',
  'OTEL_SDK_DISABLED',
  'NODE_ENV',
] as const;

let savedEnv: Record<string, string | undefined> = {};
let stderr: string[] = [];
let upstream: FakeUpstream | undefined;

function makeEvent(
  path: string,
  options: {
    method?: string;
    routeId?: string | null;
    headers?: Record<string, string>;
    root?: SpectroRequestEvent['tracing'] extends { root?: infer R } | null | undefined ? R : never;
  } = {},
): SpectroRequestEvent {
  const url = new URL(path, 'https://example.com');
  return {
    request: new Request(url, {
      method: options.method ?? 'GET',
      ...(options.headers !== undefined ? { headers: options.headers } : {}),
    }),
    url,
    route: { id: options.routeId === undefined ? '/' : options.routeId },
    getClientAddress: () => '203.0.113.10',
    ...(options.root !== undefined ? { tracing: { root: options.root } } : {}),
  };
}

/** A resolve that applies transformPageChunk like SvelteKit does. */
function htmlResolve(chunks: string[]): SpectroResolve {
  return async (_event, options) => {
    const parts = chunks.map((html, index) => {
      const transformed = options?.transformPageChunk?.({
        html,
        done: index === chunks.length - 1,
      });
      return transformed ?? html;
    });
    return new Response(parts.join(''), {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  };
}

async function initWithUpstream(config: NodeConfig = {}): Promise<SpectroGuard> {
  upstream = await startFakeUpstream();
  return init({
    serviceName: 'example-service',
    endpoint: upstream.url,
    consoleLogs: false,
    shutdownSignals: false,
    runtimeMetrics: false,
    ...config,
  });
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write);
});

afterEach(async () => {
  await resetSpectroForTests();
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  await upstream?.close();
  upstream = undefined;
});

describe('sveltekit/handle-before-init', () => {
  it('passes application requests through, 503s relay paths, warns once', async () => {
    const response = await handle({
      event: makeEvent('/users/123'),
      resolve: async () => new Response('app'),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('app');
    const relay = await handle({
      event: makeEvent('/__spectro/v1/logs', { method: 'POST' }),
      resolve: async () => new Response('app route'),
    });
    expect(relay.status).toBe(503);
    const basedRelay = await handle({
      event: makeEvent('/base/__spectro/v1/traces', { method: 'POST' }),
      resolve: async () => new Response('app route'),
    });
    expect(basedRelay.status).toBe(503);
    const warnings = stderr.filter((line) => line.includes('handle ran before init'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('instrumentation.server.ts');
  });

  it('handleError before init still returns the generic shape', () => {
    const result = handleError({ error: new Error('internal detail'), event: makeEvent('/') });
    expect(result.message).toBe('Internal Error');
    expect(result.errorId.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain('internal detail');
  });
});

describe('sveltekit/native-spans', () => {
  it('case 6 (server half): no duplicated span, root enriched, meta injected once', async () => {
    const guard = await initWithUpstream();
    const tracer = guard.otel.tracer();
    const root = tracer.startSpan('GET /users/[id]', {
      kind: SpanKind.SERVER,
      attributes: { 'http.route': '/users/[id]', 'http.request.method': 'GET' },
    });
    const sequenced = tracer.startSpan(
      'sveltekit.handle.sequenced.0',
      {},
      trace.setSpan(context.active(), root),
    );
    const event = makeEvent('/users/12345', { routeId: '/users/[id]', root });
    const response = await context.with(trace.setSpan(context.active(), sequenced), () =>
      handle({
        event,
        resolve: htmlResolve([
          '<!doctype html><html><head><title>Example</title></head>',
          '<body>hello</body></html>',
        ]),
      }),
    );
    const html = await response.text();
    const rootContext = root.spanContext();
    const meta = `<meta name="spectro-traceparent" content="00-${rootContext.traceId}-${rootContext.spanId}-01">`;
    expect(html.split('spectro-traceparent')).toHaveLength(2);
    expect(html).toContain(meta);
    expect(html.indexOf(meta)).toBeGreaterThan(html.indexOf('<head>'));
    sequenced.end();
    root.end();
    await guard.flush();
    const spans = upstream?.captured().spans ?? [];
    // Exactly the native root and sequenced child: spectro
    // created no span of its own.
    expect(spans.map((span) => span.name).sort()).toEqual([
      'GET /users/[id]',
      'sveltekit.handle.sequenced.0',
    ]);
    const capturedRoot = spans.find((span) => span.name === 'GET /users/[id]');
    expect(capturedRoot?.attributes['spectro.sveltekit.route']).toBe('/users/[id]');
    expect(capturedRoot?.attributes['http.route']).toBe('/users/[id]');
    expect(capturedRoot?.attributes['http.request.method']).toBe('GET');
    const capturedSequenced = spans.find((span) => span.name === 'sveltekit.handle.sequenced.0');
    expect(capturedSequenced?.attributes['spectro.sveltekit.route']).toBeUndefined();
    // RED metrics keyed by the route pattern, never the concrete path.
    const duration = (upstream?.captured().metrics ?? []).filter(
      (metric) => metric.name === 'http.server.request.duration',
    );
    expect(duration).toHaveLength(1);
    expect(duration[0]?.attributes['http.route']).toBe('/users/[id]');
    // Concrete IDs never appear in names, messages, or attributes.
    // IDs and timestamps are excluded: their digits can contain
    // the concrete ID by chance.
    const captured = upstream?.captured();
    const labelled = [
      ...(captured?.spans ?? []).flatMap((span) => [span.name, span.attributes]),
      ...(captured?.metrics ?? []).flatMap((metric) => [metric.name, metric.attributes]),
      ...(captured?.logs ?? []).flatMap((log) => [log.message, log.attributes]),
    ];
    expect(JSON.stringify(labelled)).not.toContain('12345');
  });

  it('unsampled root: no meta injection, no transform supplied', async () => {
    const guard = await initWithUpstream({ sampling: { ratio: 0 } });
    const root = guard.otel.tracer().startSpan('GET /', { kind: SpanKind.SERVER });
    expect(root.spanContext().traceFlags & 1).toBe(0);
    let transformSupplied = true;
    const response = await handle({
      event: makeEvent('/', { root }),
      resolve: async (_event, options) => {
        transformSupplied = options?.transformPageChunk !== undefined;
        return htmlResolve(['<!doctype html><html><head></head><body>x</body></html>'])(
          _event,
          options,
        );
      },
    });
    expect(transformSupplied).toBe(false);
    expect(await response.text()).not.toContain('spectro-traceparent');
    root.end();
    await guard.flush();
    expect(upstream?.captured().spans).toHaveLength(0);
  });

  it('streamed chunks with split landmarks still inject exactly once', async () => {
    const guard = await initWithUpstream();
    const root = guard.otel.tracer().startSpan('GET /', { kind: SpanKind.SERVER });
    const response = await handle({
      event: makeEvent('/', { root }),
      resolve: htmlResolve(['<!doctype html><ht', 'ml><he', 'ad></head><body>x</body></html>']),
    });
    const html = await response.text();
    expect(html.split('spectro-traceparent')).toHaveLength(2);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    root.end();
  });

  it('HTML error responses still inject exactly once', async () => {
    const guard = await initWithUpstream();
    const root = guard.otel.tracer().startSpan('GET /missing', { kind: SpanKind.SERVER });
    const response = await handle({
      event: makeEvent('/missing', { routeId: null, root }),
      resolve: async (_event, options) => {
        const html = '<!doctype html><html><head></head><body>not found</body></html>';
        const transformed = options?.transformPageChunk?.({ html, done: true });
        return new Response(transformed ?? html, {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      },
    });
    expect(response.status).toBe(404);
    expect((await response.text()).split('spectro-traceparent')).toHaveLength(2);
    root.end();
  });

  it('non-HTML responses are untouched (transform never called by Kit)', async () => {
    const guard = await initWithUpstream();
    const root = guard.otel.tracer().startSpan('GET /api', { kind: SpanKind.SERVER });
    const response = await handle({
      event: makeEvent('/api', { routeId: '/api', root }),
      resolve: async () =>
        new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(await response.text()).toBe('{"ok":true}');
    root.end();
  });

  it('missing native root warns once and still records RED metrics', async () => {
    const guard = await initWithUpstream();
    for (let index = 0; index < 2; index += 1) {
      const response = await handle({
        event: makeEvent('/health', { routeId: '/health' }),
        resolve: async () => new Response('ok'),
      });
      expect(await response.text()).toBe('ok');
    }
    expect(stderr.filter((line) => line.includes('nativeTracing is true'))).toHaveLength(1);
    await guard.flush();
    const duration = (upstream?.captured().metrics ?? []).filter(
      (metric) => metric.name === 'http.server.request.duration',
    );
    expect(duration[0]?.count).toBe(2);
    expect(upstream?.captured().spans).toHaveLength(0);
  });

  it('downstream throw: recorded on root, error log, rethrown unchanged', async () => {
    const guard = await initWithUpstream();
    const root = guard.otel.tracer().startSpan('GET /boom', {
      kind: SpanKind.SERVER,
      attributes: { 'http.route': '/boom' },
    });
    const sentinel = new Error('downstream exploded');
    await expect(
      handle({
        event: makeEvent('/boom', { routeId: '/boom', root }),
        resolve: async () => {
          throw sentinel;
        },
      }),
    ).rejects.toBe(sentinel);
    root.end();
    await guard.flush();
    const captured = upstream?.captured();
    const rootSpan = captured?.spans.find((span) => span.name === 'GET /boom');
    expect(rootSpan?.events.some((event) => event.name === 'exception')).toBe(true);
    const errorLogs = (captured?.logs ?? []).filter((log) => log.level === 'error');
    expect(errorLogs.length).toBeGreaterThanOrEqual(1);
    expect(errorLogs[0]?.attributes['http.route']).toBe('/boom');
    expect(errorLogs[0]?.attributes['spectro.error.fingerprint']).toBeDefined();
    const duration = (captured?.metrics ?? []).filter(
      (metric) => metric.name === 'http.server.request.duration',
    );
    expect(duration[0]?.attributes['http.response.status_code']).toBe(500);
    expect(duration[0]?.attributes['error.type']).toBe('Error');
    const active = (captured?.metrics ?? []).filter(
      (metric) => metric.name === 'http.server.active_requests',
    );
    expect(active[active.length - 1]?.value).toBe(0);
  });
});

describe('sveltekit/native-tracing-off', () => {
  it('creates one server span honouring incoming traceparent, injects its context', async () => {
    const guard = await initWithUpstream({ sveltekit: { nativeTracing: false } });
    const traceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const parentSpanId = 'bbbbbbbbbbbbbbbb';
    const response = await handle({
      event: makeEvent('/users/999', {
        routeId: '/users/[id]',
        headers: { traceparent: `00-${traceId}-${parentSpanId}-01` },
      }),
      resolve: htmlResolve(['<!doctype html><html><head></head><body>x</body></html>']),
    });
    const html = await response.text();
    const match = /spectro-traceparent" content="00-([0-9a-f]{32})-([0-9a-f]{16})-01"/.exec(html);
    expect(match?.[1]).toBe(traceId);
    expect(match?.[2]).not.toBe(parentSpanId);
    await guard.flush();
    const spans = upstream?.captured().spans ?? [];
    expect(spans).toHaveLength(1);
    expect(spans[0]?.name).toBe('GET /users/[id]');
    expect(spans[0]?.traceId).toBe(traceId);
    expect(spans[0]?.parentSpanId).toBe(parentSpanId);
    expect(spans[0]?.spanId).toBe(match?.[2]);
    expect(spans[0]?.attributes['http.response.status_code']).toBe(200);
    // Concrete ID never appears in the span name or attributes.
    // IDs and timestamps are excluded: their digits can contain
    // the concrete ID by chance.
    expect(
      JSON.stringify({ name: spans[0]?.name, attributes: spans[0]?.attributes }),
    ).not.toContain('999');
  });

  it('unsampled incoming traceparent: span not exported, no injection', async () => {
    const guard = await initWithUpstream({ sveltekit: { nativeTracing: false } });
    const response = await handle({
      event: makeEvent('/', {
        headers: { traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-00' },
      }),
      resolve: htmlResolve(['<!doctype html><html><head></head><body>x</body></html>']),
    });
    expect(await response.text()).not.toContain('spectro-traceparent');
    await guard.flush();
    expect(upstream?.captured().spans).toHaveLength(0);
  });

  it('unmatched route names the span with the unmatched fallback', async () => {
    const guard = await initWithUpstream({ sveltekit: { nativeTracing: false } });
    const response = await handle({
      event: makeEvent('/no/such/route', { routeId: null }),
      resolve: async () => new Response('not found', { status: 404 }),
    });
    expect(response.status).toBe(404);
    await response.text();
    await guard.flush();
    const spans = upstream?.captured().spans ?? [];
    expect(spans[0]?.name).toBe('GET unmatched');
    const duration = (upstream?.captured().metrics ?? []).filter(
      (metric) => metric.name === 'http.server.request.duration',
    );
    expect(duration[0]?.attributes['http.route']).toBe('unmatched');
    expect(duration[0]?.attributes['error.type']).toBeUndefined();
  });
});

describe('sveltekit/handle-error', () => {
  it('Kit 3 shape: unexpected error, errorId is the trace ID, nothing leaks', async () => {
    const guard = await initWithUpstream();
    const root = guard.otel.tracer().startSpan('GET /boom', { kind: SpanKind.SERVER });
    const result = handleError({
      kind: 'unknown',
      error: new Error('database password=hunter2-secret failed'),
      event: makeEvent('/boom', { routeId: '/boom', root }),
    });
    expect(result).toEqual({ message: 'Internal Error', errorId: root.spanContext().traceId });
    root.end();
    await guard.flush();
    const captured = upstream?.captured();
    const errorLogs = (captured?.logs ?? []).filter((log) => log.level === 'error');
    expect(errorLogs).toHaveLength(1);
    expect(errorLogs[0]?.attributes['spectro.error_id']).toBe(root.spanContext().traceId);
    expect(errorLogs[0]?.attributes['http.route']).toBe('/boom');
    expect(errorLogs[0]?.attributes['spectro.error.fingerprint']).toBeDefined();
    expect(errorLogs[0]?.attributes['exception.stacktrace']).toBeDefined();
    expect(JSON.stringify(captured)).not.toContain('hunter2-secret');
    const rootSpan = captured?.spans.find((span) => span.name === 'GET /boom');
    expect(rootSpan?.events.some((event) => event.name === 'exception')).toBe(true);
  });

  it('Kit 2 shape: expected 4xx warns without stack noise', async () => {
    const guard = await initWithUpstream();
    const error = Object.assign(new Error('Not found'), { status: 404 });
    const result = handleError({
      error,
      event: makeEvent('/missing', { routeId: null }),
      status: 404,
      message: 'Not found',
    });
    expect(result.message).toBe('Internal Error');
    expect(result.errorId.length).toBeGreaterThan(0);
    await guard.flush();
    const logs = upstream?.captured().logs ?? [];
    expect(logs).toHaveLength(1);
    expect(logs[0]?.level).toBe('warn');
    expect(logs[0]?.attributes['http.response.status_code']).toBe(404);
    expect(logs[0]?.attributes['http.route']).toBe('unmatched');
    expect(logs[0]?.attributes['spectro.error_id']).toBe(result.errorId);
    expect(logs[0]?.attributes['exception.stacktrace']).toBeUndefined();
    expect(guard.diagnostics().errorsCaptured).toBe(1);
  });

  it('Kit 2 shape: unexpected 500 records error log with status', async () => {
    const guard = await initWithUpstream();
    const result = handleError({
      error: new TypeError('cannot read properties of undefined'),
      event: makeEvent('/boom', { routeId: '/boom' }),
      status: 500,
      message: 'Internal Error',
    });
    expect(result.message).toBe('Internal Error');
    await guard.flush();
    const logs = (upstream?.captured().logs ?? []).filter((log) => log.level === 'error');
    expect(logs).toHaveLength(1);
    expect(logs[0]?.attributes['http.response.status_code']).toBe(500);
    expect(logs[0]?.attributes['spectro.error_id']).toBe(result.errorId);
  });
});

describe('sveltekit/sequence-composition', () => {
  it('composes with an application handle and its transform; relay bypasses it', async () => {
    const guard = await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    let appCalls = 0;
    type Handle = (input: {
      event: SpectroRequestEvent;
      resolve: (
        event: SpectroRequestEvent,
        options?: {
          transformPageChunk?: (input: { html: string; done: boolean }) => string | undefined;
        },
      ) => Promise<Response> | Response;
    }) => Promise<Response>;
    const appHandle: Handle = async ({ event, resolve }) => {
      appCalls += 1;
      return resolve(event, {
        transformPageChunk: ({ html }) => html.replace('<head>', '<head><!--app-->'),
      });
    };
    // A minimal sequence() mirroring SvelteKit: transforms run
    // in reverse handler order (inner/app first, outer/spectro
    // second), so the traceparent meta is injected last.
    const sequence =
      (...handles: Handle[]): Handle =>
      ({ event, resolve }) => {
        const dispatch = (
          index: number,
          current: SpectroRequestEvent,
          outer?: Parameters<Handle>[0]['resolve'] extends never
            ? never
            : {
                transformPageChunk?: (input: { html: string; done: boolean }) => string | undefined;
              },
        ): Promise<Response> => {
          if (index === handles.length) {
            return Promise.resolve(resolve(current, outer));
          }
          const next = handles[index] as Handle;
          return next({
            event: current,
            resolve: (innerEvent, innerOptions) =>
              dispatch(index + 1, innerEvent, {
                transformPageChunk: (chunk) => {
                  const first = innerOptions?.transformPageChunk?.(chunk) ?? chunk.html;
                  return outer?.transformPageChunk?.({ ...chunk, html: first }) ?? first;
                },
              }),
          });
        };
        return dispatch(0, event, undefined);
      };
    const composed = sequence(handle as Handle, appHandle);
    const root = guard.otel.tracer().startSpan('GET /', { kind: SpanKind.SERVER });
    const response = await composed({
      event: makeEvent('/', { routeId: '/', root }),
      resolve: htmlResolve(['<!doctype html><html><head></head><body>x</body></html>']),
    });
    const html = await response.text();
    expect(appCalls).toBe(1);
    expect(html).toContain('<!--app-->');
    expect(html.split('spectro-traceparent')).toHaveLength(2);
    root.end();
    // Relay bypasses the application handle entirely:
    const relayResponse = await composed({
      event: makeEvent('/__spectro/v1/logs', {
        method: 'POST',
        headers: {
          origin: 'https://example.com',
          'content-type': 'application/json',
          'x-spectro-client': '1',
        },
      }),
      resolve: async () => new Response('app route'),
    });
    // The fake event has no body, so the relay rejects the
    // payload — but the application handle never ran.
    expect(relayResponse.status).not.toBe(200);
    expect(appCalls).toBe(1);
  });
});

describe('sveltekit/disabled-states', () => {
  it('enabled:false passes the original response through and 503s the relay', async () => {
    const guard = await initWithUpstream({
      enabled: false,
      sveltekit: { allowAnonymousRelay: true },
    });
    const original = new Response('ok', { headers: { 'content-type': 'text/html' } });
    const response = await handle({
      event: makeEvent('/'),
      resolve: async () => original,
    });
    expect(response).toBe(original);
    const relay = await handle({
      event: makeEvent('/__spectro/v1/logs', { method: 'POST' }),
      resolve: async () => new Response('app route'),
    });
    expect(relay.status).toBe(503);
    expect(guard.diagnostics().relayRejected).toBe(1);
    expect(guard.diagnostics().consentDropped).toBeGreaterThan(0);
    await guard.flush();
    expect(upstream?.captured().spans).toHaveLength(0);
  });

  it('setEnabled(false) stops the relay; re-enabling resumes it', async () => {
    const guard = await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    const relayEvent = () => {
      const url = new URL('https://example.com/__spectro/v1/logs');
      return {
        request: new Request(url, {
          method: 'POST',
          headers: {
            origin: 'https://example.com',
            'content-type': 'application/json',
            'x-spectro-client': '1',
          },
          body: JSON.stringify({ resourceLogs: [] }),
        }),
        url,
        route: { id: null },
        getClientAddress: () => '203.0.113.10',
      } satisfies SpectroRequestEvent;
    };
    guard.setEnabled(false);
    expect(
      (await handle({ event: relayEvent(), resolve: async () => new Response('app') })).status,
    ).toBe(503);
    guard.setEnabled(true);
    expect(
      (await handle({ event: relayEvent(), resolve: async () => new Response('app') })).status,
    ).toBe(202);
  });

  it('OTEL_SDK_DISABLED: relay 503, application pass-through, nothing exported', async () => {
    process.env['OTEL_SDK_DISABLED'] = 'true';
    const guard = await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    expect(guard.enabled).toBe(false);
    const response = await handle({
      event: makeEvent('/'),
      resolve: async () => new Response('ok'),
    });
    expect(await response.text()).toBe('ok');
    const relay = await handle({
      event: makeEvent('/__spectro/v1/traces', { method: 'POST' }),
      resolve: async () => new Response('app route'),
    });
    expect(relay.status).toBe(503);
    await guard.flush();
    expect(upstream?.requests).toHaveLength(0);
  });

  it('no endpoint: relay 503 with a warning, application unaffected', async () => {
    const guard = init({
      serviceName: 'example-service',
      consoleLogs: false,
      shutdownSignals: false,
      runtimeMetrics: false,
      sveltekit: { allowAnonymousRelay: true },
    });
    const relay = await handle({
      event: makeEvent('/__spectro/v1/logs', { method: 'POST' }),
      resolve: async () => new Response('app route'),
    });
    expect(relay.status).toBe(503);
    expect(stderr.join('')).toContain('no OTLP endpoint is configured');
    const response = await handle({
      event: makeEvent('/'),
      resolve: async () => new Response('ok'),
    });
    expect(await response.text()).toBe('ok');
    expect(guard.diagnostics().relayRequests).toBe(1);
  });

  it('after shutdown: pass-through and relay 503, no crash', async () => {
    const guard = await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    await guard.shutdown();
    const response = await handle({
      event: makeEvent('/'),
      resolve: async () => new Response('ok'),
    });
    expect(await response.text()).toBe('ok');
    const relay = await handle({
      event: makeEvent('/__spectro/v1/logs', { method: 'POST' }),
      resolve: async () => new Response('app route'),
    });
    expect(relay.status).toBe(503);
  });
});

describe('sveltekit/prerender', () => {
  it('prerender origin: no injection, no RED, native spans dropped, relay passes through', async () => {
    const guard = await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    const root = guard.otel.tracer().startSpan('sveltekit.handle.root', {
      kind: SpanKind.SERVER,
      attributes: {
        'http.route': '/prerendered',
        'http.url': 'http://sveltekit-prerender/prerendered',
      },
    });
    const url = new URL('http://sveltekit-prerender/prerendered');
    const event: SpectroRequestEvent = {
      request: new Request(url),
      url,
      route: { id: '/prerendered' },
      getClientAddress: () => {
        throw new Error('Cannot read clientAddress during prerendering');
      },
      tracing: { root },
    };
    const response = await handle({
      event,
      resolve: htmlResolve(['<!doctype html><html><head></head><body>static</body></html>']),
    });
    const html = await response.text();
    expect(html).not.toContain('spectro-traceparent');
    root.end();
    // Relay paths are not intercepted during prerendering.
    let appCalls = 0;
    const relayUrl = new URL('http://sveltekit-prerender/__spectro/v1/logs');
    const relayResponse = await handle({
      event: {
        request: new Request(relayUrl, { method: 'POST' }),
        url: relayUrl,
        route: { id: null },
        getClientAddress: () => {
          throw new Error('Cannot read clientAddress during prerendering');
        },
      },
      resolve: async () => {
        appCalls += 1;
        return new Response('app route', { status: 404 });
      },
    });
    expect(relayResponse.status).toBe(404);
    expect(appCalls).toBe(1);
    await guard.flush();
    const captured = upstream?.captured();
    expect(captured?.spans).toHaveLength(0);
    expect(
      (captured?.metrics ?? []).filter((m) => m.name === 'http.server.request.duration'),
    ).toHaveLength(0);
  });

  it('configured origin: prerender detected via getClientAddress throw', async () => {
    const guard = await initWithUpstream();
    const event = makeEvent('/prerendered', { routeId: '/prerendered' });
    event.getClientAddress = () => {
      throw new Error('Cannot read `clientAddress` during prerendering');
    };
    const response = await handle({
      event,
      resolve: htmlResolve(['<!doctype html><html><head></head><body>static</body></html>']),
    });
    expect(await response.text()).not.toContain('spectro-traceparent');
    await guard.flush();
    expect(
      (upstream?.captured().metrics ?? []).filter((m) => m.name === 'http.server.request.duration'),
    ).toHaveLength(0);
  });

  it('oversized or invalid route IDs fall back to unmatched', async () => {
    const guard = await initWithUpstream({ sveltekit: { nativeTracing: false } });
    for (const routeId of [`/${'a'.repeat(600)}`, '/users/12345?token=secret', '/has space']) {
      const response = await handle({
        event: makeEvent('/whatever', { routeId }),
        resolve: async () => new Response('ok'),
      });
      await response.text();
    }
    await guard.flush();
    const duration = (upstream?.captured().metrics ?? []).filter(
      (metric) => metric.name === 'http.server.request.duration',
    );
    expect(duration).toHaveLength(1);
    expect(duration[0]?.attributes['http.route']).toBe('unmatched');
    expect(duration[0]?.count).toBe(3);
    expect(JSON.stringify(upstream?.captured().metrics)).not.toContain('secret');
  });
});

describe('sveltekit/expected-errors-and-dedupe', () => {
  it('Kit 3 kinds warn unless known status is 5xx; no error logs for expected', async () => {
    const guard = await initWithUpstream();
    const event = makeEvent('/missing', { routeId: '/missing' });
    handleError({ kind: 'app', error: { message: 'Not found' }, event });
    handleError({ kind: 'framework', error: { status: 404, message: 'Not found' }, event });
    handleError({ kind: 'validation', error: { status: 400, message: 'Bad Request' }, event });
    handleError({ kind: 'app', error: { status: 500, message: 'Boom' }, event });
    handleError({ kind: 'unknown', error: new Error('unexpected'), event });
    await guard.flush();
    const logs = upstream?.captured().logs ?? [];
    expect(logs.filter((log) => log.level === 'warn')).toHaveLength(3);
    expect(logs.filter((log) => log.level === 'error')).toHaveLength(2);
  });

  it('sequenced throw produces exactly one error log', async () => {
    const guard = await initWithUpstream();
    const tracer = guard.otel.tracer();
    const root = tracer.startSpan('sveltekit.handle.root', {
      kind: SpanKind.SERVER,
      attributes: { 'http.route': '/boom', 'http.url': 'https://example.com/boom' },
    });
    const failure = new Error('sequenced boom');
    const event = makeEvent('/boom', { routeId: '/boom', root });
    await context.with(trace.setSpan(context.active(), root), async () => {
      const sequenced = tracer.startSpan('sveltekit.handle.sequenced.handle');
      await context.with(trace.setSpan(context.active(), sequenced), async () => {
        await expect(
          handle({
            event,
            resolve: async () => {
              throw failure;
            },
          }),
        ).rejects.toBe(failure);
        // Kit then calls handleError with the same error object.
        handleError({ kind: 'unknown', error: failure, event });
        sequenced.recordException(failure);
        sequenced.setStatus({ code: SpanStatusCode.ERROR, message: failure.message });
        sequenced.end();
      });
      // Native spans may carry a built-file stack while
      // captureException sees the source-mapped one: dedupe is
      // by trace + name + message, not stack frame.
      root.recordException({
        name: 'Error',
        message: failure.message,
        stack: 'Error: sequenced boom\n    at load (file:///build/boom.js:3:8)',
      });
      root.setStatus({ code: SpanStatusCode.ERROR, message: failure.message });
      root.end();
    });
    await guard.flush();
    const errorLogs = (upstream?.captured().logs ?? []).filter((log) => log.level === 'error');
    expect(errorLogs).toHaveLength(1);
    expect(errorLogs[0]?.traceId).toBe(root.spanContext().traceId);
  });

  it('expected downstream throw plus handleError warn: one warn, zero error logs', async () => {
    const guard = await initWithUpstream({ sveltekit: { nativeTracing: false } });
    const httpError = Object.assign(new Error('Not found'), {
      status: 404,
      body: { status: 404, message: 'Not found' },
    });
    const event = makeEvent('/missing', { routeId: '/missing' });
    await expect(
      handle({
        event,
        resolve: async () => {
          throw httpError;
        },
      }),
    ).rejects.toBe(httpError);
    handleError({ kind: 'app', error: httpError.body, event });
    await guard.flush();
    const logs = upstream?.captured().logs ?? [];
    expect(logs.filter((log) => log.level === 'error')).toHaveLength(0);
    expect(logs.filter((log) => log.level === 'warn')).toHaveLength(1);
    const duration = (upstream?.captured().metrics ?? []).filter(
      (metric) => metric.name === 'http.server.request.duration',
    );
    expect(duration[0]?.attributes['http.response.status_code']).toBe(404);
    expect(duration[0]?.attributes['error.type']).toBeUndefined();
  });

  it('thrown redirect records no error and completes RED with its 3xx status', async () => {
    const guard = await initWithUpstream({ sveltekit: { nativeTracing: false } });
    const redirect = { status: 302, location: '/elsewhere' };
    const event = makeEvent('/old', { routeId: '/old' });
    await expect(
      handle({
        event,
        resolve: async () => {
          throw redirect;
        },
      }),
    ).rejects.toBe(redirect);
    await guard.flush();
    const logs = upstream?.captured().logs ?? [];
    expect(logs.filter((log) => log.level === 'error')).toHaveLength(0);
    const duration = (upstream?.captured().metrics ?? []).filter(
      (metric) => metric.name === 'http.server.request.duration',
    );
    expect(duration[0]?.attributes['http.response.status_code']).toBe(302);
    expect(duration[0]?.attributes['error.type']).toBeUndefined();
  });
});
