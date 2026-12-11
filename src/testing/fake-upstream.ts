import { createServer, type IncomingMessage, type Server } from 'node:http';
import { gunzipSync } from 'node:zlib';

import type { CapturedTelemetry } from './captured.js';
import { emptyCapturedTelemetry, registerCapturedProvider } from './captured.js';
import { decodeOtlpPayload } from './otlp.js';

/**
 * A fake OTLP upstream for tests: a local HTTP server that accepts
 * OTLP/HTTP JSON at `…/v1/traces`, `…/v1/logs`, and `…/v1/metrics`
 * (any path prefix, so an endpoint configured with a prefix works),
 * decodes what arrived, and lets tests assert on it.
 *
 * This is deliberately black-box: point `init({ endpoint: upstream.url })`
 * at it and assertions cover sampling, redaction, batching, and the
 * wire format together. It depends on no spectro internals, so it
 * works the same against any OTLP/JSON exporter.
 *
 * Node.js only. Test-only: production code must not import
 * `@auricvex/spectro/testing`.
 */

export type FakeUpstreamSignal = 'traces' | 'logs' | 'metrics' | 'unknown';

export interface CapturedRequest {
  method: string;
  path: string;
  signal: FakeUpstreamSignal;
  /**
   * Request headers with credential-bearing values replaced by
   * `[REDACTED]`, so captured requests are safe to print in failures.
   */
  headers: Record<string, string>;
  /** Wire body size in bytes (before gzip decompression). */
  bodyBytes: number;
  receivedAt: Date;
  /** Why the body could not be decoded, when it could not. */
  parseError?: string;
}

export interface FakeUpstreamResponse {
  status: number;
  body?: string;
  headers?: Record<string, string>;
}

export interface FakeUpstreamOptions {
  /** Port to listen on. Default 0 (an ephemeral port). */
  port?: number;
  /** Host to bind. Default `127.0.0.1`. */
  host?: string;
  /** Response for OTLP requests. Default `200` with an empty JSON body. */
  response?: FakeUpstreamResponse;
  /** Called after each request is recorded (and decoded, if possible). */
  onRequest?: (request: CapturedRequest, captured: CapturedTelemetry) => void;
  /** Maximum accepted wire body size. Default 16 MiB; larger gets `413`. */
  maxBodyBytes?: number;
}

export interface WaitForOptions {
  /** Default 5000. */
  timeoutMs?: number;
  /** Poll interval. Default 10. */
  intervalMs?: number;
  /** What is being waited for, named in the timeout error. */
  description?: string;
}

export interface FakeUpstream {
  /** Base URL to pass as the OTLP endpoint, e.g. `http://127.0.0.1:4318`. */
  readonly url: string;
  readonly port: number;
  readonly closed: boolean;
  /** Snapshot copies: mutating them does not affect the upstream. */
  readonly requests: CapturedRequest[];
  readonly spans: CapturedTelemetry['spans'];
  readonly logs: CapturedTelemetry['logs'];
  readonly metrics: CapturedTelemetry['metrics'];
  readonly events: CapturedTelemetry['events'];
  captured(): CapturedTelemetry;
  /** Drop all captured requests and records; the server keeps running. */
  clear(): void;
  /**
   * Change the response given to subsequent OTLP requests, e.g.
   * `setResponse({ status: 503 })` to exercise export-failure paths.
   * Pass `undefined` to restore the default `200`.
   */
  setResponse(response: FakeUpstreamResponse | undefined): void;
  /**
   * Resolve with the captured telemetry once `check` returns true.
   * Rejects after the timeout with the counts captured so far.
   */
  waitFor(
    check: (captured: CapturedTelemetry) => boolean,
    options?: WaitForOptions,
  ): Promise<CapturedTelemetry>;
  /** Stop listening and destroy open connections. Idempotent. */
  close(): Promise<void>;
}

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'api-key',
]);

function sanitizeHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    sanitized[name] = SENSITIVE_HEADERS.has(name.toLowerCase())
      ? '[REDACTED]'
      : Array.isArray(value)
        ? value.join(', ')
        : value;
  }
  return sanitized;
}

function signalForPath(pathname: string): FakeUpstreamSignal {
  if (pathname.endsWith('/v1/traces')) {
    return 'traces';
  }
  if (pathname.endsWith('/v1/logs')) {
    return 'logs';
  }
  if (pathname.endsWith('/v1/metrics')) {
    return 'metrics';
  }
  return 'unknown';
}

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

class FakeUpstreamImpl implements FakeUpstream {
  readonly url: string;
  readonly port: number;
  #closed = false;
  #response: FakeUpstreamResponse | undefined;
  #captured: CapturedTelemetry = emptyCapturedTelemetry();
  #requests: CapturedRequest[] = [];
  readonly #server: Server;
  readonly #options: FakeUpstreamOptions;

