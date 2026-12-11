import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { init, type NodeConfig } from '../../src/node/index.js';
import { handle, type SpectroRequestEvent } from '../../src/sveltekit/index.js';
import { observeResponse, traceparentTransform } from '../../src/sveltekit/response.js';
import {
  type CapturedMetric,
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
let upstream: FakeUpstream | undefined;

function makeEvent(
  path: string,
  options: {
    method?: string;
    routeId?: string | null;
    signal?: AbortSignal;
    headers?: Record<string, string>;
  } = {},
): SpectroRequestEvent {
  const url = new URL(path, 'https://example.com');
  return {
    request: new Request(url, {
      method: options.method ?? 'GET',
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.headers !== undefined ? { headers: options.headers } : {}),
    }),
    url,
    route: { id: options.routeId === undefined ? '/' : options.routeId },
    getClientAddress: () => '203.0.113.10',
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
    // Native tracing off keeps these tests about metrics, and the
    // fallback span proves streaming completion ends it too.
    sveltekit: { nativeTracing: false },
    ...config,
  });
}

function durationMetrics(): CapturedMetric[] {
  return (upstream?.captured().metrics ?? []).filter(
    (metric) => metric.name === 'http.server.request.duration',
  );
}

function activeMetrics(): CapturedMetric[] {
  return (upstream?.captured().metrics ?? []).filter(
    (metric) => metric.name === 'http.server.active_requests',
  );
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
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

describe('sveltekit/red-metrics-streaming', () => {
  it('case 7: route pattern keying, method and error.type normalization', async () => {
    const guard = await initWithUpstream();
    const ok = await handle({
      event: makeEvent('/users/12345', { routeId: '/users/[id]' }),
      resolve: async () => new Response('ok'),
    });
    await ok.text();
    const weird = await handle({
      event: makeEvent('/brew', { method: 'BREW', routeId: null }),
      resolve: async () => new Response('unavailable', { status: 503 }),
    });
    await weird.text();
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(2);
    const byRoute = new Map(duration.map((metric) => [metric.attributes['http.route'], metric]));
    expect(byRoute.get('/users/[id]')?.attributes).toMatchObject({
      'http.request.method': 'GET',
      'http.response.status_code': 200,
    });
    expect(byRoute.get('/users/[id]')?.attributes['error.type']).toBeUndefined();
    expect(byRoute.get('unmatched')?.attributes).toMatchObject({
      'http.request.method': '_OTHER',
      'http.response.status_code': 503,
      'error.type': '5xx',
    });
    // Concrete IDs never appear in metric attributes.
    // Timestamps and values are excluded: their digits can
    // contain the concrete ID by chance.
    expect(
      JSON.stringify(duration.map((metric) => [metric.name, metric.attributes])),
    ).not.toContain('12345');
    const active = activeMetrics();
    expect(active[active.length - 1]?.value).toBe(0);
  });

  it('streaming duration is measured to body completion, gauge held meanwhile', async () => {
    const guard = await initWithUpstream();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(new TextEncoder().encode('first'));
      },
    });
    const response = await handle({
      event: makeEvent('/stream', { routeId: '/stream' }),
      resolve: async () => new Response(body, { headers: { 'content-type': 'text/plain' } }),
    });
    const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('first');
    // Headers are out and one chunk is delivered, but the body
    // has not completed: no duration yet, gauge still up.
    await guard.flush();
    expect(durationMetrics()).toHaveLength(0);
    expect(activeMetrics()[activeMetrics().length - 1]?.value).toBe(1);
    await sleep(70);
    controller?.enqueue(new TextEncoder().encode('second'));
    controller?.close();
    const rest: string[] = [];
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      rest.push(new TextDecoder().decode(chunk.value));
    }
    expect(rest.join('')).toBe('second');
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(1);
    expect(duration[0]?.count).toBe(1);
    expect(duration[0]?.sum ?? 0).toBeGreaterThanOrEqual(0.06);
    expect(duration[0]?.attributes['error.type']).toBeUndefined();
    expect(activeMetrics()[activeMetrics().length - 1]?.value).toBe(0);
    // The fallback server span also ends at body completion.
    const spans = upstream?.captured().spans ?? [];
    expect(spans.map((span) => span.name)).toContain('GET /stream');
  });

  it('client abort via body cancel: error.type=aborted, exactly once', async () => {
    const guard = await initWithUpstream();
    let sourceCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('chunk'));
      },
      cancel() {
        sourceCancelled = true;
      },
    });
    const response = await handle({
      event: makeEvent('/stream', { routeId: '/stream' }),
      resolve: async () => new Response(body),
    });
    const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    await reader.read();
    await reader.cancel('client disconnected');
    expect(sourceCancelled).toBe(true);
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(1);
    expect(duration[0]?.count).toBe(1);
    expect(duration[0]?.attributes).toMatchObject({
      'http.route': '/stream',
      'http.response.status_code': 200,
      'error.type': 'aborted',
    });
    expect(activeMetrics()[activeMetrics().length - 1]?.value).toBe(0);
  });

  it('client abort via request signal: aborted once, later cancel is a no-op', async () => {
    const guard = await initWithUpstream();
    const abort = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('chunk'));
      },
    });
    const response = await handle({
      event: makeEvent('/stream', { routeId: '/stream', signal: abort.signal }),
      resolve: async () => new Response(body),
    });
    const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    await reader.read();
    abort.abort();
    // The wrapper closes so a still-attached consumer ends.
    const after = await reader.read();
    expect(after.done).toBe(true);
    await reader.cancel().catch(() => undefined);
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(1);
    expect(duration[0]?.count).toBe(1);
    expect(duration[0]?.attributes['error.type']).toBe('aborted');
    expect(activeMetrics()[activeMetrics().length - 1]?.value).toBe(0);
  });

  it('stream error after headers: duration recorded, error logged, gauge down', async () => {
    const guard = await initWithUpstream();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(new TextEncoder().encode('chunk'));
      },
    });
    const response = await handle({
      event: makeEvent('/stream', { routeId: '/stream' }),
      resolve: async () => new Response(body, { status: 500 }),
    });
    const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    await reader.read();
    controller?.error(new TypeError('stream exploded'));
    await expect(reader.read()).rejects.toThrow('stream exploded');
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(1);
    expect(duration[0]?.attributes).toMatchObject({
      'http.response.status_code': 500,
      'error.type': 'TypeError',
    });
    expect(activeMetrics()[activeMetrics().length - 1]?.value).toBe(0);
    const spans = upstream?.captured().spans ?? [];
    const span = spans.find((entry) => entry.name === 'GET /stream');
    expect(span?.status?.code).toBe('error');
    expect(span?.events.some((event) => event.name === 'exception')).toBe(true);
  });

  it('no-body responses complete immediately', async () => {
    const guard = await initWithUpstream();
    const response = await handle({
      event: makeEvent('/empty', { routeId: '/empty' }),
      resolve: async () => new Response(null, { status: 204 }),
    });
    expect(response.status).toBe(204);
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(1);
    expect(duration[0]?.attributes['http.response.status_code']).toBe(204);
    expect(activeMetrics()[activeMetrics().length - 1]?.value).toBe(0);
  });

  it('bytes, headers, and backpressure are preserved', async () => {
    const guard = await initWithUpstream();
    let pulls = 0;
    const chunks = ['a', 'b', 'c'];
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls += 1;
        const next = chunks.shift();
        if (next === undefined) {
          c.close();
        } else {
          c.enqueue(new TextEncoder().encode(next));
        }
      },
    });
    const headers = new Headers({ 'content-type': 'text/plain', 'content-length': '3' });
    headers.append('set-cookie', 'one=1; Path=/');
    headers.append('set-cookie', 'two=2; Path=/');
    const response = await handle({
      event: makeEvent('/stream', { routeId: '/stream' }),
      resolve: async () => new Response(body, { headers }),
    });
    expect(response.headers.get('content-length')).toBe('3');
    expect(response.headers.getSetCookie()).toHaveLength(2);
    const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    // Nothing is pulled from the source beyond the stream's own
    // initial demand before the consumer reads.
    const pullsBeforeRead = pulls;
    expect(pullsBeforeRead).toBeLessThanOrEqual(1);
    let text = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      text += new TextDecoder().decode(chunk.value);
    }
    expect(text).toBe('abc');
    await guard.flush();
    expect(durationMetrics()[0]?.attributes['error.type']).toBeUndefined();
  });

  it('HEAD body cancellation is not recorded as an abort', async () => {
    const guard = await initWithUpstream();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('chunk'));
      },
    });
    const response = await handle({
      event: makeEvent('/stream', { method: 'HEAD', routeId: '/stream' }),
      resolve: async () => new Response(body),
    });
    await response.body?.cancel();
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(1);
    expect(duration[0]?.attributes['http.request.method']).toBe('HEAD');
    expect(duration[0]?.attributes['error.type']).toBeUndefined();
    expect(activeMetrics()[activeMetrics().length - 1]?.value).toBe(0);
  });
});

