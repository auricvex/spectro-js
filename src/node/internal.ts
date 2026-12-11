import type { Tracer } from '@opentelemetry/api';
import type { ReadableLogRecord } from '@opentelemetry/sdk-logs';
import type { ResourceMetrics } from '@opentelemetry/sdk-metrics';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

import type { DiagnosticsStore } from '../core/diagnostics.js';
import type { Attributes, Logger } from '../types.js';
import type { SignalName, SvelteKitServerOptions } from './config-types.js';
import type { HttpServerRequestRecord } from './metrics.js';

/**
 * Internal seam between the Node entry and the `/testing` harness.
 *
 * This module is NOT part of the public API: it is not re-exported
 * from `@auricvex/spectro/node`, and production code must not import
 * it. It exists so the testing harness can capture telemetry without
 * a public exporter-injection option (an injection point in public
 * config would let callers register unredacted exporters and void
 * the redaction guarantee).
 *
 * How capture works:
 * - The harness calls {@link setCaptureSinkForTests} with a sink,
 *   either before or after `init()`. The sink is consulted at export
 *   time, so registering after init captures subsequent telemetry.
 * - The sink receives batches of already-redacted records exactly as
 *   they leave spectro's bounded queues (spans/logs) or metric
 *   reader (metrics): on the 5 s batch timer, when a batch fills,
 *   and on `flush()`/`shutdown()`. It is not called per record at
 *   emit time, so assertions should `await guard.flush()` first.
 * - With no endpoint configured, batches that would be discarded in
 *   console-only mode are delivered to the sink instead. With an
 *   endpoint configured, the sink receives a copy and the upstream
 *   export still happens. Sink callbacks must copy what they keep:
 *   the record objects are the exporter's own. A throwing sink is
 *   swallowed; telemetry never crashes the app.
 * - {@link getNodeInstanceInternals} exposes the live instance's
 *   diagnostics store, queue depths, runtime-metric sampler, and a
 *   full reset (shutdown + registry clear + warn-once reset) for
 *   `resetSpectroForTests()`.
 *
 * Both the sink and the internals live on `globalThis` under
 * `Symbol.for` keys, like the instance registry, so duplicate module
 * copies (the `/node` and `/testing` bundles each contain their own
 * copy of this module) still share one sink and one instance.
 *
 * Threat model for this seam: the sink keys are guessable
 * (`Symbol.for` names are not secrets), so any code already running
 * in the process could register a sink and receive a copy of
 * redacted telemetry, read diagnostics/queue depths through the
 * internals, or read the resolved upstream headers the SvelteKit
 * relay forwards with. That is accepted: in-process code can
 * already read process memory, environment (where those headers
 * came from), and every global, so the seam grants no capability
 * an attacker with code execution in the process does not already
 * have. The seam must never become a network or cross-process
 * surface, must never expose unredacted records, and must not be
 * reachable from remote input — the relay and browser entries do
 * not import this module; only the SvelteKit server entry reads
 * the resolved configuration, and it sends the headers only to
 * the configured upstream. If any of those properties would
 * change, the seam needs a real capability check, not a more
 * obscure symbol name.
 */

export interface SpectroCaptureSink {
  onSpans?(spans: readonly ReadableSpan[]): void;
  onLogs?(logs: readonly ReadableLogRecord[]): void;
  onMetrics?(metrics: ResourceMetrics): void;
}

/**
 * What the SvelteKit server entry needs from the live Node
 * instance: the resolved configuration (the single config path is
 * `init({ sveltekit: {...} })`, spec section 10.3), the logger and
 * capture path, a tracer bound to spectro's own provider (never
 * the global API objects, which could belong to a foreign
 * provider), and the diagnostics store relay counters merge into
 * (spec section 4.6). Upstream headers ride along because the
 * relay forwards with them; they never leave the process except
 * to the configured upstream.
 */
export interface SvelteKitServerInternals {
  readonly serviceName: string;
  readonly environment?: string;
  readonly release?: string;
  /** Resolved per-signal export URLs; absent = no upstream. */
  readonly endpoints: Partial<Record<SignalName, string>>;
  /** Upstream headers from OTEL_EXPORTER_OTLP_HEADERS only. */
  readonly headers: Record<string, string>;
  readonly sveltekit?: SvelteKitServerOptions;
  readonly sdkDisabled: boolean;
  readonly diagnostics: DiagnosticsStore;
  readonly logger: Logger;
  /** Effective enabled state (false when SDK-disabled). */
  isEnabled(): boolean;
  /** True only while the instance is active (not shutting down). */
  isActive(): boolean;
  captureException(error: unknown, attributes?: Attributes): void;
  /** Tracer on spectro's provider; undefined when SDK-disabled. */
  tracer(): Tracer | undefined;
}

export interface NodeInstanceInternals {
  /** SvelteKit server-entry seam; see {@link SvelteKitServerInternals}. */
  readonly sveltekit: SvelteKitServerInternals;
  readonly diagnostics: DiagnosticsStore;
  readonly serviceName: string;
  readonly sdkDisabled: boolean;
  /** Current effective enabled state (false when SDK-disabled). */
  isEnabled(): boolean;
  flush(timeoutMs?: number): Promise<void>;
  shutdown(timeoutMs?: number): Promise<void>;
  recordHttpServerRequest(record: HttpServerRequestRecord): void;
  httpServerRequestStarted(method: string): () => void;
  /** Take one runtime-metrics sample now (tests; normally 30 s). */
  sampleRuntimeMetrics(): void;
  /** Queued (not yet exporting) record counts per signal. */
  queueDepths(): { spans: number; logs: number };
  /**
   * Shut the instance down, clear the global registry and these
   * internals, and permit a fresh `init()`. Test-only.
   */
  resetForTests(): Promise<void>;
}

const SINK_KEY = Symbol.for('@auricvex/spectro/node-capture-sink');
const INTERNALS_KEY = Symbol.for('@auricvex/spectro/node-internals');

interface InternalRegistry {
  [SINK_KEY]?: SpectroCaptureSink;
  [INTERNALS_KEY]?: NodeInstanceInternals;
}

function registry(): InternalRegistry {
  return globalThis as InternalRegistry;
}

/** Register (or clear, with `null`) the test capture sink. */
export function setCaptureSinkForTests(sink: SpectroCaptureSink | null): void {
  if (sink === null) {
    delete registry()[SINK_KEY];
  } else {
    registry()[SINK_KEY] = sink;
  }
}

export function getCaptureSink(): SpectroCaptureSink | undefined {
  return registry()[SINK_KEY];
}

export function setNodeInstanceInternals(internals: NodeInstanceInternals | null): void {
  if (internals === null) {
    delete registry()[INTERNALS_KEY];
  } else {
    registry()[INTERNALS_KEY] = internals;
  }
}

export function getNodeInstanceInternals(): NodeInstanceInternals | undefined {
  return registry()[INTERNALS_KEY];
}
