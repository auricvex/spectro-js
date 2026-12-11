import {
  type Context,
  type Link,
  type Attributes as OtelAttributes,
  type SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
} from '@opentelemetry/api';
import type { LogRecordProcessor, ReadWriteLogRecord } from '@opentelemetry/sdk-logs';
import {
  type ReadableSpan,
  type Sampler,
  SamplingDecision,
  type SamplingResult,
  type Span,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';

import { cleanAttributes } from '../core/attributes.js';
import type { DiagnosticsStore } from '../core/diagnostics.js';
import { type RedactionOptions, redactText } from '../core/redaction.js';
import type { Attributes } from '../types.js';
import {
  encodeLogRecord,
  encodeSpan,
  PRIORITY_ERROR,
  PRIORITY_LOG,
  PRIORITY_NAVIGATION_VITALS,
  PRIORITY_SPAN,
  PRIORITY_USER_ACTION,
  queuedRecord,
  type RecordPriority,
} from './otlp.js';
import type { BrowserTransport } from './transport.js';

/**
 * Browser sampler and span/log processors (spec 7.3, 7.4, 6.6).
 * Sampling is session-based: the whole session is in or out, errors
 * are force-kept as events under a rate cap, and consent off beats
 * everything. Redaction runs in the processors before queueing, by
 * in-place mutation, fail-closed (D35) — escape-hatch telemetry gets
 * the identical treatment.
 */

export interface BrowserProcessorHooks {
  diagnostics: DiagnosticsStore;
  redaction: RedactionOptions;
  transport: BrowserTransport;
  isEnabled: () => boolean;
  isSessionSampled: () => boolean;
  /** Correlation attributes stamped on every record. */
  correlationAttributes: () => Attributes;
  /** Emit the force-kept error event for an error-status span. */
  onErrorSpan: (span: ReadableSpan) => void;
  /**
   * Consume the internal-event marker for the log record currently
   * being emitted synchronously by spectro itself. Application log
   * records cannot forge it: a user-supplied `event.name` or
   * force-keep attribute never grants event counting, final-flush
   * priority, or a sampling bypass.
   */
  takeInternalEventName: () => string | undefined;
  /** True only for spans spectro's fetch instrumentation started. */
  isFetchSpan: (span: ReadableSpan) => boolean;
}

/**
 * Session sampler. Wrap in createAlwaysRecordSampler so sampled-out
 * and consent-off spans are still recorded in memory (flags stay 0)
 * and the processor can count them and force-keep error events.
 */
export class BrowserSampler implements Sampler {
  readonly #hooks: BrowserProcessorHooks;

  constructor(hooks: BrowserProcessorHooks) {
    this.#hooks = hooks;
  }

  shouldSample(
    parentContext: Context,
    _traceId: string,
    _spanName: string,
    _spanKind: SpanKind,
    _attributes: OtelAttributes,
    _links: Link[],
  ): SamplingResult {
    const { diagnostics } = this.#hooks;
    diagnostics.increment('spansStarted');
    let sampled = false;
    try {
      const parent = trace.getSpan(parentContext)?.spanContext();
      const hasParent =
        parent !== undefined &&
        /^[0-9a-f]{32}$/.test(parent.traceId) &&
        !/^0+$/.test(parent.traceId);
      const parentSampled = hasParent && (parent.traceFlags & TraceFlags.SAMPLED) !== 0;
      // A sampled-out parent is respected (no orphans); a sampled
      // parent does not resurrect a sampled-out session.
      sampled =
        this.#hooks.isEnabled() && this.#hooks.isSessionSampled() && (!hasParent || parentSampled);
    } catch {
      sampled = false;
    }
    if (!sampled && this.#hooks.isEnabled()) {
      diagnostics.increment('spansSampledOut');
    }
    return {
      decision: sampled ? SamplingDecision.RECORD_AND_SAMPLED : SamplingDecision.NOT_RECORD,
    };
  }

  toString(): string {
    return 'SpectroBrowserSessionSampler';
  }
}

interface MutableSpan {
  name: string;
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes?: Record<string, unknown> }>;
  links: Array<{ attributes?: Record<string, unknown> }>;
  status: { code: SpanStatusCode; message?: string };
}

/** Attribute marking spectro fetch spans (no error event for those). */
export const FETCH_SPAN_ATTRIBUTE = 'spectro.fetch';

