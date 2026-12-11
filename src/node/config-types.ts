import type { ValidatedSamplingConfig } from '../core/config.js';
import type { SamplerMode } from '../core/sampling.js';
import type { RelayLimits } from '../relay/index.js';
import type { Attributes, LogLevel, Redactor, SamplingConfig } from '../types.js';

/**
 * Node configuration types (spec sections 4.3, 5.2). The merge and
 * validation live in config.ts.
 */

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
  logLevel?: LogLevel;
  /** Default true. */
  consoleLogs?: boolean;
  /** Default true. */
  runtimeMetrics?: boolean;
  /** Default true. */
  shutdownSignals?: boolean;
  /** Master switch. Default true. OTEL_SDK_DISABLED is stronger. */
  enabled?: boolean;
  /** Allowlist-filtered before export. */
  resourceAttributes?: Attributes;
  /** The only SvelteKit server configuration path. */
  sveltekit?: SvelteKitServerOptions;
}

export type SignalName = 'traces' | 'logs' | 'metrics';

/** Configuration after the env merge and validation. Immutable. */
export interface ResolvedNodeConfig {
  serviceName: string;
  environment?: string;
  release?: string;
  /** Resolved per-signal export URLs; absent = discard that signal. */
  endpoints: Partial<Record<SignalName, string>>;
  /** Upstream headers from OTEL_EXPORTER_OTLP_HEADERS only. */
  headers: Record<string, string>;
  sampling: ValidatedSamplingConfig;
  samplerMode: SamplerMode;
  redactor?: Redactor;
  redactEmail: boolean;
  logLevel: LogLevel;
  consoleLogs: boolean;
  runtimeMetrics: boolean;
  shutdownSignals: boolean;
  enabled: boolean;
  /** Strongest switch: no providers at all (spec section 5.2). */
  sdkDisabled: boolean;
  resourceAttributes: Attributes;
  sveltekit?: SvelteKitServerOptions;
  /** Plain-data view for duplicate-init identity comparison. */
  identitySource: Record<string, unknown>;
}
