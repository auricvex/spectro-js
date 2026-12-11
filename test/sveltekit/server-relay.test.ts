import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { init, type NodeConfig } from '../../src/node/index.js';
import { handle, type SpectroRequestEvent } from '../../src/sveltekit/index.js';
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

function logsPayload(): string {
  return JSON.stringify({
    resourceLogs: [
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: 'forged-service' } }],
        },
        scopeLogs: [
          {
            scope: { name: 'client-scope' },
            logRecords: [
              {
                timeUnixNano: '1700000000000000000',
                severityNumber: 9,
                severityText: 'INFO',
                body: { stringValue: 'hello' },
                attributes: [{ key: 'event.name', value: { stringValue: 'navigation' } }],
              },
            ],
          },
        ],
      },
    ],
  });
}

function relayEvent(
  path: string,
  options: {
    origin?: string;
    headers?: Record<string, string>;
    body?: string;
    method?: string;
    clientAddress?: string;
    routeId?: string | null;
    root?: SpectroRequestEvent['tracing'] extends { root?: infer R } | null | undefined ? R : never;
  } = {},
): SpectroRequestEvent {
  const origin = options.origin ?? 'https://example.com';
  const url = new URL(path, origin);
  const method = options.method ?? 'POST';
  return {
    request: new Request(url, {
      method,
      headers: {
        origin,
        'content-type': 'application/json',
        'x-spectro-client': '1',
        ...options.headers,
      },
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: options.body ?? logsPayload() }),
    }),
    url,
    route: { id: options.routeId === undefined ? null : options.routeId },
    getClientAddress: () => options.clientAddress ?? '203.0.113.10',
    ...(options.root !== undefined ? { tracing: { root: options.root } } : {}),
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

