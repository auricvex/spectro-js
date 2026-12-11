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
import { isDroppedTrace, markDroppedTrace } from '../core/dropped-traces.js';
import { type RedactionOptions, redactText } from '../core/redaction.js';
import { evaluateSampling, type SamplerMode } from '../core/sampling.js';
import type { Attributes, SamplingRule } from '../types.js';
import type { BoundedBatchQueue } from './queue.js';

/**
 * Sampler adapter and span/log processors (spec sections 6.1, 6.5,
 * 6.6; D35/D36). Redaction runs in `onEnd`/`onEmit` by in-place
 * mutation, fail-closed: if mutation throws, the record is dropped
 * and counted, never forwarded. This intercepts every path —
 * manual spans, framework-native spans, and escape-hatch telemetry —
 * including attributes, events, links, and status set late.
 */

export interface SamplerAdapterOptions {
  ratio: number;
  forceKeep: readonly SamplingRule[];
  mode: SamplerMode;
  diagnostics: DiagnosticsStore;
  /**
   * Relay path prefixes (the configured relay path, plus the
   * base-prefixed form). Native spans for relay traffic are
   * dropped, never exported as application traces (spec 10.3).
   */
  relayPathPrefixes?: readonly string[];
}

/**
 * True when a span's route/path attributes place it under a relay
 * prefix: exact prefix or prefix plus a path boundary, so a route
 * like `/__spectro-admin` is application traffic, not relay
 * traffic. `http.route` is the base-stripped pattern; `url.path`
 * and `http.target` include any configured base, which is why
 * both prefix forms are checked against every attribute.
 *
 * SvelteKit's native root span carries `http.route: 'unknown'`
 * for relay requests (no route matched the reserved prefix) and
 * the concrete path only inside `http.url` — there is no
 * `url.path`. The full-URL attributes (`http.url`, `url.full`)
 * are therefore parsed and their pathname checked too; without
 * that, the root span leaks as an application trace.
 */
