/**
 * spectro relay entry: a runtime-agnostic `Request -> Response`
 * handler that forwards browser telemetry to an upstream OTLP
 * endpoint, holding the upstream credentials server-side.
 *
 * Phase 2 status: the public types are in place;
 * `createRelayHandler()` lands in Phase 2 and currently throws a
 * clear not-yet-implemented error rather than faking forwarding.
 */
import { notYetImplemented } from '../core/lifecycle.js';
import type { Diagnostics } from '../types.js';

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

/** Create the standalone relay handler. */
export function createRelayHandler(_options: RelayOptions): RelayHandler {
  throw notYetImplemented('createRelayHandler()', 'Phase 2');
}