describe('sveltekit/abort-before-response', () => {
  it('abort while resolve is pending completes immediately, no status_code', async () => {
    const guard = await initWithUpstream();
    const abort = new AbortController();
    let settleResolve: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      settleResolve = resolve;
    });
    const handled = handle({
      event: makeEvent('/slow', { routeId: '/slow', signal: abort.signal }),
      resolve: () => pending,
    });
    abort.abort();
    // RED and gauge complete before resolve settles.
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(1);
    expect(duration[0]?.count).toBe(1);
    expect(duration[0]?.attributes['http.route']).toBe('/slow');
    expect(duration[0]?.attributes['error.type']).toBe('aborted');
    expect(duration[0]?.attributes['http.response.status_code']).toBeUndefined();
    expect(activeMetrics()[activeMetrics().length - 1]?.value).toBe(0);
    // The fallback span ended with error.type and no status.
    const spans = upstream?.captured().spans ?? [];
    const span = spans.find((entry) => entry.name === 'GET /slow');
    expect(span?.attributes['error.type']).toBe('aborted');
    expect(span?.attributes['http.response.status_code']).toBeUndefined();
    // Late response: body cancelled, no second completion.
    let bodyCancelled = false;
    const lateBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('late'));
      },
      cancel() {
        bodyCancelled = true;
      },
    });
    settleResolve(new Response(lateBody, { status: 200 }));
    const response = await handled;
    expect(response.status).toBe(200);
    await sleep(10);
    expect(bodyCancelled).toBe(true);
    await guard.flush();
    expect(durationMetrics()[0]?.count).toBe(1);
  });

  it('abort then late throw: suppressed, exactly once, original rethrown', async () => {
    const guard = await initWithUpstream();
    const abort = new AbortController();
    let rejectResolve: (error: Error) => void = () => {};
    const pending = new Promise<Response>((_resolve, reject) => {
      rejectResolve = reject;
    });
    const sentinel = new Error('late downstream failure');
    const handled = handle({
      event: makeEvent('/slow', { routeId: '/slow', signal: abort.signal }),
      resolve: () => pending,
    });
    abort.abort();
    rejectResolve(sentinel);
    await expect(handled).rejects.toBe(sentinel);
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(1);
    expect(duration[0]?.count).toBe(1);
    expect(duration[0]?.attributes['error.type']).toBe('aborted');
    expect(duration[0]?.attributes['http.response.status_code']).toBeUndefined();
    expect(activeMetrics()[activeMetrics().length - 1]?.value).toBe(0);
    // No downstream error log for the suppressed late throw.
    const errorLogs = (upstream?.captured().logs ?? []).filter((log) => log.level === 'error');
    expect(errorLogs).toHaveLength(0);
  });

  it('HEAD aborted before the response is recorded as aborted', async () => {
    const guard = await initWithUpstream();
    const abort = new AbortController();
    let settleResolve: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      settleResolve = resolve;
    });
    const handled = handle({
      event: makeEvent('/slow', { method: 'HEAD', routeId: '/slow', signal: abort.signal }),
      resolve: () => pending,
    });
    abort.abort();
    settleResolve(new Response('late', { status: 200 }));
    await handled;
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(1);
    expect(duration[0]?.attributes['http.request.method']).toBe('HEAD');
    expect(duration[0]?.attributes['error.type']).toBe('aborted');
    expect(duration[0]?.attributes['http.response.status_code']).toBeUndefined();
  });
});

