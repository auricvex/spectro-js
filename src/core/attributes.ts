import type { Attributes } from '../types.js';
import { type RedactionOptions, redactAttributes, setOwn } from './redaction.js';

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
  // Keys are read one by one so a throwing getter drops only its own
  // attribute (counted in `redactionErrors`) instead of the whole set.
  let keys: string[];
  try {
    keys = Object.keys(attributes);
  } catch {
    options.diagnostics?.increment('redactionErrors');
    return {};
  }
  const selected: Record<string, unknown> = {};
  for (const key of keys) {
    let value: unknown;
    try {
      value = attributes[key];
    } catch {
      options.diagnostics?.increment('redactionErrors');
      continue;
    }
    if (
      options.mode === 'simple'
        ? !isSimpleValue(value)
        : typeof value === 'number' && !Number.isFinite(value)
    ) {
      options.diagnostics?.increment('attributesTruncated');
      continue;
    }
    setOwn(selected, key, value);
  }
  const cleaned = redactAttributes(selected, options);
  if (options.mode !== 'simple') {
    return cleaned;
  }
  // A custom redactor may return a complex value; metrics still get
  // simple values only.
  const result: Attributes = {};
  for (const [key, value] of Object.entries(cleaned)) {
    if (isSimpleValue(value)) {
      setOwn(result, key, value);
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
  let keys: string[];
  try {
    keys = Object.keys(attributes);
  } catch {
    options.diagnostics?.increment('redactionErrors');
    return { attributes: {}, droppedKeys };
  }
  for (const key of keys) {
    if (!allowed.has(key)) {
      droppedKeys.push(key);
      continue;
    }
    try {
      setOwn(kept, key, attributes[key]);
    } catch {
      options.diagnostics?.increment('redactionErrors');
    }
  }
  return { attributes: redactAttributes(kept, options), droppedKeys };
}
