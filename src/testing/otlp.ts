import type { CapturedLogRecord, CapturedSpan, CapturedTelemetry } from './captured.js';
import { emptyCapturedTelemetry } from './captured.js';
import { decodeMetricsPayload } from './otlp-metrics.js';
import {
  asArray,
  asInt64String,
  asNumber,
  asRecord,
  asString,
  decodeAnyValue,
  decodeAttributes,
  isRecord,
  type ScopeInfo,
  scopeEntries,
  scopeInfo,
} from './otlp-shared.js';

export { decodeMetricsPayload } from './otlp-metrics.js';

const SPAN_KINDS: Record<number, string> = {
  0: 'unspecified',
  1: 'internal',
  2: 'server',
  3: 'client',
  4: 'producer',
  5: 'consumer',
};

function decodeSpan(raw: unknown, info: ScopeInfo): CapturedSpan {
  const span = asRecord(raw, 'span');
  const status = isRecord(span['status']) ? span['status'] : undefined;
  const statusCode =
    status?.['code'] === 2 || status?.['code'] === 'STATUS_CODE_ERROR'
      ? 'error'
      : status?.['code'] === 1 || status?.['code'] === 'STATUS_CODE_OK'
        ? 'ok'
        : 'unset';
  const captured: CapturedSpan = {
    name: asString(span['name']) ?? '',
    traceId: normalizeId(span['traceId'], 16),
    spanId: normalizeId(span['spanId'], 8),
    attributes: decodeAttributes(span['attributes']),
    events: asArray(span['events'], 'span.events').map((entry) => {
      const event = asRecord(entry, 'span event');
      const decoded: CapturedSpan['events'][number] = {
        name: asString(event['name']) ?? '',
        attributes: decodeAttributes(event['attributes']),
      };
      const time = asInt64String(event['timeUnixNano']);
      if (time !== undefined) {
        decoded.timeUnixNano = time;
      }
      return decoded;
    }),
    links: asArray(span['links'], 'span.links').map((entry) => {
      const link = asRecord(entry, 'span link');
      const decoded: CapturedSpan['links'][number] = {
        traceId: normalizeId(link['traceId'], 16),
        spanId: normalizeId(link['spanId'], 8),
        attributes: decodeAttributes(link['attributes']),
      };
      const linkTraceState = asString(link['traceState']);
      if (linkTraceState !== undefined) {
        decoded.traceState = linkTraceState;
      }
      return decoded;
    }),
    resourceAttributes: info.resourceAttributes,
    scopeAttributes: info.scopeAttributes,
  };
  const parentSpanId = normalizeId(span['parentSpanId'], 8);
  if (parentSpanId.length > 0) {
    captured.parentSpanId = parentSpanId;
  }
  if (typeof span['kind'] === 'number') {
    captured.kind = SPAN_KINDS[span['kind']] ?? 'unspecified';
  } else if (typeof span['kind'] === 'string') {
    captured.kind = span['kind'].replace(/^SPAN_KIND_/, '').toLowerCase();
  }
  if (status !== undefined) {
    captured.status = { code: statusCode };
    const message = asString(status['message']);
    if (message !== undefined) {
      captured.status.message = message;
    }
  }
  const traceState = asString(span['traceState']);
  if (traceState !== undefined) {
    captured.traceState = traceState;
  }
  const start = asInt64String(span['startTimeUnixNano']);
  if (start !== undefined) {
    captured.startTimeUnixNano = start;
  }
  const end = asInt64String(span['endTimeUnixNano']);
  if (end !== undefined) {
    captured.endTimeUnixNano = end;
  }
  if (info.scopeName !== undefined) {
    captured.scopeName = info.scopeName;
  }
  if (info.scopeVersion !== undefined) {
    captured.scopeVersion = info.scopeVersion;
  }
  return captured;
}

export function decodeTracesPayload(payload: unknown): CapturedSpan[] {
  const root = asRecord(payload, 'traces payload');
  const spans: CapturedSpan[] = [];
  for (const resourceEntry of asArray(root['resourceSpans'], 'resourceSpans')) {
    const resource = asRecord(resourceEntry, 'resourceSpans entry');
    for (const scopeEntry of scopeEntries(resource, 'scopeSpans', 'instrumentationLibrarySpans')) {
      const info = scopeInfo(resource, scopeEntry);
      for (const span of asArray(scopeEntry['spans'], 'scopeSpans.spans')) {
        spans.push(decodeSpan(span, info));
      }
    }
  }
  return spans;
}

const SEVERITY_ENUM_NUMBERS: Record<string, number> = {
  SEVERITY_NUMBER_TRACE: 1,
  SEVERITY_NUMBER_DEBUG: 5,
  SEVERITY_NUMBER_INFO: 9,
  SEVERITY_NUMBER_WARN: 13,
  SEVERITY_NUMBER_ERROR: 17,
  SEVERITY_NUMBER_FATAL: 21,
};

