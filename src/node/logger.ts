import { context, type Logger as OtelLogger, trace } from '@opentelemetry/api';

import { cleanAttributes } from '../core/attributes.js';
import type { DiagnosticsStore } from '../core/diagnostics.js';
import {
  errorFingerprint,
  extractErrorInfo,
  normalizeErrorType,
  redactStackTrace,
} from '../core/fingerprint.js';
import { type RedactionOptions, redactText } from '../core/redaction.js';
import type { Attributes, Logger, LogLevel } from '../types.js';

/**
 * The spectro logger (spec section 6.3): OTLP log records with
 * severity mapping, trace correlation, and console JSON output of
 * the same redacted record. Redaction itself runs again in the log
 * processor before queueing (D35), so escape-hatch records get the
 * identical treatment; the console copy is redacted here without
 * touching diagnostics counters, which the processor owns.
 */

export const SEVERITY_NUMBERS: Record<LogLevel, number> = {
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

export interface NodeLoggerOptions {
  serviceName: string;
  logLevel: LogLevel;
  consoleLogs: boolean;
  redaction: RedactionOptions;
  diagnostics: DiagnosticsStore;
  /** The OTel logger to emit through; undefined when SDK-disabled. */
  otelLogger: OtelLogger | undefined;
  /** Effective enabled state; console continues while disabled. */
  isEnabled: () => boolean;
  /** False once shutdown starts: helpers become safe no-ops. */
  isActive: () => boolean;
  /**
   * Error-log precedence gate (spec section 6.5): false when the
   * sampler mode is always-off, which drops error logs too.
   */
  errorLogsAllowed: (sampled: boolean) => boolean;
}

export class NodeLogger implements Logger {
  readonly #options: NodeLoggerOptions;
  readonly #attributes: Attributes;

  constructor(options: NodeLoggerOptions, attributes: Attributes = {}) {
    this.#options = options;
    this.#attributes = attributes;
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
      return new NodeLogger(this.#options, { ...this.#attributes, ...attributes });
    } catch {
      return new NodeLogger(this.#options, { ...this.#attributes });
    }
  }

  /**
   * Emit an error log record for captureException / error-status
   * span completion. Error force-keep overrides ratio sampling
   * only: consent off and SDK-disabled drop it (counted as
   * consentDropped, console still written), always-off drops it.
   * `traceId`/`spanId` override the active context when the caller
   * (the span processor) knows the exact span.
   */
  emitErrorLog(
    message: string,
    attributes: Attributes,
    ids?: { traceId: string; spanId: string },
    sampled?: boolean,
  ): void {
    this.#emit('error', message, attributes, { errorLog: true, ids, sampled });
  }

  #emit(
    level: LogLevel,
    message: string,
    attributes?: Attributes,
    extra?: {
      errorLog?: boolean;
      ids?: { traceId: string; spanId: string } | undefined;
      sampled?: boolean | undefined;
    },
  ): void {
    const options = this.#options;
    try {
      if (!options.isActive()) {
        return;
      }
      // Log-level filtering happens before queueing and filtered
      // records are not counted as drops (spec section 6.3). Error
      // force-keep records (captureException, error-status span
      // completion) beat logLevel: a fatal-only log level must not
      // silently swallow captured failures (spec section 6.5).
      if (extra?.errorLog !== true && LEVEL_ORDER[level] < LEVEL_ORDER[options.logLevel]) {
        return;
      }
      let merged: Attributes;
      try {
        merged = { ...this.#attributes, ...attributes };
      } catch {
        merged = { ...this.#attributes };
      }
      const text = typeof message === 'string' ? message : String(message);
      const activeSpan = trace.getSpan(context.active());
      const activeContext = activeSpan?.spanContext();
      const traceId = extra?.ids?.traceId ?? activeContext?.traceId;
      const spanId = extra?.ids?.spanId ?? activeContext?.spanId;
      const hasIds =
        traceId !== undefined &&
        spanId !== undefined &&
        /^[0-9a-f]{32}$/.test(traceId) &&
        !/^0+$/.test(traceId) &&
        /^[0-9a-f]{16}$/.test(spanId) &&
        !/^0+$/.test(spanId);

      if (options.consoleLogs) {
        this.#writeConsole(level, text, merged, hasIds ? { traceId, spanId } : undefined);
      }

      if (!options.isEnabled()) {
        // Consent/enabled off (or SDK-disabled): no export, drops
        // counted, console already written above (spec 6.9).
        options.diagnostics.increment('consentDropped');
        return;
      }
      const sampled =
        extra?.sampled ?? (activeContext !== undefined && (activeContext.traceFlags & 1) !== 0);
      if (extra?.errorLog === true && !options.errorLogsAllowed(sampled)) {
        // always_off: the operator said off; error logs drop too.
        return;
      }
      if (options.otelLogger === undefined) {
        options.diagnostics.increment('consentDropped');
        return;
      }
      options.otelLogger.emit({
        severityNumber: SEVERITY_NUMBERS[level],
        severityText: level.toUpperCase(),
        body: text,
        attributes: merged,
        context: context.active(),
        ...(hasIds
          ? {
              spanContext: {
                traceId,
                spanId,
                traceFlags: activeContext?.traceFlags ?? 0,
              },
            }
          : {}),
      });
    } catch {
      // Telemetry never crashes the app.
    }
  }

  #writeConsole(
    level: LogLevel,
    message: string,
    attributes: Attributes,
    ids: { traceId: string; spanId: string } | undefined,
  ): void {
    try {
      // Same redacted record that is exported. Counters are left to
      // the processor so each record counts exactly once.
      const { diagnostics: _diagnostics, ...consoleRedaction } = this.#options.redaction;
      const redactedAttributes = cleanAttributes(attributes, consoleRedaction);
      const record: Record<string, unknown> = {
        ...redactedAttributes,
        timestamp: new Date().toISOString(),
        level,
        message: redactText(message, consoleRedaction),
        'service.name': this.#options.serviceName,
      };
      if (ids !== undefined) {
        record['trace_id'] = ids.traceId;
        record['span_id'] = ids.spanId;
      }
      const line = `${JSON.stringify(record)}\n`;
      if (LEVEL_ORDER[level] >= LEVEL_ORDER.warn) {
        process.stderr.write(line);
      } else {
        process.stdout.write(line);
      }
    } catch {
      // Console output must never crash the app either.
    }
  }
}

/**
 * Build the attributes for an error log record from anything thrown.
 * Message and stack are redacted by the log processor before
 * queueing (and by the console writer), never before, so counters
 * stay exact.
 */
export function errorLogAttributes(
  error: unknown,
  attributes: Attributes | undefined,
  redaction: RedactionOptions,
): { message: string; attributes: Attributes } {
  const info = extractErrorInfo(error);
  const { diagnostics: _diagnostics, ...stackRedaction } = redaction;
  const result: Attributes = {
    ...attributes,
    'error.type': normalizeErrorType(info.name),
    'exception.type': info.name,
    'exception.message': info.message,
    'spectro.error.fingerprint': errorFingerprint(error, stackRedaction),
  };
  if (info.stack !== undefined) {
    result['exception.stacktrace'] = redactStackTrace(info.stack, stackRedaction);
  }
  return { message: info.message, attributes: result };
}