describe('sveltekit/base-path', () => {
  it('case 6: relay interception under a configured base path works', async () => {
    const guard = await initWithUpstream({
      sveltekit: { basePath: '/base', allowAnonymousRelay: true },
    });
    let appCalls = 0;
    const response = await handle({
      event: relayEvent('/base/__spectro/v1/logs'),
      resolve: async () => {
        appCalls += 1;
        return new Response('app route');
      },
    });
    expect(response.status).toBe(202);
    expect(appCalls).toBe(0);
    const events = upstream?.captured().events ?? [];
    expect(events).toHaveLength(1);
    expect(events[0]?.eventName).toBe('navigation');
    // Identity is stamped from server config, never the client.
    expect(events[0]?.resourceAttributes['service.name']).toBe('example-service');
    expect(guard.diagnostics().relayRequests).toBe(1);
    // Without the base, the same path is application traffic.
    const appResponse = await handle({
      event: relayEvent('/__spectro/v1/logs'),
      resolve: async () => {
        appCalls += 1;
        return new Response('app route');
      },
    });
    expect(appResponse.status).toBe(200);
    expect(appCalls).toBe(1);
    await appResponse.text();
  });

  it('base mismatch warns once naming the suggested basePath', async () => {
    await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    for (let index = 0; index < 2; index += 1) {
      const response = await handle({
        event: relayEvent('/appbase/__spectro/v1/logs'),
        resolve: async () => new Response('not found', { status: 404 }),
      });
      expect(response.status).toBe(404);
      await response.text();
    }
    const warnings = stderr.filter((line) => line.includes('basePath'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("'/appbase'");
  });

  it('custom relayPath intercepts there and not at the default', async () => {
    await initWithUpstream({
      sveltekit: { relayPath: '/telemetry', allowAnonymousRelay: true },
    });
    const intercepted = await handle({
      event: relayEvent('/telemetry/v1/logs'),
      resolve: async () => new Response('app route'),
    });
    expect(intercepted.status).toBe(202);
    let appCalls = 0;
    const app = await handle({
      event: relayEvent('/__spectro/v1/logs'),
      resolve: async () => {
        appCalls += 1;
        return new Response('app route');
      },
    });
    expect(app.status).toBe(200);
    expect(appCalls).toBe(1);
    await app.text();
  });
});

describe('sveltekit/route-shadowing', () => {
  it('interception wins over an application route; exact paths only', async () => {
    await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    let appCalls = 0;
    const resolve = async (): Promise<Response> => {
      appCalls += 1;
      return new Response('app route');
    };
    const shadowed = await handle({
      event: relayEvent('/__spectro/v1/logs', { routeId: '/__spectro/v1/logs' }),
      resolve,
    });
    expect(shadowed.status).toBe(202);
    expect(appCalls).toBe(0);
    // Trailing slash and the metrics signal are not intercepted.
    const trailing = await handle({ event: relayEvent('/__spectro/v1/logs/'), resolve });
    expect(trailing.status).toBe(200);
    await trailing.text();
    const metrics = await handle({
      event: relayEvent('/__spectro/v1/metrics'),
      resolve: async () => new Response('not found', { status: 404 }),
    });
    expect(metrics.status).toBe(404);
    await metrics.text();
    // A non-POST on the exact relay path is the relay's 405,
    // not the application route.
    const get = await handle({
      event: relayEvent('/__spectro/v1/logs', { method: 'GET', routeId: '/__spectro/v1/logs' }),
      resolve,
    });
    expect(get.status).toBe(405);
    expect(appCalls).toBe(1);
  });

  it('fail-closed without relayAuth or allowAnonymousRelay', async () => {
    const guard = await initWithUpstream();
    const response = await handle({
      event: relayEvent('/__spectro/v1/logs'),
      resolve: async () => new Response('app route'),
    });
    expect(response.status).toBe(403);
    expect(upstream?.requests).toHaveLength(0);
    expect(guard.diagnostics().relayRejected).toBe(1);
  });
});

describe('sveltekit/relay-per-origin-cache', () => {
  it('limiter and diagnostics state survive per origin; origins are separate', async () => {
    const guard = await initWithUpstream({
      sveltekit: {
        allowAnonymousRelay: true,
        relayLimits: {
          preAuthPerIpPerMinute: 100,
          perSubjectPerMinute: 1,
          perIpPerMinute: 100,
        },
      },
    });
    const resolve = async (): Promise<Response> => new Response('app route');
    const first = await handle({ event: relayEvent('/__spectro/v1/logs'), resolve });
    expect(first.status).toBe(202);
    // Same origin, same subject bucket: the cached handler's
    // limiter remembers the first request.
    const second = await handle({ event: relayEvent('/__spectro/v1/logs'), resolve });
    expect(second.status).toBe(429);
    // A different origin gets its own handler and buckets.
    const other = await handle({
      event: relayEvent('/__spectro/v1/logs', { origin: 'https://other.example.com' }),
      resolve,
    });
    expect(other.status).toBe(202);
    const diagnostics = guard.diagnostics();
    expect(diagnostics.relayRequests).toBe(3);
    expect(diagnostics.relayRateLimited).toBe(1);
    // Relay traffic produces no RED metrics.
    await guard.flush();
    const duration = (upstream?.captured().metrics ?? []).filter(
      (metric) => metric.name === 'http.server.request.duration',
    );
    expect(duration).toHaveLength(0);
  });

  it('trusted getClientAddress keys the pre-auth limit, forwarded headers do not', async () => {
    await initWithUpstream({
      sveltekit: {
        allowAnonymousRelay: true,
        relayLimits: {
          preAuthPerIpPerMinute: 1,
          perSubjectPerMinute: 100,
          perIpPerMinute: 100,
        },
      },
    });
    const resolve = async (): Promise<Response> => new Response('app route');
    const spoofed = { 'x-forwarded-for': '198.51.100.99' };
    const first = await handle({
      event: relayEvent('/__spectro/v1/logs', { headers: spoofed, clientAddress: '203.0.113.1' }),
      resolve,
    });
    expect(first.status).toBe(202);
    // Same spoofed forwarded header, different trusted address:
    // a different bucket, so still allowed.
    const second = await handle({
      event: relayEvent('/__spectro/v1/logs', { headers: spoofed, clientAddress: '203.0.113.2' }),
      resolve,
    });
    expect(second.status).toBe(202);
    // Same trusted address again: pre-auth bucket is empty.
    const third = await handle({
      event: relayEvent('/__spectro/v1/logs', {
        headers: { 'x-forwarded-for': '198.51.100.1' },
        clientAddress: '203.0.113.1',
      }),
      resolve,
    });
    expect(third.status).toBe(429);
  });
});

describe('sveltekit/relay-auth-and-upstream', () => {
  it('relayAuth gates, stamps subject, upstream headers from env only', async () => {
    process.env['OTEL_EXPORTER_OTLP_HEADERS'] = 'x-api-key=upstream-secret';
    const guard = await initWithUpstream({
      sveltekit: {
        relayAuth: async (request) =>
          request.headers.get('x-session') === 'valid-session' ? { subjectId: 'user-1' } : false,
      },
    });
    const resolve = async (): Promise<Response> => new Response('app route');
    const denied = await handle({
      event: relayEvent('/__spectro/v1/logs', {
        headers: { authorization: 'Bearer client-secret', cookie: 'session=client' },
      }),
      resolve,
    });
    expect(denied.status).toBe(401);
    expect(upstream?.requests).toHaveLength(0);
    const allowed = await handle({
      event: relayEvent('/__spectro/v1/logs', {
        headers: {
          'x-session': 'valid-session',
          authorization: 'Bearer client-secret',
          cookie: 'session=client',
        },
      }),
      resolve,
    });
    expect(allowed.status).toBe(202);
    const forwarded = upstream?.requests[0];
    expect(forwarded?.signal).toBe('logs');
    // Upstream credential present (captured redacted), client
    // credentials never forwarded.
    expect(forwarded?.headers['x-api-key']).toBe('[REDACTED]');
    expect(forwarded?.headers['authorization']).toBeUndefined();
    expect(forwarded?.headers['cookie']).toBeUndefined();
    const events = upstream?.captured().events ?? [];
    expect(events[0]?.resourceAttributes['spectro.relay.subject_id']).toBe('user-1');
    expect(guard.diagnostics().relayRequests).toBe(2);
    expect(guard.diagnostics().relayRejected).toBe(1);
  });

  it('native relay spans are dropped by sampler/processor, no error log', async () => {
    const guard = await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    const tracer = guard.otel.tracer();
    const root = tracer.startSpan('POST /__spectro/v1/logs', {
      kind: SpanKind.SERVER,
      attributes: { 'http.route': '/__spectro/v1/logs', 'http.request.method': 'POST' },
    });
    // The sampler sampled the relay root out.
    expect(root.spanContext().traceFlags & 1).toBe(0);
    const sequenced = tracer.startSpan(
      'sveltekit.handle.sequenced.0',
      {},
      trace.setSpan(context.active(), root),
    );
    const response = await context.with(trace.setSpan(context.active(), sequenced), () =>
      handle({
        event: relayEvent('/__spectro/v1/logs', { root }),
        resolve: async () => new Response('app route'),
      }),
    );
    expect(response.status).toBe(202);
    root.setStatus({ code: SpanStatusCode.ERROR, message: 'relay rejected' });
    sequenced.end();
    root.end();
    await guard.flush();
    const captured = upstream?.captured();
    expect(captured?.spans).toHaveLength(0);
    // No error log for the relay root span; the only log records
    // are the forwarded browser event.
    expect((captured?.logs ?? []).filter((log) => log.level === 'error')).toHaveLength(0);
    expect(captured?.events).toHaveLength(1);
    expect(guard.diagnostics().spansSampledOut).toBeGreaterThanOrEqual(2);
  });

  it('relay-prefix lookalike routes are application traffic', async () => {
    const guard = await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    const root = guard.otel.tracer().startSpan('GET /__spectro-admin', {
      kind: SpanKind.SERVER,
      attributes: { 'http.route': '/__spectro-admin' },
    });
    expect(root.spanContext().traceFlags & 1).toBe(1);
    root.end();
    await guard.flush();
    expect(upstream?.captured().spans.map((span) => span.name)).toContain('GET /__spectro-admin');
  });
});

describe('sveltekit/relay-cache-bounds-and-failures', () => {
  it('cache is LRU-bounded: the 17th origin evicts the first', async () => {
    await initWithUpstream({
      sveltekit: {
        allowAnonymousRelay: true,
        relayLimits: {
          preAuthPerIpPerMinute: 1000,
          perSubjectPerMinute: 1,
          perIpPerMinute: 1000,
        },
      },
    });
    const resolve = async (): Promise<Response> => new Response('app route');
    for (let index = 0; index < 17; index += 1) {
      const response = await handle({
        event: relayEvent('/__spectro/v1/logs', {
          origin: `https://host-${index}.example.com`,
        }),
        resolve,
      });
      expect(response.status).toBe(202);
    }
    // host-0 was evicted, so its limiter bucket is fresh again
    // instead of answering 429 from the retained handler.
    const again = await handle({
      event: relayEvent('/__spectro/v1/logs', { origin: 'https://host-0.example.com' }),
      resolve,
    });
    expect(again.status).toBe(202);
    // The most recent origin is still cached and limited.
    const recent = await handle({
      event: relayEvent('/__spectro/v1/logs', { origin: 'https://host-16.example.com' }),
      resolve,
    });
    expect(recent.status).toBe(429);
  });

  it('concurrent relay requests merge diagnostics exactly once each', async () => {
    const guard = await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    const resolve = async (): Promise<Response> => new Response('app route');
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => handle({ event: relayEvent('/__spectro/v1/logs'), resolve })),
    );
    expect(responses.map((response) => response.status)).toEqual([202, 202, 202, 202, 202]);
    expect(guard.diagnostics().relayRequests).toBe(5);
    expect(guard.diagnostics().relayRejected).toBe(0);
  });

  it('upstream failure surfaces in guard diagnostics and clears on success', async () => {
    const guard = await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    const resolve = async (): Promise<Response> => new Response('app route');
    upstream?.setResponse({ status: 503 });
    const failed = await handle({ event: relayEvent('/__spectro/v1/logs'), resolve });
    expect(failed.status).toBe(502);
    expect(guard.diagnostics().lastExportError).toBe('Error HTTP 503');
    expect(guard.diagnostics().relayRejected).toBe(1);
    upstream?.setResponse(undefined);
    const ok = await handle({ event: relayEvent('/__spectro/v1/logs'), resolve });
    expect(ok.status).toBe(202);
    expect(guard.diagnostics().lastExportError).toBeUndefined();
  });

  it('invalid relayLimits fail the relay closed with 503, app unaffected', async () => {
    const guard = await initWithUpstream({
      sveltekit: { allowAnonymousRelay: true, relayLimits: { maxWireBytes: 0 } },
    });
    const relay = await handle({
      event: relayEvent('/__spectro/v1/logs'),
      resolve: async () => new Response('app route'),
    });
    expect(relay.status).toBe(503);
    expect(stderr.join('')).toContain('relay handler could not be created');
    const app = await handle({
      event: {
        request: new Request('https://example.com/'),
        url: new URL('https://example.com/'),
        route: { id: '/' },
        getClientAddress: () => '203.0.113.10',
      },
      resolve: async () => new Response('ok'),
    });
    expect(await app.text()).toBe('ok');
    expect(guard.diagnostics().relayRejected).toBe(1);
  });

  it('per-signal endpoint with a custom path: that signal 503s, the other relays', async () => {
    upstream = await startFakeUpstream();
    process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] = `${upstream.url}/v1/traces`;
    process.env['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'] = `${upstream.url}/custom-logs`;
    const guard = init({
      serviceName: 'example-service',
      consoleLogs: false,
      shutdownSignals: false,
      runtimeMetrics: false,
      sveltekit: { allowAnonymousRelay: true },
    });
    const resolve = async (): Promise<Response> => new Response('app route');
    const logs = await handle({ event: relayEvent('/__spectro/v1/logs'), resolve });
    expect(logs.status).toBe(503);
    expect(stderr.join('')).toContain('does not end in /v1/logs');
    const traces = await handle({
      event: relayEvent('/__spectro/v1/traces', {
        body: JSON.stringify({ resourceSpans: [] }),
      }),
      resolve,
    });
    expect(traces.status).toBe(202);
    expect(guard.diagnostics().relayRequests).toBe(2);
  });

  it('origin mismatch and a throwing getClientAddress are handled', async () => {
    await initWithUpstream({ sveltekit: { allowAnonymousRelay: true } });
    const resolve = async (): Promise<Response> => new Response('app route');
    const mismatched = await handle({
      event: relayEvent('/__spectro/v1/logs', {
        headers: { origin: 'https://attacker.example.com' },
      }),
      resolve,
    });
    expect(mismatched.status).toBe(403);
    const event = relayEvent('/__spectro/v1/logs');
    event.getClientAddress = () => {
      throw new Error('adapter has no address');
    };
    const ok = await handle({ event, resolve });
    expect(ok.status).toBe(202);
  });
});
