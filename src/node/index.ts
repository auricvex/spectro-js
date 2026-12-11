/**
 * spectro Node.js entry: server `init()`, guard, logger, `traced()`,
 * and diagnostics.
 *
 * Phase 1 status: the public types and the universal dispatch helpers
 * are in place; `init()` itself lands in the next Phase 1 batch and
 * currently throws a clear not-yet-implemented error rather than
 * faking telemetry collection.
 */
import { notYetImplemented } from '../core/lifecycle.js';
import type { RelayLimits } from '../relay/index.js';
import type { Attributes, Redactor, SamplingConfig, SpectroGuard } from '../types.js';

export { captureException, diagnostics, logger, traced } from '../core/dispatch.js';
export type { RelayLimits } from '../relay/index.js';
export type {
  Attributes,
  AttributeValue,
  Diagnostics,
  Logger,
  LogLevel,
  OtelEscapeHatch,
  Redactor,
  SamplingConfig,
  SamplingRule,
  SpectroGuard,
  TracedOptions,
} from '../types.js';
export { SpectroConfigError } from '../types.js';

export interface SvelteKitServerOptions {
  /**
   * Relay interception path prefix. Default '/__spectro'. Must match
   * the browser client's relayPath.
   */
  relayPath?: string;
  /**
   * SvelteKit paths.base, e.g. '/base'. The request pathname includes
   * the base, so spectro strips it before relay matching. The browser
   * client's relayPath must include the base.
   */
  basePath?: string;
  /**
   * Relay auth callback. Omit with allowAnonymousRelay unset and the
   * relay is fail-closed.
   */
  relayAuth?: (request: Request) => Promise<boolean | { subjectId?: string }>;
  allowAnonymousRelay?: boolean;
  /** SvelteKit native tracing assumed on. Default true. */
  nativeTracing?: boolean;
  /** Relay limit overrides. Defaults are the documented values. */
  relayLimits?: RelayLimits;
}

export interface NodeConfig {
  /**
   * Optional here: OTEL_SERVICE_NAME may satisfy it. Validated after
   * the environment merge; missing from both throws at init.
   */
  serviceName?: string;
  /** Default: NODE_ENV if set. */
  environment?: string;
  /** Maps to resource service.version and spectro.release. */
  release?: string;
  /**
   * OTLP/HTTP base URL, e.g. 'https://example.com/otel'. Falls back
   * to OTEL_EXPORTER_OTLP_ENDPOINT. With no endpoint anywhere spectro
   * runs console-only and says so; it never defaults to localhost.
   * There is deliberately no headers field: upstream credentials come
   * from OTEL_EXPORTER_OTLP_HEADERS in the server environment only.
   */
  endpoint?: string;
  sampling?: SamplingConfig;
  redactor?: Redactor;
  /** Redact email addresses everywhere. Default true. */
  redactEmail?: boolean;
  /** Default 'info'. */
  logLevel?: import('../types.js').LogLevel;
  /** Default true. */
  consoleLogs?: boolean;
  /** Default true. */
  runtimeMetrics?: boolean;
  /** Default true. */
  shutdownSignals?: boolean;
  /** Master switch. Default true. */
  enabled?: boolean;
  /** Allowlist-filtered before export. */
  resourceAttributes?: Attributes;
  /** The only SvelteKit server configuration path. */
  sveltekit?: SvelteKitServerOptions;
}

/**
 * Start server telemetry: traces, logs, and metrics over OTLP/HTTP
 * with redaction before export. One call, one required field
 * (serviceName, from config or OTEL_SERVICE_NAME).
 */
export function init(_config: NodeConfig): SpectroGuard {
  throw notYetImplemented('@auricvex/spectro/node init()', 'Phase 1');
}

export interface HttpServerRequestRecord {
  /** Normalized inside the helper (known methods, else '_OTHER'). */
  method: string;
  /** Route PATTERN, never a concrete path. */
  route: string;
  statusCode: number;
  durationSeconds: number;
  /** Normalized to a closed set inside the helper. */
  errorType?: string;
}

/** Record one completed HTTP server request (RED metrics). */
export function recordHttpServerRequest(_record: HttpServerRequestRecord): void {
  throw notYetImplemented('recordHttpServerRequest()', 'Phase 1');
}

/**
 * Increment the active-requests gauge; returns an idempotent
 * completion callback.
 */
export function httpServerRequestStarted(_method: string): () => void {
  throw notYetImplemented('httpServerRequestStarted()', 'Phase 1');
}
