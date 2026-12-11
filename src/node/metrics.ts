import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks';
import type { Meter, Attributes as OtelAttributes } from '@opentelemetry/api';

import { cleanMetricAttributes } from '../core/attributes.js';
import type { DiagnosticsStore } from '../core/diagnostics.js';
import type { RedactionOptions } from '../core/redaction.js';
import { normalizeRoutePattern } from '../core/url.js';

/**
 * Metrics (spec section 6.4): HTTP RED instruments with cardinality
 * normalization, Node runtime metrics on unref'd timers, and a view
 * attributes processor that redacts every metric attribute set
 * (including escape-hatch instruments). The exporter wrapper lives
 * in metric-exporter.ts.
 */

export interface HttpServerRequestRecord {
  /** Normalized inside the helper (known methods, else '_OTHER'). */
  method: string;
  /** Route PATTERN, never a concrete path. */
  route: string;
  /**
   * Response status, when a response was sent. Omit when the
   * request aborted before any response existed: the
   * `http.response.status_code` attribute is then absent
   * rather than fabricated (error.type carries the outcome).
   */
  statusCode?: number;
  durationSeconds: number;
  /** Normalized to a closed set inside the helper. */
  errorType?: string;
}

const KNOWN_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

const SAFE_ERROR_TYPE = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;

/** Uppercase; known methods pass, anything else becomes `_OTHER`. */
export function normalizeHttpMethod(method: unknown): string {
  if (typeof method !== 'string') {
    return '_OTHER';
  }
  const upper = method.trim().toUpperCase();
  return KNOWN_METHODS.has(upper) ? upper : '_OTHER';
}

/**
 * Normalize `error.type` to a closed set: `5xx`, `aborted`,
 * `timeout`, or a sanitized exception name; anything else `error`.
 * Raw messages never become attribute values.
 */
export function normalizeErrorType(errorType: unknown): string {
  if (typeof errorType !== 'string') {
    return 'error';
  }
  const value = errorType.trim();
  if (value === '5xx' || value === 'aborted' || value === 'timeout') {
    return value;
  }
  return SAFE_ERROR_TYPE.test(value) ? value : 'error';
}

export interface NodeMetricsOptions {
  meter: Meter;
  diagnostics: DiagnosticsStore;
  redaction: RedactionOptions;
  isEnabled: () => boolean;
  isActive: () => boolean;
  runtimeMetrics: boolean;
}

