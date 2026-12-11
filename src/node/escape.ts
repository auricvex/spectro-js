import {
  type Context,
  createNoopLogger,
  createNoopMeter,
  type Meter,
  type Observable,
  type ObservableCallback,
  type Attributes as OtelAttributes,
  ProxyTracerProvider,
  SpanKind,
  SpanStatusCode,
} from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import type { DiagnosticsStore } from '../core/diagnostics.js';
import { claimErrorLog } from '../core/error-dedupe.js';
import {
  errorFingerprint,
  errorLogDedupeKey,
  extractErrorInfo,
  normalizeErrorType,
} from '../core/fingerprint.js';
import type { RedactionOptions } from '../core/redaction.js';
import { redactText } from '../core/redaction.js';
import type { Attributes, OtelEscapeHatch, TracedOptions } from '../types.js';
import type { ComposedProviders } from './compose.js';
import { SPECTRO_VERSION } from './exporters.js';
import type { NodeLogger } from './logger.js';

/**
 * The minimal escape hatch (spec section 4.7): OTel API objects
 * only, never providers, bound to spectro's providers so redaction,
 * caps, and sampling still apply. When SDK-disabled there are no
 * providers, and the hatch returns genuine no-op API objects —
 * never the global API objects, which could belong to a foreign
 * provider the application registered and would bypass spectro's
 * redaction while spectro claims to be disabled.
 */
export function createEscapeHatch(
  composed: ComposedProviders | undefined,
  redaction: RedactionOptions,
  isEnabled: () => boolean,
  diagnostics: DiagnosticsStore,
): OtelEscapeHatch {
  const sanitize = (name: string | undefined): string => {
    const { diagnostics: _diagnostics, ...options } = redaction;
    return redactText(name ?? '@auricvex/spectro', options);
  };
  if (composed === undefined) {
    const noopTracerProvider = new ProxyTracerProvider();
    return {
      tracer: (name?: string) => noopTracerProvider.getTracer(sanitize(name)),
      meter: () => createNoopMeter(),
      logger: () => createNoopLogger(),
    };
  }
  return {
    tracer: (name?: string) =>
      composed.tracerProvider.getTracer(
        sanitize(name),
        name === undefined ? SPECTRO_VERSION : undefined,
      ),
    meter: (name?: string) =>
      gateMeter(
        composed.meterProvider.getMeter(
          sanitize(name),
          name === undefined ? SPECTRO_VERSION : undefined,
        ),
        isEnabled,
        diagnostics,
      ),
    logger: (name?: string) =>
      composed.loggerProvider.getLogger(
        sanitize(name),
        name === undefined ? SPECTRO_VERSION : undefined,
      ),
  };
}

/**
 * Emit the error log for an error-status span (spec section 6.5),
 * carrying the span's trace/span IDs even when the span itself was
 * sampled out. Values are already redacted by the span processor
 * for sampled spans; the logger redacts again before export.
 */
export function emitSpanErrorLog(
  logger: NodeLogger,
  span: ReadableSpan,
  redaction: RedactionOptions = {},
): void {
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
    attributes['error.type'] = normalizeErrorType(attributes['exception.type']);
  }
  // One error log per trace + fingerprint: sequenced
  // root/resolve spans and captureException describing the
  // same failure must not each emit a copy.
  const fingerprint = errorFingerprint(
    {
      name:
        typeof attributes['exception.type'] === 'string' ? attributes['exception.type'] : 'Error',
      message:
        typeof attributes['exception.message'] === 'string'
          ? attributes['exception.message']
          : (span.status.message ?? `Span ${span.name} ended with error status`),
      stack:
        typeof attributes['exception.stacktrace'] === 'string'
          ? attributes['exception.stacktrace']
          : undefined,
    },
    redaction,
  );
  attributes['spectro.error.fingerprint'] = fingerprint;
  const dedupeKey = errorLogDedupeKey(
    typeof attributes['exception.type'] === 'string' ? attributes['exception.type'] : 'Error',
    typeof attributes['exception.message'] === 'string'
      ? attributes['exception.message']
      : (span.status.message ?? `Span ${span.name} ended with error status`),
    redaction,
  );
  if (claimErrorLog(span.spanContext().traceId, dedupeKey)) {
    return;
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
  logger.emitErrorLog(
    message,
    attributes,
    { traceId: spanContext.traceId, spanId: spanContext.spanId },
    (spanContext.traceFlags & 1) !== 0,
  );
}

