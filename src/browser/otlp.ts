import type { HrTime } from '@opentelemetry/api';
import type { ReadWriteLogRecord } from '@opentelemetry/sdk-logs';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

/**
 * Minimal OTLP/HTTP JSON encoding for the browser transport (spec
 * 7.6, D38). spectro owns this encoding so byte accounting is exact:
 * every queued record is serialized once, measured in UTF-8 bytes,
 * and final-flush admission is decided against the real envelope.
 * The stock exporter cannot meet the beacon budget rules, so it is
 * not used in the browser.
 */

export type OtlpSignal = 'traces' | 'logs';

/** Final-flush priority: lower is admitted first (spec 7.6). */
export type RecordPriority = 0 | 1 | 2 | 3 | 4;

export const PRIORITY_ERROR: RecordPriority = 0;
export const PRIORITY_NAVIGATION_VITALS: RecordPriority = 1;
export const PRIORITY_LOG: RecordPriority = 2;
export const PRIORITY_SPAN: RecordPriority = 3;
export const PRIORITY_USER_ACTION: RecordPriority = 4;

export interface QueuedRecord {
  signal: OtlpSignal;
  priority: RecordPriority;
  /** Instrumentation scope name/version for envelope grouping. */
  scopeName: string;
  scopeVersion: string | undefined;
  /** The OTLP JSON span/log object, already redacted. */
  payload: Record<string, unknown>;
  /** Exact UTF-8 bytes of JSON.stringify(payload). */
  bytes: number;
  /** Monotonic enqueue order, for stable priority admission. */
  sequence: number;
}

const encoder = new TextEncoder();

/** Exact UTF-8 byte length of a string. */
export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

function anyValue(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    return { stringValue: value };
  }
  if (typeof value === 'boolean') {
    return { boolValue: value };
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((entry) => anyValue(entry)) } };
  }
  if (typeof value === 'object' && value !== null) {
    return {
      kvlistValue: {
        values: Object.entries(value as Record<string, unknown>).map(([key, entry]) => ({
          key,
          value: anyValue(entry),
        })),
      },
    };
  }
  return { stringValue: '' };
}

export function otlpAttributes(
  attributes: Record<string, unknown>,
): Array<{ key: string; value: Record<string, unknown> }> {
  const result: Array<{ key: string; value: Record<string, unknown> }> = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null) {
      continue;
    }
    result.push({ key, value: anyValue(value) });
  }
  return result;
}

function hrTimeToNanoString(time: HrTime): string {
  const [seconds, nanos] = time;
  return (BigInt(seconds) * 1_000_000_000n + BigInt(nanos)).toString();
}

function isValidId(id: string | undefined, length: number): id is string {
  return id !== undefined && id.length === length && /^[0-9a-f]+$/.test(id) && !/^0+$/.test(id);
}

/** Encode one readable span as an OTLP JSON span object. */
export function encodeSpan(span: ReadableSpan): Record<string, unknown> {
  const context = span.spanContext();
  const payload: Record<string, unknown> = {
    traceId: context.traceId,
    spanId: context.spanId,
    name: span.name,
    kind: span.kind + 1,
    startTimeUnixNano: hrTimeToNanoString(span.startTime),
    endTimeUnixNano: hrTimeToNanoString(span.endTime),
    attributes: otlpAttributes(span.attributes as Record<string, unknown>),
    droppedAttributesCount: span.droppedAttributesCount,
    events: span.events.map((event) => ({
      timeUnixNano: hrTimeToNanoString(event.time),
      name: event.name,
      attributes: otlpAttributes((event.attributes ?? {}) as Record<string, unknown>),
      droppedAttributesCount: event.droppedAttributesCount ?? 0,
    })),
    droppedEventsCount: span.droppedEventsCount,
    links: span.links
      .filter((link) => isValidId(link.context.traceId, 32) && isValidId(link.context.spanId, 16))
      .map((link) => ({
        traceId: link.context.traceId,
        spanId: link.context.spanId,
        ...(link.context.traceState === undefined
          ? {}
          : { traceState: link.context.traceState.serialize() }),
        attributes: otlpAttributes((link.attributes ?? {}) as Record<string, unknown>),
        droppedAttributesCount: link.droppedAttributesCount ?? 0,
      })),
    droppedLinksCount: span.droppedLinksCount,
    status: {
      code: span.status.code,
      ...(span.status.message === undefined ? {} : { message: span.status.message }),
    },
  };
  const parent = span.parentSpanContext;
  if (parent !== undefined && isValidId(parent.spanId, 16)) {
    payload['parentSpanId'] = parent.spanId;
  }
  if (context.traceState !== undefined) {
    payload['traceState'] = context.traceState.serialize();
  }
  return payload;
}