export class NodeMetrics {
  readonly #options: NodeMetricsOptions;
  readonly #duration;
  readonly #activeRequests;
  readonly #eventLoopDelay;
  readonly #heapUsed;
  readonly #heapTotal;
  readonly #gcDuration;
  #histogram: ReturnType<typeof monitorEventLoopDelay> | undefined;
  #gcObserver: PerformanceObserver | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: NodeMetricsOptions) {
    this.#options = options;
    const meter = options.meter;
    this.#duration = meter.createHistogram('http.server.request.duration', {
      unit: 's',
      // Explicit boundaries in seconds (the instrument unit). The
      // SDK default boundaries are millisecond-scale; without this
      // every request lands in the first bucket.
      advice: {
        explicitBucketBoundaries: [
          0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
        ],
      },
      description: 'Duration of HTTP server requests',
    });
    this.#activeRequests = meter.createUpDownCounter('http.server.active_requests', {
      unit: '{request}',
      description: 'Number of active HTTP server requests',
    });
    this.#eventLoopDelay = meter.createGauge('spectro.node.event_loop.delay.p95', {
      unit: 'ms',
      description: 'Event loop delay p95 over the last sample window',
    });
    this.#heapUsed = meter.createGauge('spectro.node.heap.used', {
      unit: 'By',
      description: 'V8 heap used',
    });
    this.#heapTotal = meter.createGauge('spectro.node.heap.total', {
      unit: 'By',
      description: 'V8 heap total',
    });
    this.#gcDuration = meter.createHistogram('spectro.node.gc.duration', {
      unit: 'ms',
      description: 'Garbage collection duration',
    });
  }

  /** Start runtime sampling (30 s, unref'd) when enabled in config. */
  startRuntimeMetrics(): void {
    if (!this.#options.runtimeMetrics) {
      return;
    }
    try {
      this.#histogram = monitorEventLoopDelay({ resolution: 20 });
      this.#histogram.enable();
    } catch {
      this.#histogram = undefined;
    }
    try {
      this.#gcObserver = new PerformanceObserver((list) => {
        if (!this.#options.isEnabled() || !this.#options.isActive()) {
          return;
        }
        for (const entry of list.getEntries()) {
          const kind = (entry as { detail?: { kind?: unknown } }).detail?.kind;
          const gcType =
            kind === 2 ? 'major' : kind === 1 ? 'minor' : kind === 4 ? 'incremental' : 'other';
          this.#gcDuration.record(entry.duration, { 'gc.type': gcType });
        }
      });
      this.#gcObserver.observe({ entryTypes: ['gc'] });
    } catch {
      this.#gcObserver = undefined;
    }
    this.sampleRuntimeMetrics();
    this.#timer = setInterval(() => {
      this.sampleRuntimeMetrics();
    }, 30_000);
    this.#timer.unref();
  }

  /** One runtime sample: event-loop p95 (read then reset) and heap. */
  sampleRuntimeMetrics(): void {
    if (!this.#options.runtimeMetrics || !this.#options.isActive()) {
      return;
    }
    try {
      if (this.#histogram !== undefined) {
        const p95Ms = this.#histogram.percentile(95) / 1e6;
        this.#histogram.reset();
        if (this.#options.isEnabled() && Number.isFinite(p95Ms)) {
          this.#eventLoopDelay.record(p95Ms);
        }
      }
      if (this.#options.isEnabled()) {
        const memory = process.memoryUsage();
        this.#heapUsed.record(memory.heapUsed);
        this.#heapTotal.record(memory.heapTotal);
      }
    } catch {
      // Runtime sampling must never crash the app.
    }
  }

  stopRuntimeMetrics(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    try {
      this.#histogram?.disable();
    } catch {
      // Already disabled.
    }
    this.#histogram = undefined;
    try {
      this.#gcObserver?.disconnect();
    } catch {
      // Already disconnected.
    }
    this.#gcObserver = undefined;
  }

  recordHttpServerRequest(record: HttpServerRequestRecord): void {
    try {
      if (!this.#options.isActive()) {
        return;
      }
      if (!this.#options.isEnabled()) {
        this.#options.diagnostics.increment('consentDropped');
        return;
      }
      if (
        typeof record !== 'object' ||
        record === null ||
        typeof record.durationSeconds !== 'number' ||
        !Number.isFinite(record.durationSeconds) ||
        record.durationSeconds < 0
      ) {
        return;
      }
      // Charset/length-capped pattern or the unmatched bucket:
      // a concrete path or oversized value never reaches a
      // metric attribute (cardinality defence, spec 6.4).
      const route =
        record.route === 'unmatched'
          ? 'unmatched'
          : (normalizeRoutePattern(
              typeof record.route === 'string' ? record.route.trim() : record.route,
            ) ?? 'unmatched');
      const attributes: OtelAttributes = {
        'http.request.method': normalizeHttpMethod(record.method),
        'http.route': route,
      };
      const status = record.statusCode;
      const hasStatus =
        typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599;
      if (hasStatus) {
        attributes['http.response.status_code'] = status;
      }
      // error.type is present only on failure (spec section 6.4):
      // a 5xx status, or an aborted/timeout completion (which can
      // follow a success status already sent). A caller-supplied
      // errorType on a non-failure status is not recorded.
      const normalizedError =
        record.errorType === undefined ? undefined : normalizeErrorType(record.errorType);
      if (normalizedError === 'aborted' || normalizedError === 'timeout') {
        attributes['error.type'] = normalizedError;
      } else if (hasStatus && status >= 500) {
        attributes['error.type'] = normalizedError ?? '5xx';
      }
      this.#duration.record(record.durationSeconds, attributes);
    } catch {
      // Telemetry never crashes the app.
    }
  }

  httpServerRequestStarted(method: string): () => void {
    let completed = false;
    let recorded = false;
    try {
      if (this.#options.isActive()) {
        if (this.#options.isEnabled()) {
          this.#activeRequests.add(1, { 'http.request.method': normalizeHttpMethod(method) });
          recorded = true;
        } else {
          this.#options.diagnostics.increment('consentDropped');
        }
      }
    } catch {
      recorded = false;
    }
    return () => {
      if (completed) {
        return;
      }
      completed = true;
      if (!recorded) {
        return;
      }
      try {
        // Decrement even if disabled since the start: the +1 was
        // recorded, so the gauge must come back down exactly once.
        this.#activeRequests.add(-1, { 'http.request.method': normalizeHttpMethod(method) });
      } catch {
        // Telemetry never crashes the app.
      }
    };
  }
}

/**
 * View attributes processor: metric attributes are simple values
 * only, key-redacted and capped (spec 6.6), for spectro and
 * escape-hatch instruments alike.
 */
export function createMetricAttributesProcessor(redaction: RedactionOptions): {
  process: (incoming: OtelAttributes) => OtelAttributes;
} {
  return {
    process: (incoming: OtelAttributes): OtelAttributes =>
      cleanMetricAttributes(incoming as Record<string, unknown>, redaction) as OtelAttributes,
  };
}
