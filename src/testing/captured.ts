import type { Attributes, AttributeValue } from '../types.js';

/**
 * Captured telemetry shapes returned by the testing harness.
 *
 * Records are decoded from OTLP/JSON received by the fake upstream
 * (`startFakeUpstream`), so assertions see exactly what left the
 * process on the wire — after sampling, redaction, and batching —
 * rather than an in-memory view that could diverge from export.
 */

export interface CapturedSpanEvent {
  name: string;
  attributes: Attributes;
  timeUnixNano?: string;
}

export interface CapturedSpanLink {
  traceId: string;
  spanId: string;
  attributes: Attributes;
}

export interface CapturedSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  /** `internal` | `server` | `client` | `producer` | `consumer` | `unspecified`. */
  kind?: string;
  status?: { code: 'unset' | 'ok' | 'error'; message?: string };
  attributes: Attributes;
  events: CapturedSpanEvent[];
  links: CapturedSpanLink[];
  startTimeUnixNano?: string;
  endTimeUnixNano?: string;
  resourceAttributes: Attributes;
  scopeName?: string;
  scopeVersion?: string;
}

export interface CapturedLogRecord {
  /** Lowercase severity: `trace` | `debug` | `info` | `warn` | `error` | `fatal`. */
  level: string;
  message: string;
  attributes: Attributes;
  traceId?: string;
  spanId?: string;
  severityNumber?: number;
  severityText?: string;
  /** Set for browser-style events (`event.name` attribute or OTLP `eventName`). */
  eventName?: string;
  timeUnixNano?: string;
  resourceAttributes: Attributes;
  scopeName?: string;
  scopeVersion?: string;
}

export type CapturedMetricKind = 'gauge' | 'sum' | 'histogram' | 'exponentialHistogram' | 'summary';

export interface CapturedMetric {
  name: string;
  description?: string;
  unit?: string;
  kind: CapturedMetricKind;
  /**
   * The data-point value: `asInt`/`asDouble` for gauge and sum, the
   * recorded `sum` for histogram-like kinds (falling back to `count`
   * when no sum was exported).
   */
  value: number;
  count?: number;
  sum?: number;
  min?: number;
  max?: number;
  bucketCounts?: number[];
  explicitBounds?: number[];
  attributes: Attributes;
  startTimeUnixNano?: string;
  timeUnixNano?: string;
  resourceAttributes: Attributes;
  scopeName?: string;
  scopeVersion?: string;
}

export interface CapturedTelemetry {
  spans: CapturedSpan[];
  /** Log records that are not events. Events live in `events` only. */
  logs: CapturedLogRecord[];
  metrics: CapturedMetric[];
  /** Browser events: log records carrying an event name. */
  events: CapturedLogRecord[];
}

export function emptyCapturedTelemetry(): CapturedTelemetry {
  return { spans: [], logs: [], metrics: [], events: [] };
}

/** Anything the assertion helpers can read captured telemetry from. */
export type CapturedSource = CapturedTelemetry | { captured(): CapturedTelemetry };

export function resolveCaptured(source: CapturedSource): CapturedTelemetry {
  return 'captured' in source && typeof source.captured === 'function'
    ? source.captured()
    : (source as CapturedTelemetry);
}

/**
 * Registry of live fake upstreams, backing `getCapturedTelemetry()`.
 * Internal: upstreams register themselves on start. Closed upstreams
 * stay registered (their captures remain readable) until
 * `clearCapturedTelemetry()` or `resetSpectroForTests()` drops them.
 */
export interface CapturedProvider {
  captured(): CapturedTelemetry;
  clear(): void;
  readonly closed: boolean;
}

const providers = new Set<CapturedProvider>();

export function registerCapturedProvider(provider: CapturedProvider): void {
  providers.add(provider);
}

/** Aggregate captures from every fake upstream started in this process. */
export function aggregateCapturedTelemetry(): CapturedTelemetry {
  const aggregate = emptyCapturedTelemetry();
  for (const provider of providers) {
    const captured = provider.captured();
    aggregate.spans.push(...captured.spans);
    aggregate.logs.push(...captured.logs);
    aggregate.metrics.push(...captured.metrics);
    aggregate.events.push(...captured.events);
  }
  return aggregate;
}

/**
 * Clear captures from every fake upstream and forget closed ones.
 * Open upstreams keep running with empty captures.
 */
export function clearAllCapturedTelemetry(): void {
  for (const provider of [...providers]) {
    provider.clear();
    if (provider.closed) {
      providers.delete(provider);
    }
  }
}

