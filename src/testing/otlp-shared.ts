import type { Attributes, AttributeValue } from '../types.js';

/**
 * OTLP/JSON decoding for the fake upstream. This is a test double, not
 * a validator: it accepts the shapes spectro (and the OpenTelemetry JS
 * exporters) actually emit, plus the protobuf-JSON spellings other
 * SDKs use (`intValue` as a string, int64 timestamps as strings), and
 * throws a descriptive error on anything structurally unusable so a
 * malformed export fails the test instead of silently capturing
 * nothing.
 */

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown, path: string): JsonRecord {
  if (!isRecord(value)) {
    throw new Error(`OTLP payload: expected an object at ${path}`);
  }
  return value;
}

export function asArray(value: unknown, path: string): unknown[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`OTLP payload: expected an array at ${path}`);
  }
  return value;
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** int64 fields arrive as numbers (JS exporter) or strings (proto JSON). */
export function asInt64String(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    return value;
  }
  return undefined;
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function decodeAnyValue(value: unknown): AttributeValue {
  if (!isRecord(value)) {
    return null;
  }
  if (typeof value['stringValue'] === 'string') {
    return value['stringValue'];
  }
  if (value['intValue'] !== undefined) {
    const parsed = asNumber(value['intValue']);
    // Keep unsafe integers as strings rather than silently rounding.
    if (parsed === undefined || !Number.isSafeInteger(parsed)) {
      return String(value['intValue']);
    }
    return parsed;
  }
  if (value['doubleValue'] !== undefined) {
    return asNumber(value['doubleValue']) ?? null;
  }
  if (typeof value['boolValue'] === 'boolean') {
    return value['boolValue'];
  }
  if (typeof value['bytesValue'] === 'string') {
    return value['bytesValue'];
  }
  if (isRecord(value['arrayValue'])) {
    return asArray(value['arrayValue']['values'], 'arrayValue.values').map(decodeAnyValue);
  }
  if (isRecord(value['kvlistValue'])) {
    return decodeAttributes(value['kvlistValue']['values']);
  }
  return null;
}

export function decodeAttributes(value: unknown): Attributes {
  const attributes: Attributes = {};
  for (const entry of asArray(value, 'attributes')) {
    if (!isRecord(entry) || typeof entry['key'] !== 'string') {
      continue;
    }
    attributes[entry['key']] = decodeAnyValue(entry['value']);
  }
  return attributes;
}

export interface ScopeInfo {
  resourceAttributes: Attributes;
  scopeAttributes: Attributes;
  scopeName?: string;
  scopeVersion?: string;
}

export function scopeInfo(resourceEntry: JsonRecord, scopeEntry: JsonRecord): ScopeInfo {
  const resource = isRecord(resourceEntry['resource']) ? resourceEntry['resource'] : {};
  const scope = isRecord(scopeEntry['scope']) ? scopeEntry['scope'] : {};
  const info: ScopeInfo = {
    resourceAttributes: decodeAttributes(resource['attributes']),
    // Retained, not dropped: scope attributes are part of what left
    // the process, so secret checks must be able to see them.
    scopeAttributes: decodeAttributes(scope['attributes']),
  };
  const scopeName = asString(scope['name']);
  if (scopeName !== undefined) {
    info.scopeName = scopeName;
  }
  const scopeVersion = asString(scope['version']);
  if (scopeVersion !== undefined) {
    info.scopeVersion = scopeVersion;
  }
  return info;
}

/** Scope entries under either the current or the legacy key spelling. */
export function scopeEntries(
  resourceEntry: JsonRecord,
  currentKey: string,
  legacyKey: string,
): JsonRecord[] {
  const entries = asArray(resourceEntry[currentKey] ?? resourceEntry[legacyKey], currentKey);
  return entries.map((entry, index) => asRecord(entry, `${currentKey}[${index}]`));
}
