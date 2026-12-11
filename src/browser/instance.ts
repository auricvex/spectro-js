import {
  context,
  createNoopMeter,
  DiagLogLevel,
  diag,
  logs,
  propagation,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { LoggerProvider } from '@opentelemetry/sdk-logs';
import {
  createAlwaysRecordSampler,
  type ReadableSpan,
  StackContextManager,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

import {
  BROWSER_RESOURCE_ATTRIBUTE_ALLOWLIST,
  filterResourceAttributes,
} from '../core/attributes.js';
import type { WarnFn } from '../core/config.js';
import { DiagnosticsStore } from '../core/diagnostics.js';
import { errorFingerprint, extractErrorInfo, redactStackTrace } from '../core/fingerprint.js';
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
import { BrowserInstrumentations, type NavigationType } from './instrument.js';
import {
  BrowserLogProcessor,
  BrowserSampler,
  BrowserSpanProcessor,
  FORCE_KEEP_ATTRIBUTE,
} from './processors.js';
import { BrowserTransport } from './transport.js';

/**
 * The browser guard and instance lifecycle (spec 4.2, 4.8, 7.3, 7.4):
 * session sampling, the consent state machine (install on grant,
 * remove and purge on revoke, no backfill, consent beats
 * force-keep), error fingerprint/dedupe/rate-cap, and shutdown that
 * removes every listener and restores fetch/history.
 */

export const SPECTRO_VERSION = '0.0.0';
const SESSION_STORAGE_KEY = 'spectro.session.id';
const MAX_DISTINCT_FINGERPRINTS = 20;
const MAX_ERROR_EVENTS_PER_SESSION = 100;
const DEDUPE_WINDOW_MILLIS = 10_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MILLIS = 5000;
const DEFAULT_FLUSH_TIMEOUT_MILLIS = 10_000;

const SEVERITY_NUMBERS: Record<LogLevel, number> = {
  trace: 1,
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
};
const LEVEL_ORDER: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
};
const SPAN_KINDS: Record<NonNullable<TracedOptions['kind']>, SpanKind> = {
  internal: SpanKind.INTERNAL,
  client: SpanKind.CLIENT,
  server: SpanKind.SERVER,
  producer: SpanKind.PRODUCER,
  consumer: SpanKind.CONSUMER,
};

function randomId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
}

/** Per-tab session ID in sessionStorage; memory-only when unavailable. */
function loadSessionId(): string {
  try {
    const existing = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (existing !== null && /^[0-9a-f-]{36}$/i.test(existing)) {
      return existing;
    }
    const created = randomId();
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, created);
    return created;
  } catch {
    return randomId();
  }
}

