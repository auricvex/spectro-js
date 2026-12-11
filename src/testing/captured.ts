import { redactAttributes, redactString } from '../core/redaction.js';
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
  /** W3C tracestate carried by the link, when present on the wire. */
  traceState?: string;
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
  /** W3C tracestate carried by the span, when present on the wire. */
  traceState?: string;
  resourceAttributes: Attributes;
  /** Instrumentation-scope attributes, retained so secret checks cover them. */
  scopeAttributes: Attributes;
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
  /** Instrumentation-scope attributes, retained so secret checks cover them. */
  scopeAttributes: Attributes;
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
  /** Instrumentation-scope attributes, retained so secret checks cover them. */
  scopeAttributes: Attributes;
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

/**
 * The provider registry lives on `globalThis` under a `Symbol.for`
 * key, like the instance registry, so duplicate copies of this module
 * (HMR, duplicated bundles, symlinked workspaces) share one registry:
 * an upstream started through one copy is visible to — and cleared
 * by — `getCapturedTelemetry()` / `resetSpectroForTests()` imported
 * from another.
 */
const PROVIDERS_KEY = Symbol.for('@auricvex/spectro/testing/captured-providers');

function providers(): Set<CapturedProvider> {
  const registry = globalThis as Record<symbol, unknown>;
  const existing = registry[PROVIDERS_KEY];
  if (existing instanceof Set) {
    return existing as Set<CapturedProvider>;
  }
  const created = new Set<CapturedProvider>();
  registry[PROVIDERS_KEY] = created;
  return created;
}

export function registerCapturedProvider(provider: CapturedProvider): void {
  providers().add(provider);
}

/** Aggregate captures from every fake upstream started in this process. */
export function aggregateCapturedTelemetry(): CapturedTelemetry {
  const aggregate = emptyCapturedTelemetry();
  for (const provider of providers()) {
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
  const registered = providers();
  for (const provider of [...registered]) {
    provider.clear();
    if (provider.closed) {
      registered.delete(provider);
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

/**
 * Failure messages end up in CI logs, so captured values are never
 * echoed verbatim: each value runs through the built-in value
 * redaction (credential patterns, emails, URL queries) and is
 * truncated, and the list itself is capped. A secret that leaked
 * into a span name or log message must not leak again through the
 * assertion that was supposed to catch it.
 */
const PREVIEW_MAX_LENGTH = 80;
const PREVIEW_MAX_ITEMS = 10;

function previewValue(value: string): string {
  const redacted = redactString(value);
  return redacted.length <= PREVIEW_MAX_LENGTH
    ? redacted
    : `${redacted.slice(0, PREVIEW_MAX_LENGTH - 1)}…`;
}

function describeAvailable(values: string[]): string {
  if (values.length === 0) {
    return '(none captured)';
  }
  const shown = values.slice(0, PREVIEW_MAX_ITEMS).map(previewValue);
  const hidden = values.length - shown.length;
  return shown.join(', ') + (hidden > 0 ? `, …and ${hidden} more` : '');
}

function previewAttributes(attributes: Attributes): string {
  return previewValue(JSON.stringify(redactAttributes(attributes)));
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
      `expected a captured span named "${previewValue(name)}"` +
        (options.attributes === undefined
          ? ''
          : ` with attributes ${previewAttributes(options.attributes)}`) +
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
      `expected a captured log record "${previewValue(message)}"` +
        (options.attributes === undefined
          ? ''
          : ` with attributes ${previewAttributes(options.attributes)}`) +
        `; captured logs: ${describeAvailable(messages)}`,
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
      `expected a captured event "${previewValue(eventName)}"; ` +
        `captured events: ${describeAvailable(names)}`,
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
      `expected a captured metric "${previewValue(name)}"; ` +
        `captured metrics: ${describeAvailable(names)}`,
    );
  }
  return metric;
}

/**
 * Recursive search over decoded values: every string (keys included)
 * in the captured records is checked as-is. Searching the decoded
 * values — not a JSON serialization — is what catches secrets
 * containing quotes, backslashes, or control characters, which JSON
 * escaping would disguise from a substring search over serialized
 * text (a false pass). Cycle-safe.
 */
function containsSecret(value: unknown, secret: string, seen: Set<object>): boolean {
  if (typeof value === 'string') {
    return value.includes(secret);
  }
  if (typeof value !== 'object' || value === null || seen.has(value)) {
    return false;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.some((entry) => containsSecret(entry, secret, seen));
    }
    return Object.entries(value).some(
      ([key, entry]) => key.includes(secret) || containsSecret(entry, secret, seen),
    );
  } finally {
    seen.delete(value);
  }
}

/**
 * Assert a secret string appears nowhere in the captured telemetry:
 * span/log/metric/event names, messages, attributes (record,
 * resource, and instrumentation-scope), span events and links,
 * tracestate, and — when the source is a fake upstream — the
 * captured requests, including their headers and paths. Pass the
 * upstream itself (not `getCapturedTelemetry()`, which aggregates
 * records only) to cover request headers. The failure message never
 * echoes the secret itself.
 */
export function expectNoSecretInCapturedTelemetry(source: CapturedSource, secret: string): void {
  if (secret.length === 0) {
    throw new Error('expectNoSecretInCapturedTelemetry requires a non-empty secret');
  }
  const seen = new Set<object>();
  const requests = (source as { requests?: unknown }).requests;
  if (
    containsSecret(resolveCaptured(source), secret, seen) ||
    (requests !== undefined && containsSecret(requests, secret, seen))
  ) {
    throw new Error(
      'captured telemetry contains a secret value that must have been redacted before export',
    );
  }
}

/** Re-exported for helper signatures in consumer tests. */
export type { Attributes, AttributeValue };