function severityNumberFromEnum(value: unknown): number | undefined {
  return typeof value === 'string' ? SEVERITY_ENUM_NUMBERS[value] : undefined;
}

function levelFromSeverity(
  severityNumber: number | undefined,
  severityText: string | undefined,
): string {
  if (severityText !== undefined) {
    return severityText.toLowerCase();
  }
  if (severityNumber === undefined || severityNumber <= 0) {
    return 'info';
  }
  if (severityNumber <= 4) {
    return 'trace';
  }
  if (severityNumber <= 8) {
    return 'debug';
  }
  if (severityNumber <= 12) {
    return 'info';
  }
  if (severityNumber <= 16) {
    return 'warn';
  }
  if (severityNumber <= 20) {
    return 'error';
  }
  return 'fatal';
}

/**
 * Trace/span IDs arrive as hex from the JS exporter and as base64
 * bytes in canonical protobuf JSON. Normalize both to lowercase hex
 * so assertions compare one spelling.
 */
function normalizeId(value: unknown, byteLength: number): string {
  const text = asString(value);
  if (text === undefined) {
    return '';
  }
  if (new RegExp(`^[0-9a-fA-F]{${byteLength * 2}}$`).test(text)) {
    return text.toLowerCase();
  }
  try {
    const binary = atob(text);
    if (binary.length === byteLength) {
      return [...binary].map((char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // Not base64 either; return as-is so the test sees what arrived.
  }
  return text;
}

function isZeroId(value: string | undefined): boolean {
  return value === undefined || /^0+$/.test(value);
}

function decodeLogRecord(
  raw: unknown,
  info: ScopeInfo,
): { record: CapturedLogRecord; isEvent: boolean } {
  const log = asRecord(raw, 'log record');
  const attributes = decodeAttributes(log['attributes']);
  const body = decodeAnyValue(log['body']);
  const severityNumber =
    asNumber(log['severityNumber']) ?? severityNumberFromEnum(log['severityNumber']);
  const severityText = asString(log['severityText']);
  const eventName =
    asString(log['eventName']) ??
    (typeof attributes['event.name'] === 'string' ? attributes['event.name'] : undefined);
  const record: CapturedLogRecord = {
    level: levelFromSeverity(severityNumber, severityText),
    message: typeof body === 'string' ? body : body === null ? '' : JSON.stringify(body),
    attributes,
    resourceAttributes: info.resourceAttributes,
    scopeAttributes: info.scopeAttributes,
  };
  const traceId = normalizeId(log['traceId'], 16);
  if (traceId.length > 0 && !isZeroId(traceId)) {
    record.traceId = traceId;
  }
  const spanId = normalizeId(log['spanId'], 8);
  if (spanId.length > 0 && !isZeroId(spanId)) {
    record.spanId = spanId;
  }
  if (severityNumber !== undefined) {
    record.severityNumber = severityNumber;
  }
  if (severityText !== undefined) {
    record.severityText = severityText;
  }
  if (eventName !== undefined) {
    record.eventName = eventName;
  }
  const time = asInt64String(log['timeUnixNano'] ?? log['observedTimeUnixNano']);
  if (time !== undefined) {
    record.timeUnixNano = time;
  }
  if (info.scopeName !== undefined) {
    record.scopeName = info.scopeName;
  }
  if (info.scopeVersion !== undefined) {
    record.scopeVersion = info.scopeVersion;
  }
  return { record, isEvent: eventName !== undefined };
}

export function decodeLogsPayload(payload: unknown): {
  logs: CapturedLogRecord[];
  events: CapturedLogRecord[];
} {
  const root = asRecord(payload, 'logs payload');
  const logs: CapturedLogRecord[] = [];
  const events: CapturedLogRecord[] = [];
  for (const resourceEntry of asArray(root['resourceLogs'], 'resourceLogs')) {
    const resource = asRecord(resourceEntry, 'resourceLogs entry');
    for (const scopeEntry of scopeEntries(resource, 'scopeLogs', 'instrumentationLibraryLogs')) {
      const info = scopeInfo(resource, scopeEntry);
      for (const entry of asArray(scopeEntry['logRecords'], 'scopeLogs.logRecords')) {
        const { record, isEvent } = decodeLogRecord(entry, info);
        (isEvent ? events : logs).push(record);
      }
    }
  }
  return { logs, events };
}

/** Decode one OTLP/JSON payload for the given signal into captured records. */
export function decodeOtlpPayload(
  signal: 'traces' | 'logs' | 'metrics',
  payload: unknown,
): CapturedTelemetry {
  const captured = emptyCapturedTelemetry();
  if (signal === 'traces') {
    captured.spans = decodeTracesPayload(payload);
  } else if (signal === 'logs') {
    const { logs, events } = decodeLogsPayload(payload);
    captured.logs = logs;
    captured.events = events;
  } else {
    captured.metrics = decodeMetricsPayload(payload);
  }
  return captured;
}