/** Coarse browser/OS families from the UA; never the full string. */
function browserResourceAttributes(): Attributes {
  const ua = navigator.userAgent ?? '';
  let browserName: string | undefined;
  let browserVersion: string | undefined;
  const match = (pattern: RegExp, name: string): boolean => {
    const found = pattern.exec(ua);
    if (found === null) {
      return false;
    }
    browserName = name;
    browserVersion = found[1];
    return true;
  };
  if (!match(/Edg\/(\d+)/, 'Edge')) {
    if (!match(/(?:Chrome|Chromium|CriOS)\/(\d+)/, 'Chrome')) {
      if (!match(/(?:Firefox|FxiOS)\/(\d+)/, 'Firefox')) {
        match(/Version\/(\d+).*Safari\//, 'Safari');
      }
    }
  }
  const osName = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad|iPod/.test(ua)
        ? 'iOS'
        : /CrOS/.test(ua)
          ? 'ChromeOS'
          : /Mac OS X|Macintosh/.test(ua)
            ? 'macOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : undefined;
  const attributes: Attributes = {};
  if (browserName !== undefined) {
    attributes['browser.name'] = browserName;
  }
  if (browserVersion !== undefined) {
    attributes['browser.version'] = browserVersion;
  }
  if (osName !== undefined) {
    attributes['os.name'] = osName;
  }
  return attributes;
}

interface ErrorFingerprintState {
  count: number;
  lastEmittedAt: number;
}

export class BrowserInstance implements SpectroGuard {
  readonly #config: ResolvedBrowserConfig;
  readonly #diagnostics = new DiagnosticsStore();
  readonly #warn: WarnFn;
  readonly #redaction: RedactionOptions;
  readonly #sessionId: string;
  readonly #sessionSampled: boolean;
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
  #errorFingerprints = new Map<string, ErrorFingerprintState>();
  #errorEventsEmitted = 0;
  #flushPromise: Promise<void> | undefined;
  #shutdownPromise: Promise<void> | undefined;
  readonly #logger: Logger;

  constructor(config: ResolvedBrowserConfig, warn: WarnFn) {
    this.#config = config;
    this.#warn = warn;
    this.#enabled = config.enabled;
    this.#sessionId = loadSessionId();
    this.#sessionSampled = isSessionSampled(this.#sessionId, config.samplingRatio);
    try {
      this.#framed = window.top !== window.self;
    } catch {
      this.#framed = true;
    }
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
      onErrorSpan: (span: ReadableSpan) => {
        this.#emitSpanErrorEvent(span);
      },
    };
    const resource = resourceFromAttributes(
      resourceAttributes as Record<string, string | number | boolean>,
    );
    this.#tracerProvider = new TracerProvider({
      resource,
      sampler: createAlwaysRecordSampler(new BrowserSampler(hooks)),
      spanProcessors: [new BrowserSpanProcessor(hooks)],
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
    this.#logger = new BrowserLogger(this);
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
    });

    this.#readLinkedTraceContext();
    this.#registerGlobals();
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

  /** Session ID, for tests and support pages. */
  get sessionId(): string {
    return this.#sessionId;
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
      'session.id': this.#sessionId,
      'spectro.navigation.id': this.#navigationId,
    };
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

  #readLinkedTraceContext(): void {
    try {
      const meta = document.querySelector('meta[name="spectro-traceparent"]');
      if (meta === null) {
        return;
      }
      const content = meta.getAttribute('content') ?? '';
      meta.remove();
      if (!this.#enabled) {
        // Pre-consent data must not exist; the link is not retained.
        return;
      }
      const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/.exec(content.trim());
      if (match !== null && !/^0+$/.test(match[1] ?? '') && !/^0+$/.test(match[2] ?? '')) {
        this.#linkedTraceId = match[1];
        this.#linkedSpanId = match[2];
      }
    } catch {
      // A malformed meta element is ignored, never fatal.
    }
  }

  #registerGlobals(): void {
    const registered: Array<() => void> = [];
    const register = (
      name: string,
      accepted: boolean,
      disable: () => void,
      stillOurs: () => boolean = () => true,
    ): void => {
      if (accepted) {
        registered.push(() => {
          let ours = false;
          try {
            ours = stillOurs();
          } catch {
            ours = false;
          }
          if (ours) {
            disable();
          }
        });
      } else {
        this.#warn(
          `spectro: an OpenTelemetry ${name} was already registered globally; ` +
            `spectro's own API still works, but global ${name} telemetry will not flow through spectro`,
        );
      }
    };
    const writeDiag = (level: string) => (message: string) => {
      try {
        const { diagnostics: _diagnostics, ...options } = this.#redaction;
        this.#warn(`spectro: opentelemetry ${level}: ${redactText(String(message), options)}`);
      } catch {
        // Diagnostics must never crash the app.
      }
    };
    // Diag ownership mirrors the Node entry: spectro owns the diag
    // logger while active and does not disable it on shutdown,
    // because a replacement application logger cannot be detected.
    diag.setLogger(
      {
        error: writeDiag('error'),
        warn: writeDiag('warn'),
        info: () => {},
        debug: () => {},
        verbose: () => {},
      },
      { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true },
    );
    const contextManager = new StackContextManager();
    contextManager.enable();
    register(
      'context manager',
      context.setGlobalContextManager(contextManager),
      () => {
        context.disable();
      },
      () =>
        (context as unknown as { _getContextManager?: () => unknown })._getContextManager?.() ===
        contextManager,
    );
    const propagator = new W3CTraceContextPropagator();
    register(
      'propagator',
      propagation.setGlobalPropagator(propagator),
      () => {
        propagation.disable();
      },
      () =>
        (
          propagation as unknown as { _getGlobalPropagator?: () => unknown }
        )._getGlobalPropagator?.() === propagator,
    );
    register(
      'tracer',
      trace.setGlobalTracerProvider(this.#tracerProvider),
      () => {
        trace.disable();
      },
      () =>
        (
          trace.getTracerProvider() as unknown as { getDelegate?: () => unknown }
        ).getDelegate?.() === this.#tracerProvider,
    );
    register(
      'logger',
      logs.setGlobalLoggerProvider(this.#loggerProvider),
      () => {
        logs.disable();
      },
      () => logs.getLoggerProvider() === this.#loggerProvider,
    );
    this.#registeredGlobals = registered;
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
      const logger = this.#loggerProvider.getLogger('@auricvex/spectro', SPECTRO_VERSION);
      logger.emit({
        severityNumber: SEVERITY_NUMBERS.info,
        severityText: 'INFO',
        body: eventName,
        eventName,
        attributes: { ...attributes, 'event.name': eventName },
        context: context.active(),
      });
    } catch {
      // Telemetry never crashes the app.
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
      return tracer.startSpan(name, { kind: SpanKind.CLIENT, attributes });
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
      this.#emitErrorEvent(error, attributes);
    } catch {
      // Telemetry never crashes the app.
    }
  }

  #emitSpanErrorEvent(span: ReadableSpan): void {
    const exception = span.events.find((event) => event.name === 'exception');
    const exceptionAttributes = (exception?.attributes ?? {}) as Record<string, unknown>;
    const name =
      typeof exceptionAttributes['exception.type'] === 'string'
        ? exceptionAttributes['exception.type']
        : 'Error';
    const message =
      typeof exceptionAttributes['exception.message'] === 'string'
        ? exceptionAttributes['exception.message']
        : (span.status.message ?? `Span ${span.name} ended with error status`);
    const stack =
      typeof exceptionAttributes['exception.stacktrace'] === 'string'
        ? exceptionAttributes['exception.stacktrace']
        : undefined;
    const synthetic: { name: string; message: string; stack?: string } = { name, message };
    if (stack !== undefined) {
      synthetic.stack = stack;
    }
    this.#diagnostics.increment('errorsCaptured');
    const spanContext = span.spanContext();
    this.#emitErrorEvent(synthetic, {
      'spectro.span.name': span.name,
      'spectro.linked_trace_id': spanContext.traceId,
    });
  }

  /**
   * One error pipeline (spec 7.7): fingerprint, per-session dedupe
   * (at most one event per 10 s per fingerprint, carrying the
   * occurrence count), and the force-keep rate cap (20 distinct
   * fingerprints, 100 error events per session).
   */
  #emitErrorEvent(error: unknown, attributes?: Attributes): void {
    const info = extractErrorInfo(error);
    const { diagnostics: _diagnostics, ...fingerprintOptions } = this.#redaction;
    const fingerprint = errorFingerprint(error, fingerprintOptions);
    const now = Date.now();
    let state = this.#errorFingerprints.get(fingerprint);
    if (state === undefined) {
      if (this.#errorFingerprints.size >= MAX_DISTINCT_FINGERPRINTS) {
        this.#diagnostics.increment('errorsRateCapped');
        return;
      }
      state = { count: 0, lastEmittedAt: 0 };
      this.#errorFingerprints.set(fingerprint, state);
    }
    state.count += 1;
    if (now - state.lastEmittedAt < DEDUPE_WINDOW_MILLIS && state.lastEmittedAt > 0) {
      this.#diagnostics.increment('errorsDeduped');
      return;
    }
    if (this.#errorEventsEmitted >= MAX_ERROR_EVENTS_PER_SESSION) {
      this.#diagnostics.increment('errorsRateCapped');
      return;
    }
    state.lastEmittedAt = now;
    this.#errorEventsEmitted += 1;
    const eventAttributes: Attributes = {
      ...attributes,
      'event.name': 'spectro.browser.error',
      'error.type': info.name,
      'exception.type': info.name,
      'exception.message': info.message,
      'spectro.error.fingerprint': fingerprint,
      'spectro.error.count': state.count,
      'url.path': this.currentRoute(),
      [FORCE_KEEP_ATTRIBUTE]: true,
    };
    if (info.stack !== undefined) {
      eventAttributes['exception.stacktrace'] = redactStackTrace(info.stack, this.#redaction);
    }
    if (this.#config.release !== undefined) {
      eventAttributes['spectro.release'] = this.#config.release;
    }
    try {
      const logger = this.#loggerProvider.getLogger('@auricvex/spectro', SPECTRO_VERSION);
      logger.emit({
        severityNumber: SEVERITY_NUMBERS.error,
        severityText: 'ERROR',
        body: info.message,
        eventName: 'spectro.browser.error',
        attributes: eventAttributes,
        context: context.active(),
      });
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
      if (this.#state !== 'active' || typeof enabled !== 'boolean') {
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
        const purged = this.#transport.purge();
        this.#diagnostics.increment('consentDropped', purged);
        this.#userId = undefined;
      } else {
        this.#enabled = true;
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

class BrowserLogger implements Logger {
  readonly #instance: BrowserInstance;
  readonly #attributes: Attributes;

  constructor(instance: BrowserInstance, attributes: Attributes = {}) {
    this.#instance = instance;
    this.#attributes = attributes;
  }

  #emit(level: LogLevel, message: string, attributes?: Attributes): void {
    let merged: Attributes;
    try {
      merged = { ...this.#attributes, ...attributes };
    } catch {
      merged = { ...this.#attributes };
    }
    this.#instance.log(level, message, merged);
  }

  trace(message: string, attributes?: Attributes): void {
    this.#emit('trace', message, attributes);
  }

  debug(message: string, attributes?: Attributes): void {
    this.#emit('debug', message, attributes);
  }

  info(message: string, attributes?: Attributes): void {
    this.#emit('info', message, attributes);
  }

  warn(message: string, attributes?: Attributes): void {
    this.#emit('warn', message, attributes);
  }

  error(message: string, attributes?: Attributes): void {
    this.#emit('error', message, attributes);
  }

  fatal(message: string, attributes?: Attributes): void {
    this.#emit('fatal', message, attributes);
  }

  child(attributes: Attributes): Logger {
    try {
      return new BrowserLogger(this.#instance, { ...this.#attributes, ...attributes });
    } catch {
      return new BrowserLogger(this.#instance, { ...this.#attributes });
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
