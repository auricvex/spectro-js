import { trace } from '@opentelemetry/api';

import { createWarnOnce, resetUnknownKeyWarnings, type WarnFn } from '../core/config.js';
import { DiagnosticsStore } from '../core/diagnostics.js';
import { claimErrorLog } from '../core/error-dedupe.js';
import { errorLogDedupeKey } from '../core/fingerprint.js';
import {
  buildConfigIdentity,
  clearInstanceRecord,
  getInstanceRecord,
  type InstanceRecord,
  setActiveInstance,
  transitionInstanceState,
} from '../core/lifecycle.js';
import type { RedactionOptions } from '../core/redaction.js';
import type {
  Attributes,
  Diagnostics,
  Logger,
  OtelEscapeHatch,
  SpectroGuard,
  TracedOptions,
} from '../types.js';
import { type ComposedProviders, composeProviders } from './compose.js';
import type { ResolvedNodeConfig } from './config.js';
import { createEscapeHatch, emitSpanErrorLog, tracedWith } from './escape.js';
import { SPECTRO_VERSION } from './exporters.js';
import { collectMetricsDropping, flushAll, withTimeout } from './flush.js';
import { setNodeInstanceInternals } from './internal.js';
import { errorLogAttributes, NodeLogger } from './logger.js';
import type { HttpServerRequestRecord } from './metrics.js';
import { registerGlobals, registerSignalHandlers } from './registration.js';

/**
 * The guard and instance lifecycle (spec sections 4.2, 4.8, 6.8,
 * 6.9): traced/captureException/diagnostics/setEnabled, flush
 * coalescing, overall-timeout shutdown, signal re-raise, and the
 * minimal escape hatch (API objects only, never providers).
 */

const DEFAULT_SHUTDOWN_TIMEOUT_MILLIS = 5000;
const DEFAULT_FLUSH_TIMEOUT_MILLIS = 10_000;

export class NodeInstance implements SpectroGuard {
  readonly #config: ResolvedNodeConfig;
  readonly #diagnostics = new DiagnosticsStore();
  readonly #warn: WarnFn;
  readonly #redaction: RedactionOptions;
  #enabled: boolean;
  #state: 'active' | 'shutting-down' | 'shutdown' = 'active';
  #record: InstanceRecord | undefined;
  #logger: NodeLogger;
  #composed: ComposedProviders | undefined;
  #registeredGlobals: Array<() => void> = [];
  #removeSignalHandlers: (() => void) | undefined;
  #flushPromise: Promise<void> | undefined;
  #shutdownPromise: Promise<void> | undefined;

