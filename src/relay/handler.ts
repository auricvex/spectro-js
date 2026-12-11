/**
 * Relay handler implementation (spec section 8): a
 * runtime-agnostic `Request -> Response` handler that forwards
 * browser telemetry to an upstream OTLP endpoint, holding the
 * upstream credentials server-side. OTLP/JSON only,
 * canonicalized and identity-stamped, same-origin only,
 * fail-closed without auth or explicit anonymous opt-in.
 *
 * The public entry (`./index.ts`) re-exports only
 * `createRelayHandler` with a fixed `trustedOrigin`. The
 * SvelteKit integration imports this module directly for the
 * internal variant: one handler (one set of rate-limiter
 * buckets, one diagnostics store) whose trusted origin and
 * client address are supplied per request, so spoofed-Host
 * origin churn can never reset a client's rate-limit budget by
 * evicting a per-origin handler from a cache.
 */
import { createDiagnosticsStore } from '../core/diagnostics.js';
import type { Diagnostics } from '../types.js';
import { RelaySchemaError } from './attributes.js';
import { gunzipWithCap, jsonDepthExceeds, RelayBodyError, readBodyWithCap } from './body.js';
import { canonicalizePayload, type RelaySignal } from './canonicalize.js';
import { relaySdkDisabled, resolveRelayOptions } from './config.js';
import { forwardToUpstream } from './forward.js';
import { TokenBucketLimiter } from './rate-limit.js';

export type { Diagnostics } from '../types.js';

export interface RelayLimits {
  /** Default 262144 (256 KiB), before decompression. */
  maxWireBytes?: number;
  /** Default 1048576 (1 MiB). */
  maxDecompressedBytes?: number;
  /** Default 1000 spans or log records. */
  maxRecordsPerRequest?: number;
  /** Default 120. */
  preAuthPerIpPerMinute?: number;
  /** Default 60. */
  perSubjectPerMinute?: number;
  /** Default 300 (post-auth stage). */
  perIpPerMinute?: number;
  /** Default 2000. */
  authTimeoutMs?: number;
  /** Default 10000. */
  upstreamTimeoutMs?: number;
}

export interface RelayOptions {
  /**
   * Upstream OTLP/HTTP base URL.
   * Default: OTEL_EXPORTER_OTLP_ENDPOINT.
   */
  upstreamEndpoint?: string;
  /**
   * Upstream headers (credentials).
   * Default: OTEL_EXPORTER_OTLP_HEADERS. Server-side only; never
   * accepted from the client.
   */
  upstreamHeaders?: Record<string, string>;
  /** Identity stamped onto forwarded telemetry. */
  serviceName: string;
  environment?: string;
  release?: string;
  /**
   * Auth callback. Required unless allowAnonymous is true. If both
   * are set, auth wins and anonymous is ignored.
   */
  auth?: (request: Request) => Promise<boolean | { subjectId?: string }>;
  /** Default false: the relay is fail-closed. */
  allowAnonymous?: boolean;
  /**
   * Exact trusted origin, e.g. 'https://example.com'. Required for
   * the standalone handler. Same-origin only.
   */
  trustedOrigin: string;
  /**
   * Trusted client-address source. The relay never parses
   * X-Forwarded-For itself. Default: () => null.
   */
  getClientAddress?: (request: Request) => string | null;
  limits?: RelayLimits;
}

export interface RelayHandler {
  (request: Request): Promise<Response>;
  diagnostics(): Diagnostics;
}

/** Per-request values only the hosting integration can know. */
export interface RelayRequestOverrides {
  /** Exact trusted origin for this request (SvelteKit: event.url.origin). */
  trustedOrigin?: string;
  /** Trusted client address for this request; null = unavailable. */
  clientAddress?: string | null;
}

/** Internal handler: per-request origin/address overrides. */
export interface InternalRelayHandler {
  (request: Request, overrides?: RelayRequestOverrides): Promise<Response>;
  diagnostics(): Diagnostics;
}

/**
 * Internal options: like {@link RelayOptions} but the trusted
 * origin may be supplied per request instead of fixed here.
 */
export interface InternalRelayOptions extends Omit<RelayOptions, 'trustedOrigin'> {
  trustedOrigin?: string;
}

const MAX_JSON_DEPTH = 32;