export interface AttributeMatchOptions {
  /** Attribute subset that must deep-equal the record's attributes. */
  attributes?: Attributes;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => deepEqual(item, right[index]))
    );
  }
  if (
    typeof left === 'object' &&
    left !== null &&
    typeof right === 'object' &&
    right !== null &&
    !Array.isArray(left) &&
    !Array.isArray(right)
  ) {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord);
    return (
      leftKeys.length === Object.keys(rightRecord).length &&
      leftKeys.every((key) => key in rightRecord && deepEqual(leftRecord[key], rightRecord[key]))
    );
  }
  return false;
}

function attributesMatch(actual: Attributes, expected: Attributes | undefined): boolean {
  if (expected === undefined) {
    return true;
  }
  return Object.entries(expected).every(([key, value]) => deepEqual(actual[key], value));
}

function describeAvailable(values: string[]): string {
  return values.length === 0 ? '(none captured)' : values.join(', ');
}

/** All captured spans with the given name (or matching the predicate). */
export function findSpans(
  source: CapturedSource,
  nameOrPredicate: string | ((span: CapturedSpan) => boolean),
  options: AttributeMatchOptions = {},
): CapturedSpan[] {
  const predicate =
    typeof nameOrPredicate === 'string'
      ? (span: CapturedSpan) => span.name === nameOrPredicate
      : nameOrPredicate;
  return resolveCaptured(source).spans.filter(
    (span) => predicate(span) && attributesMatch(span.attributes, options.attributes),
  );
}

/**
 * Assert a span was captured and return it. Throws an `Error` listing
 * the captured span names when it is missing, so test failures explain
 * themselves without a debugger.
 */
export function expectSpan(
  source: CapturedSource,
  name: string,
  options: AttributeMatchOptions = {},
): CapturedSpan {
  const [span] = findSpans(source, name, options);
  if (span === undefined) {
    const names = resolveCaptured(source).spans.map((entry) => entry.name);
    throw new Error(
      `expected a captured span named "${name}"` +
        (options.attributes === undefined
          ? ''
          : ` with attributes ${JSON.stringify(options.attributes)}`) +
        `; captured spans: ${describeAvailable(names)}`,
    );
  }
  return span;
}

/** Assert a log record with the given message was captured; returns it. */
export function expectLog(
  source: CapturedSource,
  message: string,
  options: AttributeMatchOptions = {},
): CapturedLogRecord {
  const record = resolveCaptured(source).logs.find(
    (entry) => entry.message === message && attributesMatch(entry.attributes, options.attributes),
  );
  if (record === undefined) {
    const messages = resolveCaptured(source).logs.map((entry) => entry.message);
    throw new Error(
      `expected a captured log record "${message}"; captured logs: ${describeAvailable(messages)}`,
    );
  }
  return record;
}

/** Assert a browser event with the given event name was captured; returns it. */
export function expectEvent(
  source: CapturedSource,
  eventName: string,
  options: AttributeMatchOptions = {},
): CapturedLogRecord {
  const record = resolveCaptured(source).events.find(
    (entry) =>
      entry.eventName === eventName && attributesMatch(entry.attributes, options.attributes),
  );
  if (record === undefined) {
    const names = resolveCaptured(source).events.map((entry) => entry.eventName ?? entry.message);
    throw new Error(
      `expected a captured event "${eventName}"; captured events: ${describeAvailable(names)}`,
    );
  }
  return record;
}

/** Assert a metric data point with the given name was captured; returns it. */
export function expectMetric(
  source: CapturedSource,
  name: string,
  options: AttributeMatchOptions = {},
): CapturedMetric {
  const metric = resolveCaptured(source).metrics.find(
    (entry) => entry.name === name && attributesMatch(entry.attributes, options.attributes),
  );
  if (metric === undefined) {
    const names = resolveCaptured(source).metrics.map((entry) => entry.name);
    throw new Error(
      `expected a captured metric "${name}"; captured metrics: ${describeAvailable(names)}`,
    );
  }
  return metric;
}

/**
 * Assert a secret string appears nowhere in the captured telemetry
 * (attributes, messages, resource attributes — everything). The
 * failure message never echoes the secret itself.
 */
export function expectNoSecretInCapturedTelemetry(source: CapturedSource, secret: string): void {
  if (secret.length === 0) {
    throw new Error('expectNoSecretInCapturedTelemetry requires a non-empty secret');
  }
  const serialized = JSON.stringify(resolveCaptured(source));
  if (serialized.includes(secret)) {
    throw new Error(
      'captured telemetry contains a secret value that must have been redacted before export',
    );
  }
}

/** Re-exported for helper signatures in consumer tests. */
export type { Attributes, AttributeValue };