  constructor(config: ResolvedNodeConfig, warn?: WarnFn) {
    this.#config = config;
    this.#enabled = config.enabled;
    this.#warn =
      warn ??
      createWarnOnce((message) => {
        process.stderr.write(`${message}\n`);
      });
    this.#redaction = {
      redactEmail: config.redactEmail,
      diagnostics: this.#diagnostics,
      ...(config.redactor === undefined ? {} : { redactor: config.redactor }),
    };
    this.#logger = new NodeLogger({
      serviceName: config.serviceName,
      logLevel: config.logLevel,
      consoleLogs: config.consoleLogs,
      redaction: this.#redaction,
      diagnostics: this.#diagnostics,
      otelLogger: undefined,
      isEnabled: () => this.enabled,
      isActive: () => this.#state !== 'shutdown',
      errorLogsAllowed: (sampled) => this.#errorLogsAllowed(sampled),
    });
    if (!config.sdkDisabled) {
      this.#composed = composeProviders(config, this.#diagnostics, this.#redaction, this.#warn, {
        isEnabled: () => this.enabled,
        isActive: () => this.#state !== 'shutdown',
        errorLogsAllowed: (sampled) => this.#errorLogsAllowed(sampled),
        onErrorSpan: (span) => {
          this.#emitSpanErrorLog(span);
        },
      });
      this.#logger = this.#composed.logger;
    }
    this.#register();
  }

  get logger(): Logger {
    return this.#logger;
  }

  get enabled(): boolean {
    return !this.#config.sdkDisabled && this.#enabled;
  }

  get otel(): OtelEscapeHatch {
    return createEscapeHatch(
      this.#composed,
      this.#redaction,
      () => this.enabled,
      this.#diagnostics,
    );
  }

  #errorLogsAllowed(sampled: boolean): boolean {
    // Error-log precedence (6.5): consent and SDK-disabled are
    // checked by the logger; always_off drops error logs too;
    // parentbased_always_off allows them only for sampled-parent
    // spans; ratio sampling is the only thing force-keep overrides.
    if (this.#config.samplerMode === 'always-off') {
      return false;
    }
    if (this.#config.samplerMode === 'parentbased-always-off') {
      return sampled;
    }
    return true;
  }

  #register(): void {
    const config = this.#config;
    if (this.#composed !== undefined) {
      this.#registeredGlobals = registerGlobals(this.#composed, this.#redaction, this.#warn);
      this.#composed.metrics.startRuntimeMetrics();
      if (config.shutdownSignals) {
        this.#removeSignalHandlers = registerSignalHandlers((signal, shouldReraise) => {
          // Flush with a bound, then re-raise only when no other
          // listener remains (see registration.ts): with an
          // application handler present, re-raising would invoke
          // it a second time; without one, the re-raise makes the
          // process terminate by the signal with correct status.
          void this.shutdown(DEFAULT_SHUTDOWN_TIMEOUT_MILLIS).finally(() => {
            if (shouldReraise) {
              process.kill(process.pid, signal);
            }
          });
        });
      }
    }
    this.#record = setActiveInstance(this, buildConfigIdentity(config.identitySource), {
      diagnostics: this.#diagnostics,
      runtime: 'node',
    });
    setNodeInstanceInternals({
      sveltekit: {
        serviceName: config.serviceName,
        ...(config.environment !== undefined ? { environment: config.environment } : {}),
        ...(config.release !== undefined ? { release: config.release } : {}),
        endpoints: config.endpoints,
        headers: config.headers,
        ...(config.sveltekit !== undefined ? { sveltekit: config.sveltekit } : {}),
        sdkDisabled: config.sdkDisabled,
        diagnostics: this.#diagnostics,
        logger: this.#logger,
        isEnabled: () => this.enabled,
        isActive: () => this.#state === 'active',
        captureException: (error, attributes) => {
          this.captureException(error, attributes);
        },
        tracer: () =>
          this.#composed?.tracerProvider.getTracer('@auricvex/spectro', SPECTRO_VERSION),
      },
      diagnostics: this.#diagnostics,
      serviceName: config.serviceName,
      sdkDisabled: config.sdkDisabled,
      isEnabled: () => this.enabled,
      flush: (timeoutMs) => this.flush(timeoutMs),
      shutdown: (timeoutMs) => this.shutdown(timeoutMs),
      recordHttpServerRequest: (record) => {
        this.recordHttpServerRequest(record);
      },
      httpServerRequestStarted: (method) => this.httpServerRequestStarted(method),
      sampleRuntimeMetrics: () => {
        this.#composed?.metrics.sampleRuntimeMetrics();
      },
      queueDepths: () => ({
        spans: this.#composed?.spanQueue.depth ?? 0,
        logs: this.#composed?.logQueue.depth ?? 0,
      }),
      resetForTests: async () => {
        await this.shutdown(2000);
        if (getInstanceRecord()?.guard === this) {
          clearInstanceRecord();
        }
        setNodeInstanceInternals(null);
        resetUnknownKeyWarnings();
      },
    });
    const configuredSignals = Object.keys(config.endpoints);
    if (configuredSignals.length === 0 && !config.sdkDisabled) {
      process.stderr.write(
        `spectro: no OTLP endpoint configured — telemetry is console-only and is NOT being exported (service: ${config.serviceName})\n`,
      );
    } else if (configuredSignals.length < 3 && !config.sdkDisabled) {
      // Partial per-signal endpoints: name the signals with no
      // endpoint at init; their discards are counted in
      // diagnostics exportDropped, never silent.
      const missing = (['traces', 'logs', 'metrics'] as const).filter(
        (signal) => config.endpoints[signal] === undefined,
      );
      this.#warn(
        `spectro: no OTLP endpoint configured for ${missing.join(', ')} — ` +
          `${missing.join(', ')} telemetry will be discarded and counted in diagnostics ` +
          `(service: ${config.serviceName})`,
      );
    }
  }

  #emitSpanErrorLog(span: Parameters<typeof emitSpanErrorLog>[1]): void {
    emitSpanErrorLog(this.#logger, span, this.#redaction);
  }

  async traced<T>(name: string, fn: () => Promise<T> | T, options?: TracedOptions): Promise<T> {
    if (this.#state !== 'active' || this.#composed === undefined) {
      return fn();
    }
    return tracedWith(this.#composed, name, fn, options);
  }

  captureException(error: unknown, attributes?: Attributes): void {
    try {
      if (this.#state === 'shutdown') {
        return;
      }
      // During shutting-down the error log still enters the queue
      // (exported if the drain reaches it, counted as
      // shutdownDropped if the queue is already closed) instead
      // of vanishing uncounted.
      this.#diagnostics.increment('errorsCaptured');
      const { message, attributes: errorAttributes } = errorLogAttributes(
        error,
        attributes,
        this.#redaction,
      );
      // One error log per trace + fingerprint across
      // captureException and error-status span completion.
      const traceId = trace.getActiveSpan()?.spanContext().traceId;
      const dedupeKey = errorLogDedupeKey(
        typeof errorAttributes['exception.type'] === 'string'
          ? errorAttributes['exception.type']
          : 'Error',
        message,
        this.#redaction,
      );
      if (traceId !== undefined && claimErrorLog(traceId, dedupeKey)) {
        this.#diagnostics.increment('errorsDeduped');
        return;
      }
      this.#logger.emitErrorLog(message, errorAttributes);
    } catch {
      // Telemetry never crashes the app.
    }
  }

  setEnabled(enabled: boolean): void {
    try {
      if (this.#state !== 'active' || this.#config.sdkDisabled || typeof enabled !== 'boolean') {
        return;
      }
      if (this.#enabled === enabled) {
        return;
      }
      if (!enabled) {
        this.#enabled = false;
        // Queues are purged on disable, counted; nothing queued
        // while disabled is sent later (spec 6.9).
        const purged =
          (this.#composed?.spanQueue.purge() ?? 0) + (this.#composed?.logQueue.purge() ?? 0);
        this.#diagnostics.increment('consentDropped', purged);
        // Collect-and-drop now so cumulative metrics recorded up
        // to the disable become the excluded baseline and cannot
        // surface after a later re-enable.
        void collectMetricsDropping(this.#composed);
      } else {
        this.#enabled = true;
        // If the disable transition collect has not landed yet,
        // cancel its drop: its snapshot may already include
        // recordings made after this re-enable, and baselining
        // those would lose enabled data. The narrow trade-off is
        // that pre-disable cumulative values then export normally
        // instead of being purged. Recordings made while disabled
        // through spectro/escape-hatch instruments were gated at
        // record time and never entered the aggregation.
        this.#composed?.metricExporter.clearDropNextCollect();
      }
    } catch {
      // Telemetry never crashes the app.
    }
  }

  diagnostics(): Diagnostics {
    return this.#diagnostics.snapshot();
  }

  recordHttpServerRequest(record: HttpServerRequestRecord): void {
    if (this.#composed === undefined) {
      if (this.#state === 'active') {
        this.#diagnostics.increment('consentDropped');
      }
      return;
    }
    this.#composed.metrics.recordHttpServerRequest(record);
  }

  httpServerRequestStarted(method: string): () => void {
    if (this.#composed === undefined) {
      if (this.#state === 'active') {
        this.#diagnostics.increment('consentDropped');
      }
      return () => {};
    }
    return this.#composed.metrics.httpServerRequestStarted(method);
  }

  flush(timeoutMs: number = DEFAULT_FLUSH_TIMEOUT_MILLIS): Promise<void> {
    if (this.#state === 'shutdown') {
      return Promise.resolve();
    }
    if (this.#state === 'shutting-down') {
      // Join the in-flight shutdown instead of resolving early
      // while telemetry is still draining.
      return this.#shutdownPromise ?? Promise.resolve();
    }
    if (this.#flushPromise !== undefined) {
      return this.#flushPromise;
    }
    const flushing = (async (): Promise<void> => {
      await withTimeout(flushAll(this.#composed), Math.max(0, timeoutMs));
    })();
    this.#flushPromise = flushing;
    void flushing.finally(() => {
      if (this.#flushPromise === flushing) {
        this.#flushPromise = undefined;
      }
    });
    return flushing;
  }

  shutdown(timeoutMs: number = DEFAULT_SHUTDOWN_TIMEOUT_MILLIS): Promise<void> {
    if (this.#shutdownPromise !== undefined) {
      return this.#shutdownPromise;
    }
    const shuttingDown = this.#shutdown(Math.max(0, timeoutMs));
    this.#shutdownPromise = shuttingDown;
    return shuttingDown;
  }

  async #shutdown(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const remaining = (): number => Math.max(0, deadline - Date.now());
    this.#state = 'shutting-down';
    this.#transition('shutting-down');
    this.#removeSignalHandlers?.();
    this.#removeSignalHandlers = undefined;
    this.#composed?.metrics.stopRuntimeMetrics();

    // Flush all signals within one overall budget (spec 6.8).
    const flushed = await withTimeout(flushAll(this.#composed), remaining());
    if (this.#composed !== undefined) {
      // Count exactly once: records still queued at close are
      // counted from the close purge (including any enqueued
      // during the drain after a successful flush, and any that
      // raced in between the timeout and the close); a batch
      // still in flight at timeout is counted from inFlight.
      // Records enqueued after close are counted by the
      // processors when the closed queue refuses them.
      const inFlightAtTimeout = flushed
        ? 0
        : this.#composed.spanQueue.inFlight + this.#composed.logQueue.inFlight;
      const purgedAtClose = this.#composed.spanQueue.close() + this.#composed.logQueue.close();
      this.#diagnostics.increment('shutdownDropped', purgedAtClose + inFlightAtTimeout);
    }

    const composed = this.#composed;
    if (composed !== undefined) {
      const providerShutdown = (async (): Promise<void> => {
        await Promise.allSettled([
          composed.tracerProvider.shutdown(),
          composed.loggerProvider.shutdown(),
          composed.meterProvider.shutdown(),
        ]);
        await Promise.allSettled(composed.exporters.map((exporter) => exporter.shutdown()));
      })();
      await withTimeout(providerShutdown, remaining());
    }

    // Unregister only the globals spectro itself registered.
    for (const disable of this.#registeredGlobals) {
      try {
        disable();
      } catch {
        // Already disabled.
      }
    }
    this.#registeredGlobals = [];
    this.#state = 'shutdown';
    this.#transition('shutdown');
  }

  #transition(to: 'shutting-down' | 'shutdown'): void {
    if (this.#record === undefined) {
      return;
    }
    try {
      transitionInstanceState(this.#record, to);
    } catch {
      // Already transitioned.
    }
  }
}