export class BrowserSpanProcessor implements SpanProcessor {
  readonly #hooks: BrowserProcessorHooks;
  readonly #activeSpans = new Set<ReadableSpan>();
  readonly #droppedSpans = new WeakSet<ReadableSpan>();

  constructor(hooks: BrowserProcessorHooks) {
    this.#hooks = hooks;
  }

  onStart(span: Span, _parentContext: Context): void {
    const readable = span as unknown as ReadableSpan;
    this.#activeSpans.add(readable);
    if (!this.#hooks.isEnabled()) {
      // A span started before consent must not be exported (or
      // force-kept as an error) if consent is granted before it ends:
      // pre-consent data must not exist, let alone be backfilled.
      this.#droppedSpans.add(readable);
    }
  }

  /** Mark every in-flight span dropped (consent revoke). */
  invalidateActiveSpans(): void {
    for (const span of this.#activeSpans) {
      this.#droppedSpans.add(span);
    }
  }

  onEnd(span: ReadableSpan): void {
    const { diagnostics } = this.#hooks;
    this.#activeSpans.delete(span);
    try {
      if (this.#droppedSpans.has(span) || !this.#hooks.isEnabled()) {
        // Consent beats force-keep, always (D24).
        diagnostics.increment('consentDropped');
        return;
      }
      const sampled = (span.spanContext().traceFlags & TraceFlags.SAMPLED) !== 0;
      const isFetchSpan = this.#hooks.isFetchSpan(span);
      if (!sampled) {
        // Already counted in spansSampledOut by the sampler. An
        // error completion still force-keeps an error event (7.3),
        // except fetch spans, whose failures are spans, not errors.
        if (span.status.code === SpanStatusCode.ERROR && !isFetchSpan) {
          this.#emitError(span);
        }
        return;
      }
      if (!this.#redactSpan(span)) {
        return;
      }
      if (span.status.code === SpanStatusCode.ERROR && !isFetchSpan) {
        this.#emitError(span);
      }
      const priority: RecordPriority =
        span.status.code === SpanStatusCode.ERROR ? PRIORITY_ERROR : PRIORITY_SPAN;
      const record = queuedRecord(
        'traces',
        priority,
        redactText(span.instrumentationScope.name, this.#hooks.redaction),
        span.instrumentationScope.version === undefined
          ? undefined
          : redactText(span.instrumentationScope.version, this.#hooks.redaction),
        encodeSpan(span),
      );
      if (!this.#hooks.transport.enqueue(record) && this.#hooks.transport.closed) {
        diagnostics.increment('shutdownDropped');
      }
      // Queue-full drops are counted by the transport.
    } catch {
      diagnostics.increment('redactionErrors');
    }
  }

  #emitError(span: ReadableSpan): void {
    try {
      this.#hooks.onErrorSpan(span);
    } catch {
      // Error reporting must never break span completion.
    }
  }

  #redactSpan(span: ReadableSpan): boolean {
    const { diagnostics, redaction } = this.#hooks;
    try {
      const mutable = span as unknown as MutableSpan;
      const correlation = this.#hooks.correlationAttributes();
      // Correlation keys come first (so the 128-attribute cap can
      // never truncate session/user identity away) and last (so a
      // user-supplied session.id/user.id can never spoof them).
      const merged: Record<string, unknown> = {
        ...correlation,
        ...(span.attributes as Record<string, unknown>),
        ...correlation,
      };
      // The internal fetch marker never leaves the device, and a
      // user-supplied copy of it grants nothing.
      delete merged[FETCH_SPAN_ATTRIBUTE];
      delete merged[FORCE_KEEP_ATTRIBUTE];
      mutable.name = redactText(span.name, redaction);
      mutable.attributes = cleanAttributes(merged, redaction) as Record<string, unknown>;
      diagnostics.increment('attributesTruncated', span.droppedAttributesCount);
      for (const event of mutable.events) {
        event.name = redactText(event.name, redaction);
        if (event.attributes !== undefined) {
          event.attributes = cleanAttributes(event.attributes, redaction) as Record<
            string,
            unknown
          >;
        }
      }
      for (const link of mutable.links) {
        if (link.attributes !== undefined) {
          link.attributes = cleanAttributes(link.attributes, redaction) as Record<string, unknown>;
        }
      }
      if (span.status.message !== undefined) {
        mutable.status = {
          code: span.status.code,
          message: redactText(span.status.message, redaction),
        };
      }
      diagnostics.increment('valuesTruncated', span.droppedEventsCount + span.droppedLinksCount);
      return true;
    } catch {
      diagnostics.increment('redactionErrors');
      return false;
    }
  }

