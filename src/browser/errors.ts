import { context } from '@opentelemetry/api';
import type { LoggerProvider } from '@opentelemetry/sdk-logs';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

import type { DiagnosticsStore } from '../core/diagnostics.js';
import { errorFingerprint, extractErrorInfo, redactStackTrace } from '../core/fingerprint.js';
import type { RedactionOptions } from '../core/redaction.js';
import type { Attributes } from '../types.js';
import { SPECTRO_VERSION } from './instance-constants.js';
import { FORCE_KEEP_ATTRIBUTE } from './processors.js';

/**
 * One error pipeline (spec 7.7): unhandled errors, unhandled
 * rejections, captureException(), and error-status span completion
 * all funnel here. Fingerprint by name + normalized message + top
 * frame, dedupe to at most one event per 10 s per fingerprint
 * carrying the occurrence count, and force-keep under a rate cap of
 * 20 distinct fingerprints and 100 error events per session.
 * Consent is checked by the caller before anything reaches here:
 * consent beats force-keep, always (D24).
 */

const MAX_DISTINCT_FINGERPRINTS = 20;
const MAX_ERROR_EVENTS_PER_SESSION = 100;
const DEDUPE_WINDOW_MILLIS = 10_000;
const SEVERITY_ERROR = 17;

export interface ErrorPipelineOptions {
  diagnostics: DiagnosticsStore;
  redaction: RedactionOptions;
  loggerProvider: LoggerProvider;
  release: string | undefined;
  currentRoute: () => string;
}

interface FingerprintState {
  count: number;
  lastEmittedAt: number;
}

export class ErrorPipeline {
  readonly #options: ErrorPipelineOptions;
  #fingerprints = new Map<string, FingerprintState>();
  #eventsEmitted = 0;

  constructor(options: ErrorPipelineOptions) {
    this.#options = options;
  }

  /** Capture one error; errorsCaptured is counted by the caller. */
  capture(error: unknown, attributes?: Attributes): void {
    try {
      this.#emit(error, attributes);
    } catch {
      // Telemetry never crashes the app.
    }
  }

  /** Force-keep an error event for an error-status span completion. */
  captureSpan(span: ReadableSpan): void {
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
    this.#options.diagnostics.increment('errorsCaptured');
    this.capture(synthetic, {
      'spectro.span.name': span.name,
      'spectro.linked_trace_id': span.spanContext().traceId,
    });
  }

  #emit(error: unknown, attributes?: Attributes): void {
    const { diagnostics, redaction } = this.#options;
    const info = extractErrorInfo(error);
    const { diagnostics: _diagnostics, ...fingerprintOptions } = redaction;
    const fingerprint = errorFingerprint(error, fingerprintOptions);
    const now = Date.now();
    let state = this.#fingerprints.get(fingerprint);
    if (state === undefined) {
      if (this.#fingerprints.size >= MAX_DISTINCT_FINGERPRINTS) {
        diagnostics.increment('errorsRateCapped');
        return;
      }
      state = { count: 0, lastEmittedAt: 0 };
      this.#fingerprints.set(fingerprint, state);
    }
    state.count += 1;
    if (now - state.lastEmittedAt < DEDUPE_WINDOW_MILLIS && state.lastEmittedAt > 0) {
      diagnostics.increment('errorsDeduped');
      return;
    }
    if (this.#eventsEmitted >= MAX_ERROR_EVENTS_PER_SESSION) {
      diagnostics.increment('errorsRateCapped');
      return;
    }
    state.lastEmittedAt = now;
    this.#eventsEmitted += 1;
    const eventAttributes: Attributes = {
      ...attributes,
      'event.name': 'spectro.browser.error',
      'error.type': info.name,
      'exception.type': info.name,
      'exception.message': info.message,
      'spectro.error.fingerprint': fingerprint,
      'spectro.error.count': state.count,
      'url.path': this.#options.currentRoute(),
      [FORCE_KEEP_ATTRIBUTE]: true,
    };
    if (info.stack !== undefined) {
      eventAttributes['exception.stacktrace'] = redactStackTrace(info.stack, redaction);
    }
    if (this.#options.release !== undefined) {
      eventAttributes['spectro.release'] = this.#options.release;
    }
    const logger = this.#options.loggerProvider.getLogger('@auricvex/spectro', SPECTRO_VERSION);
    logger.emit({
      severityNumber: SEVERITY_ERROR,
      severityText: 'ERROR',
      body: info.message,
      eventName: 'spectro.browser.error',
      attributes: eventAttributes,
      context: context.active(),
    });
  }
}
