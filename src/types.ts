/**
 * Shared public types for spectro. These types are runtime-agnostic:
 * they contain no Node.js or DOM references and no credential fields, so
 * they are safe to import from server, browser, and universal code.
 */

/** JSON-like attribute value. Complex values are supported on spans/logs. */
export type AttributeValue =
  | string
  | number
  | boolean
  | null
  | AttributeValue[]
  | { [key: string]: AttributeValue };

export type Attributes = Record<string, AttributeValue>;

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface Logger {
  trace(message: string, attributes?: Attributes): void;
  debug(message: string, attributes?: Attributes): void;
  info(message: string, attributes?: Attributes): void;
  warn(message: string, attributes?: Attributes): void;
  error(message: string, attributes?: Attributes): void;
  fatal(message: string, attributes?: Attributes): void;
  /** Returns a logger that merges `attributes` into every record. */
  child(attributes: Attributes): Logger;
}

export interface Redactor {
  /**
   * Return the redacted value, or undefined to drop the attribute.
   * Called after built-in redaction. Must not throw; if it does, the
   * attribute is dropped and diagnostics.redactionErrors increments.
   */
  redact(key: string, value: AttributeValue): AttributeValue | undefined;
}

export interface SamplingRule {
  /** Force-keep spans whose name matches (exact or trailing-* prefix). */
  spanName?: string;
  /** Force-keep spans whose http.route / route pattern matches. */
  route?: string;
  /** Force-keep spans carrying all of these attribute values at start. */
  attributes?: Record<string, string | number | boolean>;
}

export interface SamplingConfig {
  /** Head sampling ratio 0..1. Default 1.0. */
  ratio?: number;
  /** Rules that force-keep regardless of ratio. */
  forceKeep?: SamplingRule[];
}

export interface TracedOptions {
  attributes?: Attributes;
  /** 'internal' (default) | 'client' | 'server' | 'producer' | 'consumer' */
  kind?: 'internal' | 'client' | 'server' | 'producer' | 'consumer';
}

/**
 * Escape hatch: OpenTelemetry API objects only, never providers.
 * Anything created through it flows through spectro's processors, so
 * redaction, caps, and sampling still apply.
 */
export interface OtelEscapeHatch {
  tracer(name?: string): import('@opentelemetry/api').Tracer;
  meter(name?: string): import('@opentelemetry/api').Meter;
  logger(name?: string): import('@opentelemetry/api').Logger;
}

/**
 * Monotonic counters explaining everything spectro dropped, failed, or
 * deduped. Counters that do not apply to a runtime are 0, never absent.
 * They contain no attribute values, URLs, or credentials.
 */
export interface Diagnostics {
  initIgnored: number;
  spansStarted: number;
  spansSampledOut: number;
  spansForceKept: number;
  spansDroppedQueueFull: number;
  logRecordsEmitted: number;
  /** Log records/events dropped because the session/span was sampled out. */
  logRecordsSampledOut: number;
  logRecordsDroppedQueueFull: number;
  /** Browser events (log records on the wire, counted only here). */
  eventsEmitted: number;
  errorsCaptured: number;
  errorsDeduped: number;
  errorsRateCapped: number;
  exportAttempts: number;
  exportFailures: number;
  /** Batches dropped after the failure policy, counted in records. */
  exportDropped: number;
  redactionErrors: number;
  /** Values replaced or stripped by redaction. */
  redactionsApplied: number;
  /** Attributes dropped by count caps. */
  attributesTruncated: number;
  /** Values truncated by size/depth caps. */
  valuesTruncated: number;
  /** Queued records lost to a shutdown timeout. */
  shutdownDropped: number;
  /** Records dropped while consent/enabled was off. */
  consentDropped: number;
  /** Browser only; 0 on the server. */
  beaconFlushes: number;
  /** Browser only; 0 on the server. */
  beaconFailures: number;
  /** Relay handler only. */
  relayRequests: number;
  /** Relay handler only. */
  relayRejected: number;
  /** Relay handler only. */
  relayRateLimited: number;
  /** Relay handler only: upstream partial-success rejections. */
  relayUpstreamRejectedRecords: number;
  /**
   * Sanitized: error name + HTTP status only. Never a message, URL,
   * header, or upstream body.
   */
  lastExportError?: string;
}

/** The object returned by `init()`; owns the instance lifecycle. */
export interface SpectroGuard {
  readonly logger: Logger;
  /** Current effective enabled state. */
  readonly enabled: boolean;
  /** Flush queued telemetry. Resolves even on export failure. */
  flush(timeoutMs?: number): Promise<void>;
  /** Flush and shut down providers. Idempotent. */
  shutdown(timeoutMs?: number): Promise<void>;
  diagnostics(): Diagnostics;
  setEnabled(enabled: boolean): void;
  captureException(error: unknown, attributes?: Attributes): void;
  traced<T>(name: string, fn: () => Promise<T> | T, options?: TracedOptions): Promise<T>;
  readonly otel: OtelEscapeHatch;
}

/**
 * Thrown synchronously by `init()` for invalid configuration. The
 * message names the offending field and never echoes secret values.
 * After a successful init, telemetry never throws into application code.
 */
export class SpectroConfigError extends Error {
  override readonly name = 'SpectroConfigError';

  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