  forceFlush(): Promise<void> {
    return this.#hooks.transport.flush();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** Internal attribute: this error event is force-kept past sampling. */
export const FORCE_KEEP_ATTRIBUTE = 'spectro.error.force_keep';

function eventPriority(eventName: string | undefined): RecordPriority {
  switch (eventName) {
    case 'spectro.browser.error':
      return PRIORITY_ERROR;
    case 'spectro.browser.navigation':
    case 'spectro.browser.web_vital':
      return PRIORITY_NAVIGATION_VITALS;
    case 'spectro.browser.user_action':
      return PRIORITY_USER_ACTION;
    default:
      return PRIORITY_LOG;
  }
}

export class BrowserLogProcessor implements LogRecordProcessor {
  readonly #hooks: BrowserProcessorHooks;

  constructor(hooks: BrowserProcessorHooks) {
    this.#hooks = hooks;
  }

  onEmit(record: ReadWriteLogRecord, _context?: Context): void {
    const { diagnostics, redaction } = this.#hooks;
    try {
      if (!this.#hooks.isEnabled()) {
        diagnostics.increment('consentDropped');
        return;
      }
      const attributes = record.attributes as Record<string, unknown>;
      // Only spectro's own synchronous emission carries the internal
      // marker. A user log record naming itself an error event (or
      // setting the force-keep attribute) is an ordinary log record:
      // no sampling bypass, no event priority, no eventsEmitted.
      const eventName = this.#hooks.takeInternalEventName();
      const forceKept = eventName === 'spectro.browser.error';
      if (!this.#hooks.isSessionSampled() && !forceKept) {
        // Sampled-out session: logs and events are wholly out (7.3).
        // There is no sampled-out log counter in the shared
        // diagnostics shape, so the drop is counted in exportDropped
        // rather than lost silently (see spec amendment proposal).
        diagnostics.increment('exportDropped');
        return;
      }
      const correlation = this.#hooks.correlationAttributes();
      const merged: Record<string, unknown> = {
        ...correlation,
        ...attributes,
        ...correlation,
      };
      delete merged[FORCE_KEEP_ATTRIBUTE];
      delete merged[FETCH_SPAN_ATTRIBUTE];
      if (eventName !== undefined) {
        merged['event.name'] = eventName;
      }
      const cleaned: Attributes = cleanAttributes(merged, redaction);
      const mutableAttributes = record.attributes as Record<string, unknown>;
      for (const key of Object.keys(record.attributes)) {
        if (!Object.hasOwn(cleaned, key)) {
          delete mutableAttributes[key];
          if (Object.hasOwn(mutableAttributes, key)) {
            diagnostics.increment('redactionErrors');
            return;
          }
        }
      }
      for (const [key, value] of Object.entries(cleaned)) {
        record.setAttribute(key, value);
      }
      diagnostics.increment('attributesTruncated', record.droppedAttributesCount);
      if (typeof record.body === 'string') {
        record.setBody(redactText(record.body, redaction));
      } else if (record.body !== undefined && record.body !== null) {
        const cleanedBody = cleanAttributes({ body: record.body }, redaction);
        record.setBody(cleanedBody['body'] ?? null);
      }
      if (record.eventName !== undefined) {
        record.setEventName(redactText(record.eventName, redaction));
      }
      if (record.severityText !== undefined) {
        record.setSeverityText(redactText(record.severityText, redaction));
      }
      const queued = queuedRecord(
        'logs',
        eventPriority(eventName),
        redactText(record.instrumentationScope.name, redaction),
        record.instrumentationScope.version === undefined
          ? undefined
          : redactText(record.instrumentationScope.version, redaction),
        encodeLogRecord(record),
      );
      if (this.#hooks.transport.enqueue(queued)) {
        // Events are counted only in eventsEmitted, never in both
        // (spec 4.6); total log records is the sum.
        diagnostics.increment(eventName === undefined ? 'logRecordsEmitted' : 'eventsEmitted');
      } else if (this.#hooks.transport.closed) {
        diagnostics.increment('shutdownDropped');
      }
    } catch {
      diagnostics.increment('redactionErrors');
    }
  }

  forceFlush(): Promise<void> {
    return this.#hooks.transport.flush();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