function errorResponse(
  status: number,
  code: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

/**
 * Signal from the request path. The handler may be mounted under
 * any prefix (the SvelteKit relay path, a `+server.ts` route), so
 * the known signal suffix decides; `v1/metrics` and everything
 * else is unknown. Encoded separators never match the suffix.
 */
function signalFromPath(pathname: string): RelaySignal | undefined {
  if (pathname.endsWith('/v1/traces')) {
    return 'traces';
  }
  if (pathname.endsWith('/v1/logs')) {
    return 'logs';
  }
  return undefined;
}

type AuthOutcome =
  | { kind: 'allowed'; subjectId?: string }
  | { kind: 'denied' }
  | { kind: 'timeout' }
  | { kind: 'error' };

async function runAuth(
  auth: NonNullable<RelayOptions['auth']>,
  request: Request,
  timeoutMs: number,
): Promise<AuthOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      // Deferred call: a synchronously throwing callback is an
      // auth error (500), not a handler crash.
      Promise.resolve().then(() => auth(request)),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
    if (result === 'timeout') {
      return { kind: 'timeout' };
    }
    if (result === true) {
      return { kind: 'allowed' };
    }
    if (result === false) {
      return { kind: 'denied' };
    }
    if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
      const subjectId = result.subjectId;
      if (subjectId === undefined) {
        return { kind: 'allowed' };
      }
      if (
        typeof subjectId === 'string' &&
        subjectId.trim().length > 0 &&
        subjectId.length <= 256 &&
        !/[\r\n\0]/.test(subjectId)
      ) {
        return { kind: 'allowed', subjectId: subjectId.trim() };
      }
      return { kind: 'error' };
    }
    // Any other return shape is a programmer error; fail closed.
    return { kind: 'error' };
  } catch {
    return { kind: 'error' };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Create the standalone relay handler (spec section 8.3). */
export function createRelayHandler(options: RelayOptions): RelayHandler {
  return createRelayHandlerInternal(options);
}

/** Internal variant used by the SvelteKit integration. */
export function createRelayHandlerInternal(options: InternalRelayOptions): InternalRelayHandler {
  const resolved = resolveRelayOptions(options);
  const { limits } = resolved;
  const diagnostics = createDiagnosticsStore();
  const preAuthLimiter = new TokenBucketLimiter(limits.preAuthPerIpPerMinute);
  const subjectLimiter = new TokenBucketLimiter(limits.perSubjectPerMinute);
  const ipLimiter = new TokenBucketLimiter(limits.perIpPerMinute);

  const reject = (status: number, code: string, headers?: Record<string, string>): Response => {
    diagnostics.increment('relayRejected');
    return errorResponse(status, code, headers);
  };
  const rateLimited = (retryAfterSeconds: number, code = 'rate_limited'): Response => {
    diagnostics.increment('relayRateLimited');
    return errorResponse(429, code, { 'retry-after': String(retryAfterSeconds) });
  };

  const handler = async (
    request: Request,
    overrides?: RelayRequestOverrides,
  ): Promise<Response> => {
    diagnostics.increment('relayRequests');

    // Stage 1: method/path.
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return reject(404, 'unknown_signal_path');
    }
    const signal = signalFromPath(url.pathname);
    if (request.method !== 'POST') {
      return reject(405, 'method_not_allowed', { allow: 'POST' });
    }
    if (signal === undefined) {
      return reject(404, 'unknown_signal_path');
    }
    if (relaySdkDisabled()) {
      return reject(503, 'sdk_disabled');
    }

    // Trusted client address: only from the host-supplied source.
    // X-Forwarded-For and friends are never parsed here; without a
    // trusted address every request shares the `unknown` bucket.
    let clientAddress: string | null = null;
    try {
      const provided =
        overrides?.clientAddress !== undefined
          ? overrides.clientAddress
          : resolved.getClientAddress(request);
      if (
        typeof provided === 'string' &&
        provided.trim().length > 0 &&
        provided.trim().length <= 256 &&
        // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are the point
        !/[\u0000-\u001f\u007f]/.test(provided)
      ) {
        clientAddress = provided.trim();
      }
    } catch {
      clientAddress = null;
    }
    const ipKey = clientAddress ?? 'unknown';

    // Stage 2: cheap pre-auth per-IP limit, before auth and before
    // any body work, so floods cost almost nothing.
    const preAuth = preAuthLimiter.tryConsume(ipKey);
    if (!preAuth.allowed) {
      return rateLimited(preAuth.retryAfterSeconds);
    }

    // Stage 3: origin validation, the CSRF control. Required and
    // exact (scheme + host + port) in every mode; no CORS.
    if (request.headers.get('origin') !== (overrides?.trustedOrigin ?? resolved.trustedOrigin)) {
      return reject(403, 'origin_rejected');
    }

    // Stage 4: content checks. OTLP/JSON only; protobuf is a 415,
    // never a pass-through.
    const contentType = request.headers.get('content-type');
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json') {
      return reject(415, 'unsupported_media_type');
    }
    const contentEncoding = request.headers.get('content-encoding')?.trim().toLowerCase();
    if (
      contentEncoding !== undefined &&
      contentEncoding !== '' &&
      contentEncoding !== 'identity' &&
      contentEncoding !== 'gzip'
    ) {
      return reject(415, 'unsupported_content_encoding');
    }
    const clientHeader = request.headers.get('x-spectro-client');
    if (clientHeader !== null && clientHeader !== '1') {
      return reject(400, 'missing_client_header');
    }
    if (clientHeader === null) {
      // sendBeacon cannot set custom headers and is exempt from
      // this header only; origin validation above is the actual
      // CSRF control. A beacon is recognised by its fetch-metadata
      // mode or an explicit query marker the client adds to the
      // beacon URL, since the header itself cannot be sent.
      const isBeacon =
        request.headers.get('sec-fetch-mode') === 'no-cors' ||
        url.searchParams.get('spectro-beacon') === '1';
      if (!isBeacon) {
        return reject(400, 'missing_client_header');
      }
    }

    // Stage 5: auth, fail-closed. Auth wins over anonymous.
    let subjectId: string | undefined;
    if (resolved.auth !== undefined) {
      const outcome = await runAuth(resolved.auth, request, limits.authTimeoutMs);
      if (outcome.kind === 'denied') {
        return reject(401, 'unauthenticated');
      }
      if (outcome.kind === 'timeout') {
        return reject(503, 'auth_timeout');
      }
      if (outcome.kind === 'error') {
        return reject(500, 'auth_error');
      }
      subjectId = outcome.subjectId;
    } else if (!resolved.allowAnonymous) {
      return reject(403, 'relay_auth_not_configured');
    }

    // Stage 6: post-auth limits. Primary keys are the auth subject
    // (or client address when anonymous / subjectless) and the
    // client address; payload session ids are untrusted and are
    // never a primary key. Auth failures above consumed nothing.
    const subjectKey = subjectId ?? ipKey;
    const postAuth = TokenBucketLimiter.tryConsumeAll([
      { limiter: subjectLimiter, key: subjectKey },
      { limiter: ipLimiter, key: ipKey },
    ]);
    if (!postAuth.allowed) {
      return rateLimited(postAuth.retryAfterSeconds);
    }

    // Stages 7-8: streaming wire cap, then decompressed cap.
    let payloadBytes: Uint8Array;
    try {
      const wireBytes = await readBodyWithCap(request, limits.maxWireBytes);
      payloadBytes =
        contentEncoding === 'gzip'
          ? await gunzipWithCap(wireBytes, limits.maxDecompressedBytes)
          : wireBytes;
      if (contentEncoding !== 'gzip' && payloadBytes.byteLength > limits.maxDecompressedBytes) {
        // A custom wire cap above the decompressed cap must not
        // smuggle an over-cap identity body into the parser.
        return reject(413, 'decompressed_too_large');
      }
    } catch (error) {
      if (error instanceof RelayBodyError) {
        if (error.code === 'wire_too_large') {
          return reject(413, 'wire_too_large');
        }
        if (error.code === 'decompressed_too_large') {
          return reject(413, 'decompressed_too_large');
        }
        if (error.code === 'invalid_gzip') {
          return reject(400, 'invalid_gzip');
        }
      }
      return reject(400, 'body_read_failed');
    }

    // Stage 9: parse, schema-validate, canonicalize.
    let canonicalBody: string;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes);
      if (jsonDepthExceeds(text, MAX_JSON_DEPTH)) {
        return reject(400, 'schema_violation');
      }
      const parsed: unknown = JSON.parse(text);
      canonicalBody = canonicalizePayload(signal, parsed, {
        identity: {
          serviceName: resolved.serviceName,
          ...(resolved.environment !== undefined ? { environment: resolved.environment } : {}),
          ...(resolved.release !== undefined ? { release: resolved.release } : {}),
          ...(subjectId !== undefined ? { subjectId } : {}),
        },
        maxRecords: limits.maxRecordsPerRequest,
        diagnostics,
      });
    } catch (error) {
      if (error instanceof RelaySchemaError) {
        if (error.code === 'record_cap_exceeded') {
          return reject(413, 'record_cap_exceeded');
        }
        return reject(400, error.code);
      }
      return reject(400, 'invalid_json');
    }

    // Stage 10: forward the canonical re-encode, never the original.
    try {
      const upstream = await forwardToUpstream({
        upstreamEndpoint: resolved.upstreamEndpoint,
        upstreamHeaders: resolved.upstreamHeaders,
        signal,
        canonicalBody,
        timeoutMs: limits.upstreamTimeoutMs,
        clientSignal: request.signal,
      });
      if (upstream.status >= 200 && upstream.status < 300) {
        if (upstream.rejectedRecords > 0) {
          diagnostics.increment(
            'relayUpstreamRejectedRecords',
            Math.min(upstream.rejectedRecords, limits.maxRecordsPerRequest),
          );
        }
        diagnostics.clearLastExportError();
        return new Response(null, {
          status: 202,
          headers: { 'cache-control': 'no-store' },
        });
      }
      diagnostics.setLastExportError(new Error('UpstreamError'), upstream.status);
      if (upstream.status === 429) {
        diagnostics.increment('relayRateLimited');
        return errorResponse(
          429,
          'upstream_rate_limited',
          upstream.retryAfter !== undefined
            ? { 'retry-after': upstream.retryAfter }
            : { 'retry-after': '60' },
        );
      }
      return reject(502, 'upstream_rejected');
    } catch (error) {
      diagnostics.setLastExportError(error);
      return reject(502, 'upstream_unavailable');
    }
  };

  const relayHandler = Object.assign(handler, {
    diagnostics: (): Diagnostics => diagnostics.snapshot(),
  });
  return relayHandler;
}