export function isRelayPrefixedSpan(
  attributes: Record<string, unknown>,
  prefixes: readonly string[] | undefined,
): boolean {
  if (prefixes === undefined || prefixes.length === 0) {
    return false;
  }
  for (const key of ['http.route', 'url.path', 'http.target'] as const) {
    const value = attributes[key];
    if (typeof value !== 'string') {
      continue;
    }
    const path = value.split(/[?#]/)[0] ?? value;
    for (const prefix of prefixes) {
      if (path === prefix || path.startsWith(`${prefix}/`)) {
        return true;
      }
    }
  }
  for (const key of ['http.url', 'url.full'] as const) {
    const value = attributes[key];
    if (typeof value !== 'string') {
      continue;
    }
    let path: string;
    try {
      path = new URL(value).pathname;
    } catch {
      continue;
    }
    for (const prefix of prefixes) {
      if (path === prefix || path.startsWith(`${prefix}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * True when spectro's SvelteKit `handle` stamped the span as
 * relay or prerender traffic. The stamp covers spans whose
 * attributes do not reveal the relay path (sequenced/load/auth
 * children) and every sampler mode: the processor drops stamped
 * spans even when a non-parent-based sampler sampled them.
 */
export function isDroppedStampedSpan(attributes: Record<string, unknown>): boolean {
  return attributes['spectro.relay'] === true || attributes['spectro.prerender'] === true;
}

/**
 * Adapt core sampling decisions to the OTel Sampler interface.
 * Wrap the result in `createAlwaysRecordSampler` (D36) so
 * sampled-out spans are still recorded in memory (flags stay 0)
 * and the processor can count them and emit error logs.
 */
export class SpectroSampler implements Sampler {
  readonly #options: SamplerAdapterOptions;

  constructor(options: SamplerAdapterOptions) {
    this.#options = options;
  }

  shouldSample(
    parentContext: Context,
    traceId: string,
    spanName: string,
    _spanKind: SpanKind,
    attributes: OtelAttributes,
    _links: Link[],
  ): SamplingResult {
    const { diagnostics } = this.#options;
    diagnostics.increment('spansStarted');
    const parentSpanForDrop = trace.getSpan(parentContext);
    const parentAttributes = (
      parentSpanForDrop as { attributes?: Record<string, unknown> } | undefined
    )?.attributes;
    if (
      isDroppedStampedSpan(attributes as Record<string, unknown>) ||
      isRelayPrefixedSpan(attributes as Record<string, unknown>, this.#options.relayPathPrefixes) ||
      isDroppedTrace(traceId) ||
      (parentAttributes !== undefined &&
        (isDroppedStampedSpan(parentAttributes) ||
          isRelayPrefixedSpan(parentAttributes, this.#options.relayPathPrefixes)))
    ) {
      // Relay/prerender traffic is not application traffic: the
      // native root span is sampled out here and the whole trace
      // is marked dropped, so sequenced/load/auth children stay
      // out of the export even under a non-parent-based sampler
      // (`always_on`, `traceidratio`) that ignores the unsampled
      // parent (spec 10.3). Counted once, here; the processor
      // recognises the same marks and does not count or
      // error-log the span again.
      markDroppedTrace(traceId);
      diagnostics.increment('spansSampledOut');
      return { decision: SamplingDecision.NOT_RECORD };
    }
    let decision: ReturnType<typeof evaluateSampling>;
    try {
      const parentSpan = trace.getSpan(parentContext);
      const parentSpanContext = parentSpan?.spanContext();
      const parent =
        parentSpanContext !== undefined &&
        /^[0-9a-f]{32}$/.test(parentSpanContext.traceId) &&
        !/^0+$/.test(parentSpanContext.traceId)
          ? {
              sampled: (parentSpanContext.traceFlags & TraceFlags.SAMPLED) !== 0,
              isRemote: parentSpanContext.isRemote === true,
            }
          : undefined;
      decision = evaluateSampling({
        spanName,
        attributes: attributes as Record<string, unknown>,
        ratio: this.#options.ratio,
        forceKeep: this.#options.forceKeep,
        mode: this.#options.mode,
        traceId,
        ...(parent === undefined ? {} : { parent }),
      });
    } catch {
      // A sampler must never throw into application code; fail closed.
      decision = { sampled: false, forceKept: false, reason: 'ratio-out' };
    }
    if (!decision.sampled) {
      diagnostics.increment('spansSampledOut');
    } else if (decision.forceKept) {
      diagnostics.increment('spansForceKept');
    }
    return {
      decision: decision.sampled
        ? SamplingDecision.RECORD_AND_SAMPLED
        : SamplingDecision.NOT_RECORD,
    };
  }

  toString(): string {
    return `SpectroSampler{mode=${this.#options.mode},ratio=${this.#options.ratio}}`;
  }
}

export interface ProcessorSharedOptions {
  diagnostics: DiagnosticsStore;
  redaction: RedactionOptions;
  /** Effective enabled state, checked per record. */
  isEnabled: () => boolean;
}

export interface SpanProcessorOptions extends ProcessorSharedOptions {
  queue: BoundedBatchQueue<ReadableSpan>;
  /** Relay path prefixes whose spans never export (spec 10.3). */
  relayPathPrefixes?: readonly string[];
  /**
   * Emit the error log for an error-status span (spec 6.5). Called
   * after redaction, with redacted values, for sampled and
   * sampled-out spans alike; precedence is enforced by the logger.
   */
  onErrorSpan: (span: ReadableSpan) => void;
}

interface MutableSpan {
  name: string;
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes?: Record<string, unknown> }>;
  links: Array<{ attributes?: Record<string, unknown> }>;
  status: { code: SpanStatusCode; message?: string };
}

export class SpectroSpanProcessor implements SpanProcessor {
  readonly #options: SpanProcessorOptions;

  constructor(options: SpanProcessorOptions) {
    this.#options = options;
  }

  onStart(_span: Span, _parentContext: Context): void {
    // Sampling already counted the span; nothing to do at start.
  }

  onEnd(span: ReadableSpan): void {
    const { diagnostics } = this.#options;
    try {
      if (
        isDroppedStampedSpan(span.attributes as Record<string, unknown>) ||
        isRelayPrefixedSpan(
          span.attributes as Record<string, unknown>,
          this.#options.relayPathPrefixes,
        ) ||
        isDroppedTrace(span.spanContext().traceId)
      ) {
        // Relay/prerender span (spec 10.3): never exported, never
        // error-logged. Mark the trace so children ending later
        // drop too, whatever the sampler decided. The sampler
        // already counted the span in spansSampledOut when the
        // mark was visible at span start; a sampled span here
        // means it only became visible late (the handle stamp),
        // so count the drop now — exactly once either way.
        markDroppedTrace(span.spanContext().traceId);
        if ((span.spanContext().traceFlags & TraceFlags.SAMPLED) !== 0) {
          diagnostics.increment('spansSampledOut');
        }
        return;
      }
      if (!this.#options.isEnabled()) {
        // Enabled off: spans are sampled out at the processor so
        // traced() and context propagation keep working (6.9).
        diagnostics.increment('consentDropped');
        if (span.status.code === SpanStatusCode.ERROR) {
          this.#emitErrorLog(span);
        }
        return;
      }
      const sampled = (span.spanContext().traceFlags & TraceFlags.SAMPLED) !== 0;
      if (!sampled) {
        // Already counted in spansSampledOut by the sampler. An
        // error completion still emits its error log (6.5).
        if (span.status.code === SpanStatusCode.ERROR) {
          this.#emitErrorLog(span);
        }
        return;
      }
      if (!this.#redactSpan(span)) {
        return;
      }
      if (span.status.code === SpanStatusCode.ERROR) {
        this.#emitErrorLog(span);
      }
      if (!this.#options.queue.enqueue(span)) {
        if (this.#options.queue.closed) {
          diagnostics.increment('shutdownDropped');
        }
        // Queue-full drops are counted by the queue callback.
      }
    } catch {
      diagnostics.increment('redactionErrors');
    }
  }

  #emitErrorLog(span: ReadableSpan): void {
    try {
      this.#options.onErrorSpan(span);
    } catch {
      // Error logging must never break span completion.
    }
  }

  /**
   * Redact in place: name, attributes, event names/attributes, link
   * attributes, status message. Returns false (drop, counted) when
   * mutation fails — fail-closed, never forward unredacted (D35).
   */
  #redactSpan(span: ReadableSpan): boolean {
    const { diagnostics, redaction } = this.#options;
    try {
      const mutable = span as unknown as MutableSpan;
      mutable.name = redactText(span.name, redaction);
      mutable.attributes = cleanAttributes(
        span.attributes as Record<string, unknown>,
        redaction,
      ) as Record<string, unknown>;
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
    return this.#options.queue.flush();
  }

  shutdown(): Promise<void> {
    this.#options.queue.close();
    return this.#options.queue.flush();
  }
}

export interface LogProcessorOptions extends ProcessorSharedOptions {
  queue: BoundedBatchQueue<ReadWriteLogRecord>;
}

export class SpectroLogProcessor implements LogRecordProcessor {
  readonly #options: LogProcessorOptions;

  constructor(options: LogProcessorOptions) {
    this.#options = options;
  }

  onEmit(record: ReadWriteLogRecord, _context?: Context): void {
    const { diagnostics, redaction } = this.#options;
    try {
      if (!this.#options.isEnabled()) {
        diagnostics.increment('consentDropped');
        return;
      }
      // Redact via the public setters (D35): body, attributes, and
      // event name. The setter cannot delete (undefined is a no-op
      // in the SDK), so keys the cleaning dropped are deleted from
      // the attributes object in place, like span mutation; if a
      // key survives deletion the record is dropped fail-closed.
      const cleaned: Attributes = cleanAttributes(
        record.attributes as Record<string, unknown>,
        redaction,
      );
      const mutableAttributes = record.attributes as Record<string, unknown>;
      for (const key of Object.keys(record.attributes)) {
        // Object.hasOwn, never the in operator: prototype keys
        // (toString, constructor, __proto__) are "in" every plain
        // object, so in would keep a dropped secret under such a key.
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
      if (this.#options.queue.enqueue(record)) {
        diagnostics.increment('logRecordsEmitted');
      } else if (this.#options.queue.closed) {
        diagnostics.increment('shutdownDropped');
      }
      // Queue-full drops are counted by the queue callback.
    } catch {
      diagnostics.increment('redactionErrors');
    }
  }

  forceFlush(): Promise<void> {
    return this.#options.queue.flush();
  }

  shutdown(): Promise<void> {
    this.#options.queue.close();
    return this.#options.queue.flush();
  }
}
