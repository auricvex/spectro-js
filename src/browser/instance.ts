import { context, createNoopMeter, type Span, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { LoggerProvider } from '@opentelemetry/sdk-logs';
import {
  createAlwaysRecordSampler,
  type ReadableSpan,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

import {
  BROWSER_RESOURCE_ATTRIBUTE_ALLOWLIST,
  filterResourceAttributes,
} from '../core/attributes.js';
import type { WarnFn } from '../core/config.js';
import { DiagnosticsStore } from '../core/diagnostics.js';
import { extractErrorInfo } from '../core/fingerprint.js';
import {
  buildConfigIdentity,
  type InstanceRecord,
  setActiveInstance,
  transitionInstanceState,
} from '../core/lifecycle.js';
import type { RedactionOptions } from '../core/redaction.js';
import { redactText } from '../core/redaction.js';
import { isSessionSampled } from '../core/sampling.js';
import { normalizeUrlPath } from '../core/url.js';
import type {
  Attributes,
  Diagnostics,
  Logger,
  LogLevel,
  OtelEscapeHatch,
  SpectroGuard,
  TracedOptions,
} from '../types.js';
import type { ResolvedBrowserConfig } from './config.js';
import { ErrorPipeline } from './errors.js';
import { SPECTRO_VERSION } from './instance-constants.js';
import { BrowserInstrumentations, type NavigationType } from './instrument.js';
import { BrowserLogger, LEVEL_ORDER, SEVERITY_NUMBERS } from './logger.js';
import { BrowserLogProcessor, BrowserSampler, BrowserSpanProcessor } from './processors.js';
import { registerBrowserGlobals } from './registration.js';
import { browserResourceAttributes, loadSessionId, randomId } from './session.js';
import { BrowserTransport } from './transport.js';

/**
 * The browser guard and instance lifecycle (spec 4.2, 4.8, 7.3, 7.4):
 * session sampling, the consent state machine (install on grant,
 * remove and purge on revoke, no backfill, consent beats
 * force-keep), error fingerprint/dedupe/rate-cap, and shutdown that
 * removes every listener and restores fetch/history.
 */

export { SPECTRO_VERSION } from './instance-constants.js';

const DEFAULT_SHUTDOWN_TIMEOUT_MILLIS = 5000;
const DEFAULT_FLUSH_TIMEOUT_MILLIS = 10_000;

const SPAN_KINDS: Record<NonNullable<TracedOptions['kind']>, SpanKind> = {
  internal: SpanKind.INTERNAL,
  client: SpanKind.CLIENT,
  server: SpanKind.SERVER,
  producer: SpanKind.PRODUCER,
  consumer: SpanKind.CONSUMER,
};

export class BrowserInstance implements SpectroGuard {
  readonly #config: ResolvedBrowserConfig;
  readonly #diagnostics = new DiagnosticsStore();
  readonly #warn: WarnFn;
  readonly #redaction: RedactionOptions;
  #sessionId: string | undefined;
  #sessionSampled = false;
  readonly #framed: boolean;
  #enabled: boolean;
  #state: 'active' | 'shutting-down' | 'shutdown' = 'active';
  #record: InstanceRecord | undefined;
  #navigationId = randomId();
  #routePattern: string | undefined;
  #userId: string | undefined;
  #linkedTraceId: string | undefined;
  #linkedSpanId: string | undefined;
  #transport: BrowserTransport;
  #tracerProvider: TracerProvider;
  #loggerProvider: LoggerProvider;
  #instrumentations: BrowserInstrumentations;
  #registeredGlobals: Array<() => void> = [];
  #errors: ErrorPipeline;
  #flushPromise: Promise<void> | undefined;
  #internalEventName: string | undefined;
  readonly #fetchSpans = new WeakSet<object>();
  #spanProcessor: BrowserSpanProcessor | undefined;
  #shutdownPromise: Promise<void> | undefined;
  readonly #logger: Logger;

  constructor(config: ResolvedBrowserConfig, warn: WarnFn) {
    this.#config = config;
    this.#warn = warn;
    try {
      this.#framed = window.top !== window.self;
    } catch {
      this.#framed = true;
    }
    // Iframes are not instrumented at all (spec 7.2): spectro runs
    // in the top frame only, manual API included.
    this.#enabled = config.enabled && !this.#framed;
    if (this.#enabled) {
      this.#ensureSession();
    }
    // While consent is off no session ID is created or persisted:
    // pre-consent data must not exist (spec 7.4). The ID is loaded
    // on grant, and sampling is decided then.
    this.#redaction = {
      redactEmail: config.redactEmail,
      diagnostics: this.#diagnostics,
      ...(config.redactor === undefined ? {} : { redactor: config.redactor }),
    };

    const resourceAttributes = this.#buildResourceAttributes();
    const originalFetch = window.fetch;
    this.#transport = new BrowserTransport({
      tracesUrl: config.tracesUrl,
      logsUrl: config.logsUrl,
      resourceAttributes: resourceAttributes as Record<string, unknown>,
      diagnostics: this.#diagnostics,
      // Export through the fetch captured before any wrapping, so
      // spectro never instruments its own export requests.
      fetchFn: (input, init) => originalFetch.call(window, input, init),
      sendBeacon:
        typeof navigator.sendBeacon === 'function'
          ? (url, data) => navigator.sendBeacon(url, data)
          : undefined,
      isEnabled: () => this.#enabled,
      relayMode: config.endpoint === undefined,
    });

    const hooks = {
      diagnostics: this.#diagnostics,
      redaction: this.#redaction,
      transport: this.#transport,
      isEnabled: () => this.#enabled,
      isSessionSampled: () => this.#sessionSampled,
      correlationAttributes: () => this.#correlationAttributes(),
      takeInternalEventName: () => {
        const name = this.#internalEventName;
        this.#internalEventName = undefined;
        return name;
      },
      isFetchSpan: (span: ReadableSpan) => this.#fetchSpans.has(span),
      onErrorSpan: (span: ReadableSpan) => {
        // ErrorPipeline is constructed after the processors; span
        // completion cannot happen before init returns.
        this.#errors?.captureSpan(span);
      },
    };
    const resource = resourceFromAttributes(
      resourceAttributes as Record<string, string | number | boolean>,
    );
    this.#spanProcessor = new BrowserSpanProcessor(hooks);
    this.#tracerProvider = new TracerProvider({
      resource,
      sampler: createAlwaysRecordSampler(new BrowserSampler(hooks)),
      spanProcessors: [this.#spanProcessor],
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
      processors: [new BrowserLogProcessor(hooks)],
      logRecordLimits: { attributeCountLimit: 128 },
    });
    this.#errors = new ErrorPipeline({
      diagnostics: this.#diagnostics,
      redaction: this.#redaction,
      emitErrorEvent: (body, attributes) => {
        this.#emitInternalEvent('spectro.browser.error', body, attributes, SEVERITY_NUMBERS.error);
      },
      release: config.release,
      currentRoute: () => this.currentRoute(),
    });
    this.#logger = new BrowserLogger((level, message, attributes) => {
      this.log(level, message, attributes);
    });
    this.#instrumentations = new BrowserInstrumentations({
      config,
      isEnabled: () => this.#enabled,
      startSpan: (name, attributes) => this.#startSpan(name, attributes),
      correlationAttributes: () => this.#correlationAttributes(),
      currentRoutePattern: () => this.#routePattern,
      emitEvent: (eventName, attributes) => {
        this.emitEvent(eventName, attributes);
      },
      captureError: (error, attributes) => {
        this.captureException(error, attributes);
      },
      logConsole: (level, message) => {
        this.#emitLog(level, message, { 'spectro.console': true });
      },
      onNavigation: (type, path, durationMs) => {
        this.#onNavigation(type, path, durationMs);
      },
      onFinalFlush: () => {
        void this.#transport.finalFlush();
      },
      countConsentDropped: () => {
        this.#diagnostics.increment('consentDropped');
      },
      clearRoutePattern: () => {
        this.#routePattern = undefined;
      },
    });

    this.#readLinkedTraceContext();
    this.#registeredGlobals = registerBrowserGlobals(
      { tracerProvider: this.#tracerProvider, loggerProvider: this.#loggerProvider },
      this.#redaction,
      this.#warn,
    );
    this.#record = setActiveInstance(this, buildConfigIdentity(config.identitySource), {
      diagnostics: this.#diagnostics,
      runtime: 'browser',
    });
    if (this.#enabled && !this.#framed) {
      this.#instrumentations.install(true);
    }
  }

  get logger(): Logger {
    return this.#logger;
  }

  get enabled(): boolean {
    return this.#enabled && this.#state === 'active';
  }

  get otel(): OtelEscapeHatch {
    const sanitize = (name: string | undefined): string => {
      const { diagnostics: _diagnostics, ...options } = this.#redaction;
      return redactText(name ?? '@auricvex/spectro', options);
    };
    return {
      tracer: (name?: string) =>
        this.#tracerProvider.getTracer(
          sanitize(name),
          name === undefined ? SPECTRO_VERSION : undefined,
        ),
      // No browser meter provider is claimed (spec 2.2).
      meter: () => createNoopMeter(),
      logger: (name?: string) =>
        this.#loggerProvider.getLogger(
          sanitize(name),
          name === undefined ? SPECTRO_VERSION : undefined,
        ),
    };
  }

  /** Session ID, for tests and support pages; undefined pre-consent. */
  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  #ensureSession(): void {
    if (this.#sessionId === undefined) {
      this.#sessionId = loadSessionId();
      this.#sessionSampled = isSessionSampled(this.#sessionId, this.#config.samplingRatio);
    }
  }

  get sessionSampled(): boolean {
    return this.#sessionSampled;
  }

  #buildResourceAttributes(): Attributes {
    const config = this.#config;
    const raw: Attributes = {
      ...browserResourceAttributes(),
      'service.name': config.serviceName,
      'telemetry.sdk.name': 'spectro',
      'telemetry.sdk.version': SPECTRO_VERSION,
      'telemetry.sdk.language': 'webjs',
    };
    if (config.release !== undefined) {
      raw['service.version'] = config.release;
      raw['spectro.release'] = config.release;
    }
    if (config.environment !== undefined) {
      raw['deployment.environment.name'] = config.environment;
    }
    const { attributes } = filterResourceAttributes(
      raw as Record<string, unknown>,
      BROWSER_RESOURCE_ATTRIBUTE_ALLOWLIST,
      this.#redaction,
    );
    return attributes;
  }

  #correlationAttributes(): Attributes {
    const attributes: Attributes = {
      'spectro.navigation.id': this.#navigationId,
    };
    if (this.#sessionId !== undefined) {
      attributes['session.id'] = this.#sessionId;
    }
    if (this.#userId !== undefined) {
      attributes['user.id'] = this.#userId;
    }
    return attributes;
  }

  currentRoute(): string {
    return this.#routePattern ?? normalizeUrlPath(window.location.pathname);
  }

  /**
   * Set the exact route pattern (SvelteKit navigation helper, Phase
   * 3). Internal: not part of the public guard surface.
   */
  setRoutePattern(route: string | undefined): void {
    this.#routePattern = route;
  }

  /** Current exact route pattern, if the navigation helper set one. */
  get routePattern(): string | undefined {
    return this.#routePattern;
  }

  #readLinkedTraceContext(): void {
    try {
      // Remove every traceparent meta, not just the first: a
      // duplicate (stale or injected) must not linger in the
      // DOM or be read by a later init.
      const metas = document.querySelectorAll('meta[name="spectro-traceparent"]');
      if (metas.length === 0) {
        return;
      }
      const content = metas[0]?.getAttribute('content') ?? '';
      for (const meta of metas) {
        meta.remove();
      }
      if (!this.#enabled) {
        // Pre-consent data must not exist; the link is not retained.
        return;
      }
      const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(content.trim());
      // Link only to a sampled server span (spec 10.5): the server
      // injects the meta only when sampled, and an unsampled trace
      // will not exist upstream to link to. The element is removed
      // either way; nothing is retained while consent is off.
      const sampled = match !== null && (Number.parseInt(match[3] ?? '0', 16) & 1) === 1;
      if (
        match !== null &&
        sampled &&
        !/^0+$/.test(match[1] ?? '') &&
        !/^0+$/.test(match[2] ?? '')
      ) {
        this.#linkedTraceId = match[1];
        this.#linkedSpanId = match[2];
      }
    } catch {
      // A malformed meta element is ignored, never fatal.
    }
  }

  #onNavigation(type: NavigationType, path: string, durationMs?: number): void {
    if (type !== 'initial' && type !== 'reload') {
      this.#navigationId = randomId();
    }
    const attributes: Attributes = {
      'spectro.navigation.type': type,
      'url.path': this.#routePattern ?? path,
    };
    if (durationMs !== undefined && Number.isFinite(durationMs)) {
      attributes['spectro.navigation.duration_ms'] = Math.round(durationMs);
    }
    if (this.#linkedTraceId !== undefined) {
      // Link, not parent (spec 10.5): the server span ended before
      // the client finished loading.
      attributes['spectro.linked_trace_id'] = this.#linkedTraceId;
      if (this.#linkedSpanId !== undefined) {
        attributes['spectro.linked_span_id'] = this.#linkedSpanId;
      }
      this.#linkedTraceId = undefined;
      this.#linkedSpanId = undefined;
    }
    this.emitEvent('spectro.browser.navigation', attributes);
  }

  /** Emit a browser event (structured log record with event.name). */
  emitEvent(eventName: string, attributes: Attributes): void {
    try {
      if (this.#state !== 'active') {
        return;
      }
      if (!this.#enabled) {
        this.#diagnostics.increment('consentDropped');
        return;
      }
      this.#emitInternalEvent(eventName, eventName, attributes, SEVERITY_NUMBERS.info);
    } catch {
      // Telemetry never crashes the app.
    }
  }

  #emitInternalEvent(
    eventName: string,
    body: string,
    attributes: Attributes,
    severityNumber: number,
  ): void {
    const previous = this.#internalEventName;
    this.#internalEventName = eventName;
    try {
      const logger = this.#loggerProvider.getLogger('@auricvex/spectro', SPECTRO_VERSION);
      logger.emit({
        severityNumber,
        severityText: severityNumber >= SEVERITY_NUMBERS.error ? 'ERROR' : 'INFO',
        body,
        eventName,
        attributes: { ...attributes, 'event.name': eventName },
        context: context.active(),
      });
    } finally {
      this.#internalEventName = previous;
    }
  }

  #emitLog(level: LogLevel, message: string, attributes: Attributes): void {
    try {
      if (this.#state !== 'active') {
        return;
      }
      if (LEVEL_ORDER[level] < LEVEL_ORDER[this.#config.logLevel]) {
        return;
      }
      if (!this.#enabled) {
        this.#diagnostics.increment('consentDropped');
        return;
      }
      const logger = this.#loggerProvider.getLogger('@auricvex/spectro', SPECTRO_VERSION);
      logger.emit({
        severityNumber: SEVERITY_NUMBERS[level],
        severityText: level.toUpperCase(),
        body: message,
        attributes,
        context: context.active(),
      });
    } catch {
      // Telemetry never crashes the app.
    }
  }

  /** Logger entry point, shared by the guard logger and children. */
  log(level: LogLevel, message: string, attributes?: Attributes): void {
    let merged: Attributes;
    try {
      merged = { ...attributes };
    } catch {
      merged = {};
    }
    this.#emitLog(level, typeof message === 'string' ? message : String(message), merged);
  }

  #startSpan(name: string, attributes: Attributes): Span | undefined {
    try {
      const tracer = this.#tracerProvider.getTracer('@auricvex/spectro', SPECTRO_VERSION);
      const span = tracer.startSpan(name, { kind: SpanKind.CLIENT, attributes });
      this.#fetchSpans.add(span);
      return span;
    } catch {
      return undefined;
    }
  }

  async traced<T>(name: string, fn: () => Promise<T> | T, options?: TracedOptions): Promise<T> {
    if (this.#state !== 'active') {
      return fn();
    }
    if (!this.#enabled) {
      this.#diagnostics.increment('consentDropped');
      return fn();
    }
    const tracer = this.#tracerProvider.getTracer('@auricvex/spectro', SPECTRO_VERSION);
    const kind = SPAN_KINDS[options?.kind ?? 'internal'];
    return tracer.startActiveSpan(
      name,
      {
        kind,
        attributes: {
          ...options?.attributes,
          ...this.#correlationAttributes(),
        },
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
      if (this.#state === 'shutdown') {
        return;
      }
      this.#diagnostics.increment('errorsCaptured');
      if (!this.#enabled) {
        // Consent beats force-keep, always (D24).
        this.#diagnostics.increment('consentDropped');
        return;
      }
      this.#errors.capture(error, attributes);
    } catch {
      // Telemetry never crashes the app.
    }
  }

  /** Opaque ID only (spec 4.5); dropped, not retained, while disabled. */
  setUser(user: { id: string } | null): void {
    try {
      if (this.#state !== 'active') {
        return;
      }
      if (!this.#enabled) {
        this.#diagnostics.increment('consentDropped');
        return;
      }
      if (user === null) {
        this.#userId = undefined;
        return;
      }
      if (typeof user.id !== 'string' || user.id.length === 0 || user.id.length > 256) {
        return;
      }
      this.#userId = user.id;
    } catch {
      // Telemetry never crashes the app.
    }
  }

  setEnabled(enabled: boolean): void {
    try {
      if (this.#state !== 'active' || typeof enabled !== 'boolean' || this.#framed) {
        return;
      }
      if (this.#enabled === enabled) {
        return;
      }
      if (!enabled) {
        this.#enabled = false;
        // Remove instrumentations, purge queues (counted), clear the
        // stored user ID (spec 7.4). Nothing queued while disabled
        // is sent later; there is no backfill on re-grant.
        this.#instrumentations.uninstall();
        this.#spanProcessor?.invalidateActiveSpans();
        const purged = this.#transport.purge();
        this.#diagnostics.increment('consentDropped', purged);
        this.#userId = undefined;
        this.#errors.clear();
        this.#routePattern = undefined;
        this.#linkedTraceId = undefined;
        this.#linkedSpanId = undefined;
      } else {
        this.#enabled = true;
        this.#ensureSession();
        this.#navigationId = randomId();
        if (!this.#framed) {
          this.#instrumentations.install(false);
        }
      }
    } catch {
      // Telemetry never crashes the app.
    }
  }

  diagnostics(): Diagnostics {
    return this.#diagnostics.snapshot();
  }

  flush(timeoutMs: number = DEFAULT_FLUSH_TIMEOUT_MILLIS): Promise<void> {
    if (this.#state === 'shutdown') {
      return Promise.resolve();
    }
    if (this.#state === 'shutting-down') {
      return this.#shutdownPromise ?? Promise.resolve();
    }
    if (this.#flushPromise !== undefined) {
      return this.#flushPromise;
    }
    const flushing = (async (): Promise<void> => {
      if (this.#enabled) {
        this.#instrumentations.collectFinal();
      }
      await withTimeout(this.#transport.flush(), Math.max(0, timeoutMs));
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
    const wasEnabled = this.#enabled;
    this.#state = 'shutting-down';
    this.#transition('shutting-down');
    // Remove every listener and restore fetch/history first, so no
    // new telemetry arrives while the queue drains (spec 4.8).
    this.#instrumentations.uninstall();
    if (wasEnabled) {
      const flushed = await withTimeout(this.#transport.flush(), remaining());
      const inFlightAtTimeout = flushed ? 0 : this.#transport.inFlight;
      const purgedAtClose = this.#transport.close();
      this.#diagnostics.increment('shutdownDropped', purgedAtClose + inFlightAtTimeout);
    } else {
      this.#transport.close();
    }
    const providerShutdown = (async (): Promise<void> => {
      await Promise.allSettled([this.#tracerProvider.shutdown(), this.#loggerProvider.shutdown()]);
    })();
    await withTimeout(providerShutdown, remaining());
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

function withTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, timeoutMs);
    promise.then(
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      },
    );
  });
}