describe('sveltekit/etag-and-discarded-bodies', () => {
  it('etag revalidation completes RED as 304 and cancels the discarded body', async () => {
    const guard = await initWithUpstream();
    let bodyCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('cached page'));
      },
      cancel() {
        bodyCancelled = true;
      },
    });
    const response = await handle({
      event: makeEvent('/cached', {
        routeId: '/cached',
        headers: { 'if-none-match': '"example-etag"' },
      }),
      resolve: async () => new Response(body, { status: 200, headers: { etag: '"example-etag"' } }),
    });
    expect(response.status).toBe(200);
    await sleep(10);
    expect(bodyCancelled).toBe(true);
    await guard.flush();
    const duration = durationMetrics();
    expect(duration).toHaveLength(1);
    expect(duration[0]?.count).toBe(1);
    expect(duration[0]?.attributes['http.response.status_code']).toBe(304);
    expect(duration[0]?.attributes['error.type']).toBeUndefined();
    expect(activeMetrics()[activeMetrics().length - 1]?.value).toBe(0);
  });

  it('weak etag validator also anticipates the 304', async () => {
    const guard = await initWithUpstream();
    const response = await handle({
      event: makeEvent('/cached', {
        routeId: '/cached',
        headers: { 'if-none-match': 'W/"example-etag"' },
      }),
      resolve: async () =>
        new Response('cached page', { status: 200, headers: { etag: '"example-etag"' } }),
    });
    expect(response.status).toBe(200);
    await guard.flush();
    expect(durationMetrics()[0]?.attributes['http.response.status_code']).toBe(304);
  });

  it('discarded body completes via the finalization backstop exactly once', async () => {
    let held: (() => void) | undefined;
    let unregistered = false;
    const registry = {
      register: (_target: object, callback: () => void) => {
        held = callback;
      },
      unregister: () => {
        unregistered = true;
      },
    };
    let sourceCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('chunk'));
      },
      cancel() {
        sourceCancelled = true;
      },
    });
    const outcomes: string[] = [];
    const observed = observeResponse(
      new Response(body, { status: 302, headers: { location: '/elsewhere' } }),
      undefined,
      (outcome) => outcomes.push(`${outcome.kind}:${outcome.status}`),
      registry,
    );
    expect(observed.streaming).toBe(true);
    // Simulate GC of the discarded wrapper (the data-request
    // redirect conversion shape: body dropped unread).
    held?.();
    await sleep(10);
    expect(outcomes).toEqual(['discarded:302']);
    expect(sourceCancelled).toBe(true);
    expect(unregistered).toBe(true);
    held?.();
    expect(outcomes).toEqual(['discarded:302']);
  });
});

describe('sveltekit/traceparent-transform', () => {
  it('always returns html, never undefined, and strips duplicate metas', () => {
    const transform = traceparentTransform(
      '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
    );
    // No landmark yet: chunk returned unchanged, not undefined
    // (sequence composition coalesces undefined to '').
    expect(transform({ html: '<p>early</p>', done: false })).toBe('<p>early</p>');
    const injected = transform({
      html:
        '<html><head><meta name="spectro-traceparent" content="stale">' +
        '<meta content="stale-2" name="spectro-traceparent"></head><body>x</body></html>',
      done: false,
    });
    expect(injected.split('spectro-traceparent')).toHaveLength(2);
    expect(injected).toContain('content="00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-');
    expect(injected).not.toContain('stale');
    // Later chunks: duplicates stripped, no second injection.
    const later = transform({
      html: '<meta name="spectro-traceparent" content="stale-3"><p>late</p>',
      done: true,
    });
    expect(later).toBe('<p>late</p>');
  });
});