/** Encode one log record as an OTLP JSON log object. */
export function encodeLogRecord(record: ReadWriteLogRecord): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    timeUnixNano: hrTimeToNanoString(record.hrTime),
    observedTimeUnixNano: hrTimeToNanoString(record.hrTimeObserved),
    severityNumber: record.severityNumber ?? 9,
    severityText: record.severityText ?? 'INFO',
    body: anyValue(record.body ?? ''),
    attributes: otlpAttributes(record.attributes as Record<string, unknown>),
    droppedAttributesCount: record.droppedAttributesCount,
  };
  if (record.eventName !== undefined) {
    payload['eventName'] = record.eventName;
  }
  const spanContext = record.spanContext;
  if (spanContext !== undefined && isValidId(spanContext.traceId, 32)) {
    payload['traceId'] = spanContext.traceId;
    if (isValidId(spanContext.spanId, 16)) {
      payload['spanId'] = spanContext.spanId;
    }
    payload['flags'] = spanContext.traceFlags;
  }
  return payload;
}

export interface EnvelopeOptions {
  resourceAttributes: Record<string, unknown>;
}

/**
 * Build the OTLP envelope for one signal from queued records,
 * grouping by instrumentation scope. Returns the exact JSON text.
 */
export function buildEnvelope(
  signal: OtlpSignal,
  records: readonly QueuedRecord[],
  options: EnvelopeOptions,
): string {
  const scopes = new Map<string, { name: string; version?: string; items: unknown[] }>();
  for (const record of records) {
    const key = `${record.scopeName}\u0000${record.scopeVersion ?? ''}`;
    let scope = scopes.get(key);
    if (scope === undefined) {
      scope = {
        name: record.scopeName,
        ...(record.scopeVersion === undefined ? {} : { version: record.scopeVersion }),
        items: [],
      };
      scopes.set(key, scope);
    }
    scope.items.push(record.payload);
  }
  const scopeKey = signal === 'traces' ? 'scopeSpans' : 'scopeLogs';
  const itemKey = signal === 'traces' ? 'spans' : 'logRecords';
  const envelope = {
    [signal === 'traces' ? 'resourceSpans' : 'resourceLogs']: [
      {
        resource: { attributes: otlpAttributes(options.resourceAttributes) },
        [scopeKey]: [...scopes.values()].map((scope) => ({
          scope: {
            name: scope.name,
            ...(scope.version === undefined ? {} : { version: scope.version }),
          },
          [itemKey]: scope.items,
        })),
      },
    ],
  };
  return JSON.stringify(envelope);
}

/** Exact byte length of the envelope for these records. */
export function envelopeBytes(
  signal: OtlpSignal,
  records: readonly QueuedRecord[],
  options: EnvelopeOptions,
): number {
  if (records.length === 0) {
    return 0;
  }
  return utf8Bytes(buildEnvelope(signal, records, options));
}

let nextSequence = 0;

/** Wrap an encoded payload as a queued record with exact byte size. */
export function queuedRecord(
  signal: OtlpSignal,
  priority: RecordPriority,
  scopeName: string,
  scopeVersion: string | undefined,
  payload: Record<string, unknown>,
): QueuedRecord {
  nextSequence += 1;
  return {
    signal,
    priority,
    scopeName,
    scopeVersion,
    payload,
    bytes: utf8Bytes(JSON.stringify(payload)),
    sequence: nextSequence,
  };
}

/**
 * Truncate an oversized record once for final-flush admission (spec
 * 7.6): long string attribute values and the log body are cut so the
 * record can fit the combined budget. Returns a new record, or the
 * original when nothing could be cut.
 */
export function truncateRecord(record: QueuedRecord, maxBytes: number): QueuedRecord {
  const payload = JSON.parse(JSON.stringify(record.payload)) as Record<string, unknown>;
  const cut = (value: unknown): unknown => {
    if (typeof value === 'string' && value.length > 512) {
      return `${value.slice(0, 512)}[TRUNCATED]`;
    }
    if (Array.isArray(value)) {
      return value.map((entry) => cut(entry));
    }
    if (typeof value === 'object' && value !== null) {
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        result[key] = key === 'stringValue' ? cut(entry) : entry;
      }
      return result;
    }
    return value;
  };
  if (Array.isArray(payload['attributes'])) {
    payload['attributes'] = (payload['attributes'] as unknown[]).map((entry) => cut(entry));
  }
  if (payload['body'] !== undefined) {
    payload['body'] = cut(payload['body']);
  }
  if (Array.isArray(payload['events'])) {
    payload['events'] = (payload['events'] as Array<Record<string, unknown>>).map((event) => ({
      ...event,
      attributes: Array.isArray(event['attributes'])
        ? (event['attributes'] as unknown[]).map((entry) => cut(entry))
        : event['attributes'],
    }));
  }
  const truncated = queuedRecord(
    record.signal,
    record.priority,
    record.scopeName,
    record.scopeVersion,
    payload,
  );
  truncated.sequence = record.sequence;
  return truncated.bytes <= maxBytes ? truncated : record;
}
