import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRelayHandler } from '../../src/relay/index.js';
import {
  FakeUpstream,
  gzipBytes,
  logsPayload,
  makeHandler,
  relayRequest,
  TRUSTED_ORIGIN,
  tracesPayload,
  UPSTREAM,
} from './helpers.js';

/**
 * relay/decision-table (spec sections 8.4-8.5, 12.2 case 4): every
 * terminal outcome, its status, and its diagnostics counter; staged
 * abuse limits in order; wire/decompressed caps; upstream mapping.
 */
describe('relay/decision-table', () => {
  let upstream: FakeUpstream;

  beforeEach(() => {
    upstream = new FakeUpstream();
    upstream.install();
    // Fail-closed / auth-wins creation warnings are asserted in
    // their own test; keep the rest of the suite quiet.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('method and path: 405, metrics 404, unknown 404', async () => {
    const handler = makeHandler();
    const get = await handler(relayRequest('traces', tracesPayload(), { method: 'GET' }));
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');

    const metrics = await handler(
      new Request('https://example.com/__spectro/v1/metrics', {
        method: 'POST',
        headers: {
          origin: TRUSTED_ORIGIN,
          'content-type': 'application/json',
          'x-spectro-client': '1',
        },
        body: '{}',
      }),
    );
    expect(metrics.status).toBe(404);

    const unknown = await handler(
      new Request('https://example.com/__spectro/v1/traces/extra', {
        method: 'POST',
        headers: {
          origin: TRUSTED_ORIGIN,
          'content-type': 'application/json',
          'x-spectro-client': '1',
        },
        body: '{}',
      }),
    );
    expect(unknown.status).toBe(404);
    expect(upstream.requests).toHaveLength(0);
    const diagnostics = handler.diagnostics();
    expect(diagnostics.relayRequests).toBe(3);
    expect(diagnostics.relayRejected).toBe(3);
    expect(diagnostics.relayRateLimited).toBe(0);
  });

  it('content checks: protobuf 415, encoding 415, missing client header 400', async () => {
    const handler = makeHandler();
    const protobuf = await handler(
      relayRequest('traces', tracesPayload(), {
        headers: { 'content-type': 'application/x-protobuf' },
      }),
    );
    expect(protobuf.status).toBe(415);

    const encoding = await handler(
      relayRequest('traces', tracesPayload(), {
        headers: { 'content-encoding': 'br' },
      }),
    );
    expect(encoding.status).toBe(415);

    const noHeader = await handler(
      relayRequest('traces', tracesPayload(), { omitHeaders: ['x-spectro-client'] }),
    );
    expect(noHeader.status).toBe(400);
    expect(await noHeader.json()).toEqual({ error: 'missing_client_header' });

    const wrongHeader = await handler(
      relayRequest('traces', tracesPayload(), { headers: { 'x-spectro-client': '2' } }),
    );
    expect(wrongHeader.status).toBe(400);
    expect(upstream.requests).toHaveLength(0);
    expect(handler.diagnostics().relayRejected).toBe(4);
  });

  it('beacon flushes are exempt from the client header only', async () => {
    const handler = makeHandler();
    const beacon = await handler(
      relayRequest('logs', logsPayload(), {
        omitHeaders: ['x-spectro-client'],
        headers: { 'sec-fetch-mode': 'no-cors' },
      }),
    );
    expect(beacon.status).toBe(202);

    const markedBeacon = await handler(
      relayRequest('logs', logsPayload(), {
        omitHeaders: ['x-spectro-client'],
        path: '?spectro-beacon=1',
      }),
    );
    expect(markedBeacon.status).toBe(202);
    expect(upstream.requests).toHaveLength(2);
  });

  it('fail-closed: no auth and not anonymous is 403; auth wins over anonymous', async () => {
    const closed = makeHandler({ allowAnonymous: false });
    const rejected = await closed(relayRequest('traces', tracesPayload()));
    expect(rejected.status).toBe(403);
    expect(upstream.requests).toHaveLength(0);

    const both = makeHandler({
      allowAnonymous: true,
      auth: async () => false,
    });
    expect((await both(relayRequest('traces', tracesPayload()))).status).toBe(401);
    expect(upstream.requests).toHaveLength(0);
  });

  it('auth outcomes: false 401, timeout 503, throw 500, malformed 500', async () => {
    const denied = makeHandler({ allowAnonymous: false, auth: async () => false });
    expect((await denied(relayRequest('traces', tracesPayload()))).status).toBe(401);

    const slow = makeHandler({
      allowAnonymous: false,
      limits: { authTimeoutMs: 20 },
      auth: () => new Promise<boolean>(() => undefined),
    });
    expect((await slow(relayRequest('traces', tracesPayload()))).status).toBe(503);

    const throwing = makeHandler({
      allowAnonymous: false,
      auth: async () => {
        throw new Error('auth backend down');
      },
    });
    const thrown = await throwing(relayRequest('traces', tracesPayload()));
    expect(thrown.status).toBe(500);
    expect(await thrown.text()).not.toContain('auth backend down');

    const malformed = makeHandler({
      allowAnonymous: false,
      // Deliberately wrong runtime shape, as untyped JS could send.
      auth: (async () => 'yes') as never,
    });
    expect((await malformed(relayRequest('traces', tracesPayload()))).status).toBe(500);
    expect(upstream.requests).toHaveLength(0);
  });

  it('pre-auth limit runs before auth and origin; 429 with Retry-After', async () => {
    let authCalls = 0;
    const handler = makeHandler({
      allowAnonymous: false,
      limits: { preAuthPerIpPerMinute: 2, perSubjectPerMinute: 100, perIpPerMinute: 100 },
      auth: async () => {
        authCalls += 1;
        return true;
      },
    });
    // Even origin-rejected requests consume the cheap pre-auth bucket:
    // that is what makes floods cheap to shed.
    for (let index = 0; index < 2; index += 1) {
      const response = await handler(
        relayRequest('traces', tracesPayload(), {
          headers: { origin: 'https://evil.example.com' },
        }),
      );
      expect(response.status).toBe(403);
    }
    const limited = await handler(relayRequest('traces', tracesPayload()));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(authCalls).toBe(0);
    expect(handler.diagnostics().relayRateLimited).toBe(1);
    expect(upstream.requests).toHaveLength(0);
  });

  it('post-auth subject limit; auth failures never burn subject quota', async () => {
    let allowed = false;
    const handler = makeHandler({
      allowAnonymous: false,
      limits: { preAuthPerIpPerMinute: 100, perSubjectPerMinute: 2, perIpPerMinute: 100 },
      auth: async () => (allowed ? { subjectId: 'subject-1' } : false),
    });
    for (let index = 0; index < 5; index += 1) {
      expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(401);
    }
    allowed = true;
    expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(202);
    expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(202);
    const limited = await handler(relayRequest('traces', tracesPayload()));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).not.toBeNull();
    expect(upstream.requests).toHaveLength(2);
  });

  it('post-auth per-IP limit applies across subjects', async () => {
    let subject = 0;
    const handler = makeHandler({
      allowAnonymous: false,
      limits: { preAuthPerIpPerMinute: 100, perSubjectPerMinute: 100, perIpPerMinute: 2 },
      auth: async () => {
        subject += 1;
        return { subjectId: `subject-${subject}` };
      },
    });
    expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(202);
    expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(202);
    expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(429);
  });

  it('rotating payload session ids does not escape the subject bucket', async () => {
    const handler = makeHandler({
      limits: { preAuthPerIpPerMinute: 100, perSubjectPerMinute: 1, perIpPerMinute: 100 },
    });
    const withSession = (sessionId: string) =>
      tracesPayload({
        attributes: [{ key: 'session.id', value: { stringValue: sessionId } }],
      });
    const first = await handler(
      relayRequest('traces', withSession('123e4567-e89b-12d3-a456-426614174000')),
    );
    expect(first.status).toBe(202);
    const second = await handler(
      relayRequest('traces', withSession('123e4567-e89b-12d3-a456-426614174001')),
    );
    expect(second.status).toBe(429);
  });

  it('wire cap: oversized body is 413 before parsing, upstream untouched', async () => {
    const handler = makeHandler({ limits: { maxWireBytes: 1024 } });
    const big = JSON.stringify(tracesPayload({ name: 'x'.repeat(4096) }));
    const response = await handler(relayRequest('traces', big));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'wire_too_large' });
    expect(upstream.requests).toHaveLength(0);
  });

  it('wire cap aborts a streaming body instead of reading it whole', async () => {
    const handler = makeHandler({ limits: { maxWireBytes: 1024 } });
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(512).fill(120));
        if (pulls > 100) {
          controller.close();
        }
      },
    });
    const response = await handler(relayRequest('traces', null, { body: stream }));
    expect(response.status).toBe(413);
    // Aborted shortly past the cap, nowhere near the full stream.
    expect(pulls).toBeLessThan(20);
    expect(upstream.requests).toHaveLength(0);
  });

  it('gzip accepted; zip bomb over decompressed cap is 413', async () => {
    const handler = makeHandler({
      limits: { maxWireBytes: 262_144, maxDecompressedBytes: 8192 },
    });
    const small = await gzipBytes(JSON.stringify(tracesPayload()));
    const accepted = await handler(
      relayRequest('traces', null, {
        body: small,
        headers: { 'content-encoding': 'gzip' },
      }),
    );
    expect(accepted.status).toBe(202);
    expect(upstream.requests).toHaveLength(1);

    // Highly compressible payload: tiny on the wire, huge inflated.
    const bomb = await gzipBytes(JSON.stringify(tracesPayload({ name: 'x'.repeat(200_000) })));
    expect(bomb.byteLength).toBeLessThan(262_144);
    const rejected = await handler(
      relayRequest('traces', null, {
        body: bomb,
        headers: { 'content-encoding': 'gzip' },
      }),
    );
    expect(rejected.status).toBe(413);
    expect(await rejected.json()).toEqual({ error: 'decompressed_too_large' });
    expect(upstream.requests).toHaveLength(1);

    const garbage = await handler(
      relayRequest('traces', null, {
        body: new TextEncoder().encode('not gzip at all'),
        headers: { 'content-encoding': 'gzip' },
      }),
    );
    expect(garbage.status).toBe(400);
  });

  it('upstream mapping: 2xx 202, partial success counted, 429 passthrough, 4xx/5xx 502', async () => {
    const handler = makeHandler();

    upstream.responder = () =>
      new Response(
        JSON.stringify({
          partialSuccess: { rejectedSpans: 3, errorMessage: 'upstream detail' },
        }),
        { status: 200 },
      );
    const partial = await handler(relayRequest('traces', tracesPayload()));
    expect(partial.status).toBe(202);
    expect(await partial.text()).not.toContain('upstream detail');
    expect(handler.diagnostics().relayUpstreamRejectedRecords).toBe(3);
    expect(handler.diagnostics().relayRejected).toBe(0);

    upstream.responder = () =>
      new Response(JSON.stringify({ partialSuccess: { rejectedLogRecords: '2' } }), {
        status: 200,
      });
    expect((await handler(relayRequest('logs', logsPayload()))).status).toBe(202);
    expect(handler.diagnostics().relayUpstreamRejectedRecords).toBe(5);

    upstream.responder = () =>
      new Response('slow down', { status: 429, headers: { 'retry-after': '17' } });
    const limited = await handler(relayRequest('traces', tracesPayload()));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('17');
    expect(await limited.text()).not.toContain('slow down');
    expect(handler.diagnostics().relayRateLimited).toBe(1);

    for (const status of [400, 401, 403, 404, 500, 503, 302]) {
      upstream.responder = () => new Response('upstream body', { status });
      const response = await handler(relayRequest('traces', tracesPayload()));
      expect(response.status, `upstream ${status}`).toBe(502);
      expect(await response.text()).not.toContain('upstream body');
    }
    expect(handler.diagnostics().relayRejected).toBe(7);
    expect(handler.diagnostics().lastExportError).toContain('HTTP');
  });

  it('upstream timeout and network error are 502, counted once each', async () => {
    const handler = makeHandler({ limits: { upstreamTimeoutMs: 20 } });
    upstream.responder = () => new Promise<Response>(() => undefined);
    // The fake ignores the abort signal; race it via a responder that
    // rejects when the handler gives up is not observable here, so
    // use a network-error stub for the deterministic half and check
    // the timeout wiring through the captured signal below.
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
      await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
      throw new Error('unreachable');
    });
    const timedOut = await handler(relayRequest('traces', tracesPayload()));
    expect(timedOut.status).toBe(502);

    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    const network = await handler(relayRequest('traces', tracesPayload()));
    expect(network.status).toBe(502);
    expect(handler.diagnostics().relayRejected).toBe(2);
    expect(handler.diagnostics().relayRequests).toBe(2);
  });

  it('OTEL_SDK_DISABLED is 503 with upstream untouched', async () => {
    vi.stubEnv('OTEL_SDK_DISABLED', 'true');
    const handler = makeHandler();
    const response = await handler(relayRequest('traces', tracesPayload()));
    expect(response.status).toBe(503);
    expect(upstream.requests).toHaveLength(0);
    expect(handler.diagnostics().relayRejected).toBe(1);
  });

  it('config: env endpoint and headers are defaults; missing upstream throws', async () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', UPSTREAM);
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'authorization=Bearer%20env-secret');
    const handler = createRelayHandler({
      serviceName: 'example-service',
      trustedOrigin: TRUSTED_ORIGIN,
      allowAnonymous: true,
      getClientAddress: () => '203.0.113.10',
    });
    expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(202);
    expect(upstream.last.headers.get('authorization')).toBe('Bearer env-secret');

    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', '');
    expect(() =>
      createRelayHandler({
        serviceName: 'example-service',
        trustedOrigin: TRUSTED_ORIGIN,
        allowAnonymous: true,
      }),
    ).toThrow(/upstreamEndpoint/);
  });

  it('config validation rejects bad origins, endpoints, limits, headers', () => {
    const base = {
      upstreamEndpoint: UPSTREAM,
      serviceName: 'example-service',
      trustedOrigin: TRUSTED_ORIGIN,
      allowAnonymous: true,
    };
    expect(() => createRelayHandler({ ...base, trustedOrigin: 'example.com' })).toThrow(
      /trustedOrigin/,
    );
    expect(() =>
      createRelayHandler({ ...base, trustedOrigin: 'https://example.com/path' }),
    ).toThrow(/trustedOrigin/);
    expect(() =>
      createRelayHandler({ ...base, upstreamEndpoint: 'https://user:pass@example.com' }),
    ).toThrow(/upstreamEndpoint/);
    expect(() =>
      createRelayHandler({ ...base, upstreamEndpoint: `${UPSTREAM}/v1/traces` }),
    ).toThrow(/upstreamEndpoint/);
    expect(() => createRelayHandler({ ...base, serviceName: ' ' })).toThrow(/serviceName/);
    expect(() => createRelayHandler({ ...base, limits: { maxWireBytes: 0 } })).toThrow(
      /maxWireBytes/,
    );
    expect(() =>
      createRelayHandler({
        ...base,
        upstreamHeaders: { authorization: 'Bearer x\r\nInjected: y' },
      }),
    ).toThrow(/upstreamHeaders/);
  });

  it('diagnostics counters are monotonic snapshots, not live views', async () => {
    const handler = makeHandler();
    await handler(relayRequest('traces', tracesPayload()));
    const snapshot = handler.diagnostics();
    expect(snapshot.relayRequests).toBe(1);
    expect(snapshot.relayRejected).toBe(0);
    await handler(relayRequest('traces', tracesPayload(), { method: 'GET' }));
    expect(snapshot.relayRequests).toBe(1);
    expect(handler.diagnostics().relayRequests).toBe(2);
    expect(handler.diagnostics().relayRejected).toBe(1);
  });

  it('content-type parameters pass; handler mounts under any prefix', async () => {
    const handler = makeHandler();
    const charset = await handler(
      relayRequest('traces', tracesPayload(), {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }),
    );
    expect(charset.status).toBe(202);

    const mounted = await handler(
      new Request('https://example.com/api/telemetry/v1/logs', {
        method: 'POST',
        headers: {
          origin: TRUSTED_ORIGIN,
          'content-type': 'application/json',
          'x-spectro-client': '1',
        },
        body: JSON.stringify(logsPayload()),
      }),
    );
    expect(mounted.status).toBe(202);
    expect(upstream.last.url).toBe(`${UPSTREAM}/v1/logs`);
  });

  it('fail-closed and auth-wins configurations warn once at creation', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      makeHandler({ allowAnonymous: false });
      makeHandler({ allowAnonymous: true, auth: async () => true });
      const messages = warn.mock.calls.map((call) => String(call[0]));
      expect(messages.some((m) => m.includes('fail-closed'))).toBe(true);
      expect(messages.some((m) => m.includes('auth wins'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('auth returning an empty subject id is an auth error, not anonymous', async () => {
    const handler = makeHandler({
      allowAnonymous: false,
      auth: async () => ({ subjectId: '  ' }),
    });
    expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(500);
    expect(upstream.requests).toHaveLength(0);
  });
});
