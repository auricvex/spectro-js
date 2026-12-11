import type { Attributes, AttributeValue } from '../types.js';
import { type RedactionOptions, redactAttributes, redactValue } from './redaction.js';

/**
 * Attribute cleaning: redaction plus caps, in two modes. Spans and logs
 * accept complex values; metric attributes are simple values only, so
 * complex or null values are dropped (and counted) before recording.
 */

export interface CleanAttributesOptions extends RedactionOptions {
  /** `complex` (spans/logs, default) or `simple` (metrics). */
  mode?: 'complex' | 'simple';
}

function isSimpleValue(value: unknown): value is string | number | boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

/**
 * Clean an attribute set for export. In `simple` mode only finite
 * numbers, strings, and booleans survive; anything else is dropped and
 * counted in `attributesTruncated`. Non-finite numbers are dropped in
 * both modes at the top level. Input is never mutated.
 */
export function cleanAttributes(
  attributes: Record<string, unknown> | undefined,
  options: CleanAttributesOptions = {},
): Attributes {
  if (attributes === undefined) {
    return {};
  }
  if (options.mode !== 'simple') {
    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(attributes)) {
      if (typeof value === 'number' && !Number.isFinite(value)) {
        options.diagnostics?.increment('attributesTruncated');
        continue;
      }
      filtered[key] = value;
    }
    return redactAttributes(filtered, options);
  }
  const simple: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!isSimpleValue(value)) {
      options.diagnostics?.increment('attributesTruncated');
      continue;
    }
    simple[key] = value;
  }
  const cleaned = redactAttributes(simple, options);
  // A custom redactor may return a complex value; metrics still get
  // simple values only.
  const result: Attributes = {};
  for (const [key, value] of Object.entries(cleaned)) {
    if (isSimpleValue(value)) {
      result[key] = value;
    } else {
      options.diagnostics?.increment('attributesTruncated');
    }
  }
  return result;
}

/** Clean metric attributes: simple values only, redacted and capped. */
export function cleanMetricAttributes(
  attributes: Record<string, unknown> | undefined,
  options: RedactionOptions = {},
): Attributes {
  return cleanAttributes(attributes, { ...options, mode: 'simple' });
}

/** Clean one attribute value with built-in redaction and caps. */
export function cleanAttributeValue(
  key: string,
  value: unknown,
  options: RedactionOptions = {},
): AttributeValue {
  return redactValue(key, value, options);
}

/** Resource attributes a server may carry; everything else is dropped. */
export const SERVER_RESOURCE_ATTRIBUTE_ALLOWLIST: readonly string[] = [
  'service.name',
  'service.version',
  'deployment.environment.name',
  'spectro.release',
  'telemetry.sdk.name',
  'telemetry.sdk.version',
  'telemetry.sdk.language',
  'process.runtime.name',
  'process.runtime.version',
];

/** Resource attributes a browser may carry; everything else is dropped. */
export const BROWSER_RESOURCE_ATTRIBUTE_ALLOWLIST: readonly string[] = [
  'service.name',
  'service.version',
  'deployment.environment.name',
  'spectro.release',
  'telemetry.sdk.name',
  'telemetry.sdk.version',
  'telemetry.sdk.language',
  'browser.name',
  'browser.version',
  'os.name',
];

export interface FilteredResourceAttributes {
  attributes: Attributes;
  /** Keys dropped because they are outside the allowlist. */
  droppedKeys: string[];
}

/**
 * Allowlist-filter resource attributes. Hostname, process ID,
 * container, and cloud identity attributes never survive, even when a
 * detector or environment variable supplied them. Kept values are
 * redacted and capped like any other attribute.
 */
export function filterResourceAttributes(
  attributes: Record<string, unknown>,
  allowlist: readonly string[],
  options: RedactionOptions = {},
): FilteredResourceAttributes {
  const allowed = new Set(allowlist);
  const kept: Record<string, unknown> = {};
  const droppedKeys: string[] = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (allowed.has(key)) {
      kept[key] = value;
    } else {
      droppedKeys.push(key);
    }
  }
  return { attributes: redactAttributes(kept, options), droppedKeys };
}
