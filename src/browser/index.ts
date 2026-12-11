/**
 * spectro browser entry: browser `init()`, guard, logger, `traced()`,
 * `captureException()`, `setUser()`, and `setEnabled()`.
 *
 * Phase 2 status: the public types and the universal dispatch helpers
 * are in place; browser collection itself lands in Phase 2 and
 * `init()` currently throws a clear not-yet-implemented error rather
 * than faking telemetry collection. The browser configuration type
 * has no credential fields by construction.
 */
import { notYetImplemented } from '../core/lifecycle.js';
import type { Redactor, SpectroGuard } from '../types.js';

export { captureException, diagnostics, logger, traced } from '../core/dispatch.js';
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

export interface BrowserConfig {
  /** The only required field. */
  serviceName: string;
  environment?: string;
  /** Maps to resource service.version and spectro.release. */
  release?: string;
  /** Same-origin relay base path. Default '/__spectro'. */
  relayPath?: string;
  /**
   * Generic mode: absolute OTLP/HTTP base URL. Mutually exclusive
   * with relayPath; setting both throws at init. No credential fields
   * exist in browser configuration.
   */
  endpoint?: string;
  /** Session-based sampling. Default ratio 1.0. */
  sampling?: { ratio?: number };
  redactor?: Redactor;
  /** Redact email addresses everywhere. Default true. */
  redactEmail?: boolean;
  /**
   * Consent gate: boolean, or a function evaluated once at init.
   * Runtime changes go through setEnabled(). Default true.
   */
  enabled?: boolean | (() => boolean);
  /** Default true, minimal (no text, values, or element IDs). */
  userActions?: boolean;
  /** Default true. */
  webVitals?: boolean;
  /** Default true. */
  navigation?: boolean;
  /** Default true. */
  fetchSpans?: boolean;
  /** Default false. */
  consoleCapture?: boolean;
  /** Default false. */
  resourceTiming?: boolean;
  /** Cross-origin fetch targets that may receive traceparent. */
  propagateTraceHeaderCorsUrls?: (string | RegExp)[];
  /** Default 'info'. */
  logLevel?: import('../types.js').LogLevel;
}

/** Start browser telemetry. One call, one required field. */
export function init(_config: BrowserConfig): SpectroGuard {
  throw notYetImplemented('@auricvex/spectro/browser init()', 'Phase 2');
}

/**
 * Attach an opaque user ID to subsequent browser telemetry, or clear
 * it with null. There are deliberately no email/name/profile fields.
 */
export function setUser(_user: { id: string } | null): void {
  throw notYetImplemented('setUser()', 'Phase 2');
}

/** Runtime consent switch. Disabling purges queues and clears user. */
export function setEnabled(_enabled: boolean): void {
  throw notYetImplemented('setEnabled()', 'Phase 2');
}