  constructor(server: Server, port: number, options: FakeUpstreamOptions) {
    this.#server = server;
    this.port = port;
    this.url = `http://${options.host ?? '127.0.0.1'}:${port}`;
    this.#options = options;
    this.#response = options.response;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get requests(): CapturedRequest[] {
    return [...this.#requests];
  }

  get spans(): CapturedTelemetry['spans'] {
    return [...this.#captured.spans];
  }

  get logs(): CapturedTelemetry['logs'] {
    return [...this.#captured.logs];
  }

  get metrics(): CapturedTelemetry['metrics'] {
    return [...this.#captured.metrics];
  }

  get events(): CapturedTelemetry['events'] {
    return [...this.#captured.events];
  }

  captured(): CapturedTelemetry {
    return {
      spans: [...this.#captured.spans],
      logs: [...this.#captured.logs],
      metrics: [...this.#captured.metrics],
      events: [...this.#captured.events],
    };
  }

  clear(): void {
    this.#captured = emptyCapturedTelemetry();
    this.#requests = [];
  }

  setResponse(response: FakeUpstreamResponse | undefined): void {
    this.#response = response;
  }

  async waitFor(
    check: (captured: CapturedTelemetry) => boolean,
    options: WaitForOptions = {},
  ): Promise<CapturedTelemetry> {
    const timeoutMs = options.timeoutMs ?? 5000;
    const intervalMs = options.intervalMs ?? 10;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const captured = this.captured();
      if (check(captured)) {
        return captured;
      }
      if (Date.now() >= deadline) {
        const what = options.description ?? 'expected telemetry';
        throw new Error(
          `fake upstream timed out after ${timeoutMs}ms waiting for ${what}; ` +
            `captured so far: ${captured.spans.length} span(s), ` +
            `${captured.logs.length} log(s), ${captured.metrics.length} metric(s), ` +
            `${captured.events.length} event(s) across ${this.#requests.length} request(s)`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
  }

  /** Handle one HTTP request. Called by the server listener. */
  async handle(request: IncomingMessage): Promise<FakeUpstreamResponse> {
    const pathname = new URL(request.url ?? '/', this.url).pathname;
    const signal = signalForPath(pathname);
    const maxBodyBytes = this.#options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const chunks: Buffer[] = [];
    let bodyBytes = 0;
    let oversized = false;
    for await (const chunk of request) {
      const buffer = chunk as Buffer;
      bodyBytes += buffer.length;
      if (bodyBytes > maxBodyBytes) {
        oversized = true;
        continue;
      }
      chunks.push(buffer);
    }

    const capturedRequest: CapturedRequest = {
      method: request.method ?? 'GET',
      path: pathname,
      signal,
      headers: sanitizeHeaders(request.headers),
      bodyBytes,
      receivedAt: new Date(),
    };

    let response: FakeUpstreamResponse;
    if (oversized) {
      capturedRequest.parseError = `body exceeded ${maxBodyBytes} bytes`;
      response = { status: 413, body: '{"error":"payload too large"}' };
    } else if (signal === 'unknown' || request.method !== 'POST') {
      response = { status: 404, body: '{"error":"not an OTLP signal path"}' };
    } else {
      response = this.#decode(signal, Buffer.concat(chunks), request, capturedRequest);
    }

    this.#requests.push(capturedRequest);
    try {
      this.#options.onRequest?.(capturedRequest, this.captured());
    } catch {
      // A throwing test callback must not break the exporter under test.
    }
    return response;
  }

  #decode(
    signal: 'traces' | 'logs' | 'metrics',
    body: Buffer,
    request: IncomingMessage,
    capturedRequest: CapturedRequest,
  ): FakeUpstreamResponse {
    const contentType = request.headers['content-type'] ?? '';
    if (contentType.includes('application/x-protobuf')) {
      capturedRequest.parseError =
        'protobuf payloads are not decoded by the fake upstream (spectro exports OTLP/JSON)';
      return { status: 415, body: '{"error":"protobuf not supported by fake upstream"}' };
    }
    try {
      const encoding = request.headers['content-encoding'] ?? '';
      const text = encoding.includes('gzip')
        ? gunzipSync(body).toString('utf8')
        : body.toString('utf8');
      const payload: unknown = text.trim().length === 0 ? {} : JSON.parse(text);
      const decoded = decodeOtlpPayload(signal, payload);
      this.#captured.spans.push(...decoded.spans);
      this.#captured.logs.push(...decoded.logs);
      this.#captured.metrics.push(...decoded.metrics);
      this.#captured.events.push(...decoded.events);
    } catch (error) {
      capturedRequest.parseError =
        error instanceof Error ? error.message : 'undecodable OTLP payload';
      return { status: 400, body: '{"error":"undecodable OTLP/JSON payload"}' };
    }
    return this.#response ?? { status: 200, body: '{}' };
  }
}

/**
 * Start a fake OTLP upstream on an ephemeral localhost port.
 *
 * ```ts
 * const upstream = await startFakeUpstream();
 * const guard = init({ serviceName: 'example-service', endpoint: upstream.url });
 * await traced('example.operation', async () => {});
 * await guard.flush();
 * expectSpan(upstream, 'example.operation');
 * await guard.shutdown();
 * await upstream.close();
 * ```
 */
export async function startFakeUpstream(options: FakeUpstreamOptions = {}): Promise<FakeUpstream> {
  let impl: FakeUpstreamImpl | undefined;
  const server = createServer((request, response) => {
    void (async () => {
      const result =
        impl === undefined
          ? { status: 503, body: '{"error":"starting"}' }
          : await impl.handle(request);
      response.writeHead(result.status, {
        'content-type': 'application/json',
        ...('headers' in result ? result.headers : undefined),
      });
      response.end(result.body ?? '{}');
    })().catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json' });
      }
      response.end('{"error":"fake upstream failure"}');
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('fake upstream did not bind to a TCP port');
  }
  impl = new FakeUpstreamImpl(server, address.port, options);
  registerCapturedProvider(impl);
  return impl;
}
