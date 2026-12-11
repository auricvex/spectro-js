import {
  logs,
  metrics,
  type Attributes as OtelAttributes,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

import { createWarnOnce, resetUnknownKeyWarnings, type WarnFn } from '../core/config.js';
import { DiagnosticsStore } from '../core/diagnostics.js';
import { extractErrorInfo } from '../core/fingerprint.js';
import {
  buildConfigIdentity,
  clearInstanceRecord,
  getInstanceRecord,
  type InstanceRecord,
  setActiveInstance,
  transitionInstanceState,
} from '../core/lifecycle.js';
import { type RedactionOptions, redactText } from '../core/redaction.js';
import type {
  Attributes,
  Diagnostics,
  Logger,
  OtelEscapeHatch,
  SpectroGuard,
  TracedOptions,
} from '../types.js';
import { type ComposedProviders, composeProviders, EXPORT_TIMEOUT_MILLIS } from './compose.js';
import type { ResolvedNodeConfig } from './config.js';
import { SPECTRO_VERSION } from './exporters.js';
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

const SPAN_KINDS: Record<NonNullable<TracedOptions['kind']>, SpanKind> = {
  internal: SpanKind.INTERNAL,
  client: SpanKind.CLIENT,
  server: SpanKind.SERVER,
  producer: SpanKind.PRODUCER,
  consumer: SpanKind.CONSUMER,
};

function withTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    timer.unref();
    void promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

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
      isActive: () => this.#state === 'active',
      errorLogsAllowed: (sampled) => this.#errorLogsAllowed(sampled),
    });
    if (!config.sdkDisabled) {
      this.#composed = composeProviders(config, this.#diagnostics, this.#redaction, this.#warn, {
        isEnabled: () => this.enabled,
        isActive: () => this.#state === 'active',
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
    const sanitize = (name: string | undefined): string => {
      const { diagnostics: _diagnostics, ...options } = this.#redaction;
      return redactText(name ?? '@auricvex/spectro', options);
    };
    const composed = this.#composed;
    return {
      tracer: (name?: string) =>
        composed === undefined
          ? trace.getTracer(sanitize(name))
          : composed.tracerProvider.getTracer(
              sanitize(name),
              name === undefined ? SPECTRO_VERSION : undefined,
            ),
      meter: (name?: string) =>
        composed === undefined
          ? metrics.getMeter(sanitize(name))
          : composed.meterProvider.getMeter(
              sanitize(name),
              name === undefined ? SPECTRO_VERSION : undefined,
            ),
      logger: (name?: string) =>
        composed === undefined
          ? logs.getLogger(sanitize(name))
          : composed.loggerProvider.getLogger(
              sanitize(name),
              name === undefined ? SPECTRO_VERSION : undefined,
            ),
    };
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
        this.#removeSignalHandlers = registerSignalHandlers((signal) => {
          // Flush with a bound, then re-raise so the process exits
          // with the correct status and other handlers still run.
          void this.shutdown(DEFAULT_SHUTDOWN_TIMEOUT_MILLIS).finally(() => {
            process.kill(process.pid, signal);
          });
        });
      }
    }
    this.#record = setActiveInstance(this, buildConfigIdentity(config.identitySource), {
      diagnostics: this.#diagnostics,
      runtime: 'node',
    });
    setNodeInstanceInternals({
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
    const hasEndpoint = Object.keys(config.endpoints).length > 0;
    if (!hasEndpoint && !config.sdkDisabled) {
      process.stderr.write(
        `spectro: no OTLP endpoint configured — telemetry is console-only and is NOT being exported (service: ${config.serviceName})\n`,
      );
    }
  }

  #emitSpanErrorLog(span: ReadableSpan): void {
    const exception = span.events.find((event) => event.name === 'exception');
    const exceptionAttributes = (exception?.attributes ?? {}) as Record<string, unknown>;
    const attributes: Attributes = { 'spectro.span.name': span.name };
    for (const key of ['exception.type', 'exception.message', 'exception.stacktrace'] as const) {
      const value = exceptionAttributes[key];
      if (typeof value === 'string') {
        attributes[key] = value;
      }
    }
    if (typeof attributes['exception.type'] === 'string') {
      attributes['error.type'] = attributes['exception.type'];
    }
    const route = (span.attributes as Record<string, unknown>)['http.route'];
    if (typeof route === 'string') {
      attributes['http.route'] = route;
    }
    const message =
      span.status.message ??
      (typeof attributes['exception.message'] === 'string'
        ? attributes['exception.message']
        : `Span ${span.name} ended with error status`);
    const spanContext = span.spanContext();
    this.#logger.emitErrorLog(
      message,
      attributes,
      { traceId: spanContext.traceId, spanId: spanContext.spanId },
      (spanContext.traceFlags & 1) !== 0,
    );
  }

  async traced<T>(name: string, fn: () => Promise<T> | T, options?: TracedOptions): Promise<T> {
    if (this.#state !== 'active' || this.#composed === undefined) {
      return fn();
    }
    const tracer = this.#composed.tracerProvider.getTracer('@auricvex/spectro', SPECTRO_VERSION);
    const kind = SPAN_KINDS[options?.kind ?? 'internal'];
    return tracer.startActiveSpan(
      name,
      {
        kind,
        ...(options?.attributes === undefined
          ? {}
          : { attributes: options.attributes as OtelAttributes }),
      },
      async (span): Promise<T> => {
        try {
          const result = await fn();
          span.end();
          return result;
        } catch (error) {
          try {
            const info = extractErrorInfo(error);
            if (error instanceof Error) {
              span.recordException(error);
            } else {
              span.recordException({ name: info.name, message: info.message });
            }
            span.setStatus({ code: SpanStatusCode.ERROR, message: info.message });
          } catch {
            // Recording must never replace the application error.
          }
          span.end();
          throw error;
        }
      },
    );
  }

  captureException(error: unknown, attributes?: Attributes): void {
    try {
      if (this.#state !== 'active') {
        return;
      }
      this.#diagnostics.increment('errorsCaptured');
      const { message, attributes: errorAttributes } = errorLogAttributes(
        error,
        attributes,
        this.#redaction,
      );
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
      this.#enabled = enabled;
      if (!enabled) {
        // Queues are purged on disable, counted; nothing queued
        // while disabled is sent later (spec 6.9).
        const purged =
          (this.#composed?.spanQueue.purge() ?? 0) + (this.#composed?.logQueue.purge() ?? 0);
        this.#diagnostics.increment('consentDropped', purged);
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
    if (this.#state !== 'active') {
      return Promise.resolve();
    }
    if (this.#flushPromise !== undefined) {
      return this.#flushPromise;
    }
    const flushing = (async (): Promise<void> => {
      await withTimeout(this.#flushAll(), Math.max(0, timeoutMs));
    })();
    this.#flushPromise = flushing;
    void flushing.finally(() => {
      if (this.#flushPromise === flushing) {
        this.#flushPromise = undefined;
      }
    });
    return flushing;
  }

  async #flushAll(): Promise<void> {
    await Promise.all([
      this.#composed?.spanQueue.flush() ?? Promise.resolve(),
      this.#composed?.logQueue.flush() ?? Promise.resolve(),
      this.#flushMetrics(),
    ]);
  }

  async #flushMetrics(): Promise<void> {
    if (this.#composed === undefined || !this.enabled) {
      return;
    }
    try {
      await this.#composed.meterProvider.forceFlush({
        timeoutMillis: EXPORT_TIMEOUT_MILLIS,
      });
    } catch {
      // Export failures are counted by the exporter wrapper.
    }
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
    const flushed = await withTimeout(this.#flushAll(), remaining());
    if (!flushed && this.#composed !== undefined) {
      const dropped =
        this.#composed.spanQueue.depth +
        this.#composed.spanQueue.inFlight +
        this.#composed.logQueue.depth +
        this.#composed.logQueue.inFlight;
      this.#diagnostics.increment('shutdownDropped', dropped);
    }
    this.#composed?.spanQueue.close();
    this.#composed?.logQueue.close();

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
