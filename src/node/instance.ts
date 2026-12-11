import {
  context,
  DiagLogLevel,
  diag,
  logs,
  metrics,
  type Attributes as OtelAttributes,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { LoggerProvider, type ReadWriteLogRecord } from '@opentelemetry/sdk-logs';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import {
  createAlwaysRecordSampler,
  type ReadableSpan,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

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
import type { ResolvedNodeConfig } from './config.js';
import { buildResource, createBatchExport, SPECTRO_VERSION } from './exporters.js';
import { setNodeInstanceInternals } from './internal.js';
import { errorLogAttributes, NodeLogger } from './logger.js';
import {
  createMetricAttributesProcessor,
  type HttpServerRequestRecord,
  NodeMetrics,
  SpectroMetricExporter,
} from './metrics.js';
import { SpectroLogProcessor, SpectroSampler, SpectroSpanProcessor } from './processors.js';
import { BoundedBatchQueue } from './queue.js';

/**
 * Instance composition (spec section 6.1): resource, tracer/meter/
 * logger providers with spectro processors and queues, async-hooks
 * context, W3C trace-context propagation (baggage dropped, never
 * forwarded), global registration with boolean checks and a diag
 * logger (D39), signal handling, and the guard lifecycle (4.8).
 */

const EXPORT_TIMEOUT_MILLIS = 10_000;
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
  #metrics: NodeMetrics | undefined;
  #tracerProvider: TracerProvider | undefined;
  #meterProvider: MeterProvider | undefined;
  #loggerProvider: LoggerProvider | undefined;
  #spanQueue: BoundedBatchQueue<ReadableSpan> | undefined;
  #logQueue: BoundedBatchQueue<ReadWriteLogRecord> | undefined;
  #exporters: Array<{ shutdown: () => Promise<void> }> = [];
  #registeredGlobals: Array<() => void> = [];
  #signalHandlers: Array<{ signal: NodeJS.Signals; handler: () => void }> = [];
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
      this.#composeProviders();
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
    return {
      tracer: (name?: string) =>
        this.#tracerProvider === undefined
          ? trace.getTracer(sanitize(name))
          : this.#tracerProvider.getTracer(
              sanitize(name),
              name === undefined ? SPECTRO_VERSION : undefined,
            ),
      meter: (name?: string) =>
        this.#meterProvider === undefined
          ? metrics.getMeter(sanitize(name))
          : this.#meterProvider.getMeter(
              sanitize(name),
              name === undefined ? SPECTRO_VERSION : undefined,
            ),
      logger: (name?: string) =>
        this.#loggerProvider === undefined
          ? logs.getLogger(sanitize(name))
          : this.#loggerProvider.getLogger(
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

  #composeProviders(): void {
    const config = this.#config;
    const resource = buildResource(config, this.#redaction, this.#warn);
    const exporterConfig = (signal: 'traces' | 'logs' | 'metrics') => ({
      url: config.endpoints[signal] as string,
      headers: config.headers,
      timeoutMillis: EXPORT_TIMEOUT_MILLIS,
    });

    const spanExporter =
      config.endpoints.traces === undefined
        ? undefined
        : new OTLPTraceExporter(exporterConfig('traces'));
    const logExporter =
      config.endpoints.logs === undefined ? undefined : new OTLPLogExporter(exporterConfig('logs'));
    const metricExporter =
      config.endpoints.metrics === undefined
        ? undefined
        : new OTLPMetricExporter(exporterConfig('metrics'));
    this.#exporters = [spanExporter, logExporter].filter(
      (exporter): exporter is NonNullable<typeof exporter> => exporter !== undefined,
    );

    this.#spanQueue = new BoundedBatchQueue<ReadableSpan>({
      exportBatch: createBatchExport('spans', spanExporter, this.#diagnostics),
      onDropQueueFull: () => {
        this.#diagnostics.increment('spansDroppedQueueFull');
      },
    });
    this.#logQueue = new BoundedBatchQueue<ReadWriteLogRecord>({
      exportBatch: createBatchExport('logs', logExporter, this.#diagnostics),
      onDropQueueFull: () => {
        this.#diagnostics.increment('logRecordsDroppedQueueFull');
      },
    });

    const spanProcessor = new SpectroSpanProcessor({
      queue: this.#spanQueue,
      diagnostics: this.#diagnostics,
      redaction: this.#redaction,
      isEnabled: () => this.enabled,
      onErrorSpan: (span) => {
        this.#emitSpanErrorLog(span);
      },
    });
    const logProcessor = new SpectroLogProcessor({
      queue: this.#logQueue,
      diagnostics: this.#diagnostics,
      redaction: this.#redaction,
      isEnabled: () => this.enabled,
    });

    const sampler = createAlwaysRecordSampler(
      new SpectroSampler({
        ratio: config.sampling.ratio,
        forceKeep: config.sampling.forceKeep,
        mode: config.samplerMode,
        diagnostics: this.#diagnostics,
      }),
    );
    this.#tracerProvider = new TracerProvider({
      resource,
      sampler,
      spanProcessors: [spanProcessor],
      spanLimits: {
        attributeCountLimit: 128,
        eventCountLimit: 128,
        linkCountLimit: 128,
        attributePerEventCountLimit: 128,
        attributePerLinkCountLimit: 128,
      },
    });
    this.#loggerProvider = new LoggerProvider({
      resource,
      processors: [logProcessor],
      logRecordLimits: { attributeCountLimit: 128 },
    });
    this.#meterProvider = new MeterProvider({
      resource,
      sdkMetricsEnabled: false,
      views: [
        {
          instrumentName: '*',
          attributesProcessors: [createMetricAttributesProcessor(this.#redaction)],
        },
      ],
      readers: [
        new PeriodicExportingMetricReader({
          exporter: new SpectroMetricExporter(
            metricExporter,
            this.#diagnostics,
            () => this.enabled,
          ),
          exportIntervalMillis: 60_000,
          exportTimeoutMillis: EXPORT_TIMEOUT_MILLIS,
        }),
      ],
    });

    this.#logger = new NodeLogger({
      serviceName: config.serviceName,
      logLevel: config.logLevel,
      consoleLogs: config.consoleLogs,
      redaction: this.#redaction,
      diagnostics: this.#diagnostics,
      otelLogger: this.#loggerProvider.getLogger('@auricvex/spectro', SPECTRO_VERSION),
      isEnabled: () => this.enabled,
      isActive: () => this.#state === 'active',
      errorLogsAllowed: (sampled) => this.#errorLogsAllowed(sampled),
    });
    this.#metrics = new NodeMetrics({
      meter: this.#meterProvider.getMeter('@auricvex/spectro', SPECTRO_VERSION),
      diagnostics: this.#diagnostics,
      redaction: this.#redaction,
      isEnabled: () => this.enabled,
      isActive: () => this.#state === 'active',
      runtimeMetrics: config.runtimeMetrics,
    });
  }

  #register(): void {
    const config = this.#config;
    if (!config.sdkDisabled) {
      this.#installDiagLogger();
      const contextManager = new AsyncLocalStorageContextManager();
      contextManager.enable();
      this.#registerGlobal(
        'context manager',
        context.setGlobalContextManager(contextManager),
        () => {
          context.disable();
        },
      );
      // W3C trace context only: baggage is dropped, never forwarded.
      this.#registerGlobal(
        'propagator',
        propagation.setGlobalPropagator(new W3CTraceContextPropagator()),
        () => {
          propagation.disable();
        },
      );
      if (this.#tracerProvider !== undefined) {
        this.#registerGlobal('tracer', trace.setGlobalTracerProvider(this.#tracerProvider), () => {
          trace.disable();
        });
      }
      if (this.#meterProvider !== undefined) {
        this.#registerGlobal('meter', metrics.setGlobalMeterProvider(this.#meterProvider), () => {
          metrics.disable();
        });
      }
      if (this.#loggerProvider !== undefined) {
        this.#registerGlobal('logger', logs.setGlobalLoggerProvider(this.#loggerProvider), () => {
          logs.disable();
        });
      }
      this.#metrics?.startRuntimeMetrics();
      if (config.shutdownSignals) {
        this.#registerSignalHandlers();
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
        this.#recordHttpServerRequest(record);
      },
      httpServerRequestStarted: (method) => this.#httpServerRequestStarted(method),
      sampleRuntimeMetrics: () => {
        this.#metrics?.sampleRuntimeMetrics();
      },
      queueDepths: () => ({
        spans: this.#spanQueue?.depth ?? 0,
        logs: this.#logQueue?.depth ?? 0,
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

  #installDiagLogger(): void {
    const write = (level: string) => (message: string) => {
      try {
        const { diagnostics: _diagnostics, ...options } = this.#redaction;
        process.stderr.write(
          `spectro: opentelemetry ${level}: ${redactText(String(message), options)}\n`,
        );
      } catch {
        // Diagnostics must never crash the app.
      }
    };
    const installed = diag.setLogger(
      {
        error: write('error'),
        warn: write('warn'),
        info: () => {},
        debug: () => {},
        verbose: () => {},
      },
      DiagLogLevel.WARN,
    );
    if (installed) {
      this.#registeredGlobals.push(() => {
        diag.disable();
      });
    }
  }

  #registerGlobal(name: string, registered: boolean, disable: () => void): void {
    if (registered) {
      this.#registeredGlobals.push(disable);
    } else {
      // D39: a refused registration is silent data loss for global
      // telemetry unless it is said out loud.
      this.#warn(
        `spectro: an OpenTelemetry ${name} was already registered globally; ` +
          `spectro's own API still works, but global ${name} telemetry will not flow through spectro`,
      );
    }
  }

  #registerSignalHandlers(): void {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const handler = (): void => {
        // Flush with a bound, then re-raise so the process exits
        // with the correct status and other handlers still run.
        // Spectro never calls process.exit() and never swallows.
        void this.shutdown(DEFAULT_SHUTDOWN_TIMEOUT_MILLIS).finally(() => {
          process.kill(process.pid, signal);
        });
      };
      process.once(signal, handler);
      this.#signalHandlers.push({ signal, handler });
    }
  }

  #removeSignalHandlers(): void {
    for (const { signal, handler } of this.#signalHandlers) {
      process.removeListener(signal, handler);
    }
    this.#signalHandlers = [];
  }

  #emitSpanErrorLog(span: ReadableSpan): void {
    const exception = span.events.find((event) => event.name === 'exception');
    const exceptionAttributes = (exception?.attributes ?? {}) as Record<string, unknown>;
    const attributes: Attributes = {
      'spectro.span.name': span.name,
    };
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
    if (this.#state !== 'active' || this.#tracerProvider === undefined) {
      return fn();
    }
    const tracer = this.#tracerProvider.getTracer('@auricvex/spectro', SPECTRO_VERSION);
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
        const purged = (this.#spanQueue?.purge() ?? 0) + (this.#logQueue?.purge() ?? 0);
        this.#diagnostics.increment('consentDropped', purged);
      }
    } catch {
      // Telemetry never crashes the app.
    }
  }

  diagnostics(): Diagnostics {
    return this.#diagnostics.snapshot();
  }

  #recordHttpServerRequest(record: HttpServerRequestRecord): void {
    if (this.#metrics === undefined) {
      if (this.#state === 'active') {
        this.#diagnostics.increment('consentDropped');
      }
      return;
    }
    this.#metrics.recordHttpServerRequest(record);
  }

  #httpServerRequestStarted(method: string): () => void {
    if (this.#metrics === undefined) {
      if (this.#state === 'active') {
        this.#diagnostics.increment('consentDropped');
      }
      return () => {};
    }
    return this.#metrics.httpServerRequestStarted(method);
  }

  recordHttpServerRequest(record: HttpServerRequestRecord): void {
    this.#recordHttpServerRequest(record);
  }

  httpServerRequestStarted(method: string): () => void {
    return this.#httpServerRequestStarted(method);
  }

  flush(timeoutMs: number = DEFAULT_FLUSH_TIMEOUT_MILLIS): Promise<void> {
    if (this.#state !== 'active') {
      return Promise.resolve();
    }
    if (this.#flushPromise !== undefined) {
      return this.#flushPromise;
    }
    const flushing = (async (): Promise<void> => {
      const work = Promise.all([
        this.#spanQueue?.flush() ?? Promise.resolve(),
        this.#logQueue?.flush() ?? Promise.resolve(),
        this.#flushMetrics(),
      ]).then(() => undefined);
      await withTimeout(work, Math.max(0, timeoutMs));
    })();
    this.#flushPromise = flushing;
    void flushing.finally(() => {
      if (this.#flushPromise === flushing) {
        this.#flushPromise = undefined;
      }
    });
    return flushing;
  }

  async #flushMetrics(): Promise<void> {
    if (this.#meterProvider === undefined || !this.enabled) {
      return;
    }
    try {
      await this.#meterProvider.forceFlush({ timeoutMillis: EXPORT_TIMEOUT_MILLIS });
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
    if (this.#record !== undefined) {
      try {
        transitionInstanceState(this.#record, 'shutting-down');
      } catch {
        // Already transitioned.
      }
    }
    this.#removeSignalHandlers();
    this.#metrics?.stopRuntimeMetrics();

    // Flush all signals within one overall budget (spec 6.8).
    const flushed = await withTimeout(
      Promise.all([
        this.#spanQueue?.flush() ?? Promise.resolve(),
        this.#logQueue?.flush() ?? Promise.resolve(),
        this.#flushMetrics(),
      ]).then(() => undefined),
      remaining(),
    );
    if (!flushed) {
      const dropped =
        (this.#spanQueue?.depth ?? 0) +
        (this.#spanQueue?.inFlight ?? 0) +
        (this.#logQueue?.depth ?? 0) +
        (this.#logQueue?.inFlight ?? 0);
      this.#diagnostics.increment('shutdownDropped', dropped);
    }
    this.#spanQueue?.close();
    this.#logQueue?.close();

    const providerShutdown = (async (): Promise<void> => {
      await Promise.allSettled([
        this.#tracerProvider?.shutdown() ?? Promise.resolve(),
        this.#loggerProvider?.shutdown() ?? Promise.resolve(),
        this.#meterProvider?.shutdown() ?? Promise.resolve(),
      ]);
      await Promise.allSettled(this.#exporters.map((exporter) => exporter.shutdown()));
    })();
    await withTimeout(providerShutdown, remaining());

    // Unregister only the globals spectro itself registered, so a
    // fresh init after a test reset can register again and a
    // pre-existing provider is never torn down by spectro.
    for (const disable of this.#registeredGlobals) {
      try {
        disable();
      } catch {
        // Already disabled.
      }
    }
    this.#registeredGlobals = [];
    this.#state = 'shutdown';
    if (this.#record !== undefined) {
      try {
        transitionInstanceState(this.#record, 'shutdown');
      } catch {
        // Already transitioned.
      }
    }
  }
}