const SPAN_KINDS: Record<NonNullable<TracedOptions['kind']>, SpanKind> = {
  internal: SpanKind.INTERNAL,
  client: SpanKind.CLIENT,
  server: SpanKind.SERVER,
  producer: SpanKind.PRODUCER,
  consumer: SpanKind.CONSUMER,
};

/**
 * traced() implementation (spec section 4.2): start a span, run fn
 * inside its context, record exception and error status on throw,
 * always end the span, rethrow the original error unchanged.
 */
export async function tracedWith<T>(
  composed: ComposedProviders,
  name: string,
  fn: () => Promise<T> | T,
  options?: TracedOptions,
): Promise<T> {
  const tracer = composed.tracerProvider.getTracer('@auricvex/spectro', SPECTRO_VERSION);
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

/**
 * Gate escape-hatch meter instruments on the enabled state.
 * Cumulative aggregation cannot un-record a measurement, so a
 * measurement taken while disabled would otherwise surface in the
 * first export after re-enable (the exporter baseline in
 * metric-exporter.ts covers collects that land while disabled;
 * gating covers recordings between collects). While disabled,
 * recordings are dropped and counted as consentDropped, exactly
 * like spectro's own instruments. Observable callbacks are wrapped
 * so they do not run while disabled.
 */
function gateMeter(meter: Meter, isEnabled: () => boolean, diagnostics: DiagnosticsStore): Meter {
  const gated = <T extends { add?: unknown; record?: unknown }>(instrument: T): T => {
    const record = (value: number, attributes?: OtelAttributes, context?: Context): void => {
      if (!isEnabled()) {
        diagnostics.increment('consentDropped');
        return;
      }
      const target = instrument as {
        add?: (v: number, a?: OtelAttributes, c?: Context) => void;
        record?: (v: number, a?: OtelAttributes, c?: Context) => void;
      };
      (target.add ?? target.record)?.call(instrument, value, attributes, context);
    };
    return new Proxy(instrument, {
      get(target, property, receiver) {
        if (property === 'add' || property === 'record') {
          return record;
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  };
  const observable = <T extends Observable>(instrument: T): T => {
    const wrapped = new Map<ObservableCallback, ObservableCallback>();
    return new Proxy(instrument, {
      get(target, property, receiver) {
        if (property === 'addCallback') {
          return (callback: ObservableCallback): void => {
            const gatedCallback: ObservableCallback = (result) =>
              isEnabled() ? callback(result) : undefined;
            wrapped.set(callback, gatedCallback);
            target.addCallback(gatedCallback);
          };
        }
        if (property === 'removeCallback') {
          return (callback: ObservableCallback): void => {
            target.removeCallback(wrapped.get(callback) ?? callback);
            wrapped.delete(callback);
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  };
  const batchWrapped = new Map<unknown, unknown>();
  return {
    createCounter: (name, options) => gated(meter.createCounter(name, options)),
    createUpDownCounter: (name, options) => gated(meter.createUpDownCounter(name, options)),
    createHistogram: (name, options) => gated(meter.createHistogram(name, options)),
    createGauge: (name, options) => gated(meter.createGauge(name, options)),
    createObservableCounter: (name, options) =>
      observable(meter.createObservableCounter(name, options)),
    createObservableUpDownCounter: (name, options) =>
      observable(meter.createObservableUpDownCounter(name, options)),
    createObservableGauge: (name, options) =>
      observable(meter.createObservableGauge(name, options)),
    addBatchObservableCallback: (callback, observables) => {
      const gatedCallback: typeof callback = (result) =>
        isEnabled() ? callback(result) : undefined;
      batchWrapped.set(callback, gatedCallback);
      meter.addBatchObservableCallback(gatedCallback, observables);
    },
    removeBatchObservableCallback: (callback, observables) => {
      meter.removeBatchObservableCallback(
        (batchWrapped.get(callback) as typeof callback | undefined) ?? callback,
        observables,
      );
      batchWrapped.delete(callback);
    },
  };
}
