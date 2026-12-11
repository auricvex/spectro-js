import type { DiagnosticsStore } from '../core/diagnostics.js';
import {
  isSensitiveKey,
  MAX_ARRAY_ITEMS,
  MAX_DEPTH,
  MAX_OBJECT_KEYS,
  MAX_STRING_LENGTH,
  REDACTED,
  redactString,
  TRUNCATED,
} from '../core/redaction.js';

/**
 * OTLP/JSON attribute canonicalization for the relay (spec section
 * 8.5): identity stripping at every level, duplicate-key rejection,
 * session-id shape enforcement, and the full section 6.6 redaction
 * rule set re-applied server-side over nested `AnyValue` structures.
 * Redaction primitives and caps come from the shared core, so the
 * relay redacts exactly as the client was supposed to; the walk here
 * preserves OTLP value types (int vs double vs bytes) that the
 * core's plain attribute values cannot represent.
 */

export type RelaySchemaErrorCode =
  | 'schema_violation'
  | 'duplicate_attribute_keys'
  | 'record_cap_exceeded';

export class RelaySchemaError extends Error {
  readonly code: RelaySchemaErrorCode;

  constructor(code: RelaySchemaErrorCode) {
    super(code);
    this.name = 'RelaySchemaError';
    this.code = code;
  }
}

export function schemaViolation(): never {
  throw new RelaySchemaError('schema_violation');
}

/** Mutable per-request canonicalization state and CPU budgets. */
export interface CanonicalizeContext {
  diagnostics: DiagnosticsStore;
  /** Raw attribute entries seen, including nested kvlist entries. */
  totalAttributes: number;
  /** Raw AnyValue nodes seen; bounds validation work per request. */
  totalValueNodes: number;
}

export const MAX_ATTRIBUTES_PER_LIST = 128;
export const MAX_ATTRIBUTE_KEY_LENGTH = 256;
export const MAX_STRING_VALUE_LENGTH = 8192;
export const MAX_TOTAL_ATTRIBUTES = 20_000;
/**
 * Implementation bound under the spec's total-attribute cap: array
 * elements are not attributes, so without a node budget a 1 MiB body
 * of tiny array values could force unbounded validation work. The
 * bound is far above anything the browser client can emit (50
 * records, 128 attributes, 64-item arrays).
 */
export const MAX_TOTAL_VALUE_NODES = 250_000;

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function requireRecord(value: unknown): JsonRecord {
  if (!isRecord(value)) {
    schemaViolation();
  }
  return value;
}

export function optionalArray(value: unknown): unknown[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    schemaViolation();
  }
  return value;
}

/**
 * Identity keys a client may never assert (spec section 8.5):
 * `user.id`, the relay's own subject stamp, and every `service.*`
 * key. Stripped at resource, scope, span, log, event, and link
 * level, and inside nested kvlist values.
 */
export function isIdentityKey(key: string): boolean {
  // Case and separator variants are the same identity claim to any
  // downstream that normalizes keys, so they are stripped too:
  // `User.Id`, `user_id`, and `Service.Name` never pass.
  const normalized = key.toLowerCase().replace(/[_-]/g, '.');
  return (
    normalized === 'user.id' ||
    normalized === 'spectro.relay.subject.id' ||
    normalized.startsWith('service.')
  );
}

/**
 * True when an attribute key itself carries data the value rules
 * would redact (email, `token=...`, card number, URL query) or
 * control characters. Such attributes are dropped: forwarding the
 * key while redacting the value would leak through the key.
 */
function isUnsafeKey(key: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are the point
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    return true;
  }
  return redactString(key, {}) !== key;
}

const UUID_SHAPE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function truncateCounted(text: string, maxLength: number, ctx: CanonicalizeContext): string {
  if (text.length <= maxLength) {
    return text;
  }
  ctx.diagnostics.increment('valuesTruncated');
  return text.slice(0, maxLength - TRUNCATED.length) + TRUNCATED;
}

/**
 * Redact free text (span/event names, status messages, severity
 * text) with the core value rules, then cap its length. Names use
 * the section 8.5 string cap (8192); messages use the section 6.6
 * free-text cap (4096), matching log bodies.
 */
export function redactFreeText(text: string, maxLength: number, ctx: CanonicalizeContext): string {
  return truncateCounted(redactString(text, { diagnostics: ctx.diagnostics }), maxLength, ctx);
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const BASE64_SHAPE = /^[A-Za-z0-9+/]*={0,2}$/;

function canonicalIntValue(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      schemaViolation();
    }
    return String(value);
  }
  if (typeof value === 'string' && /^-?(0|[1-9][0-9]*)$/.test(value)) {
    const parsed = BigInt(value);
    if (parsed < INT64_MIN || parsed > INT64_MAX) {
      schemaViolation();
    }
    return value;
  }
  return schemaViolation();
}

function canonicalDoubleValue(value: unknown): number | string {
  if (typeof value === 'number') {
    // JSON.parse turns 1e999 into Infinity; proto JSON spells the
    // non-finite doubles as strings, and only those spellings pass.
    if (!Number.isFinite(value)) {
      schemaViolation();
    }
    return value;
  }
  if (value === 'NaN' || value === 'Infinity' || value === '-Infinity') {
    return value;
  }
  return schemaViolation();
}

const ANY_VALUE_VARIANTS = [
  'stringValue',
  'boolValue',
  'intValue',
  'doubleValue',
  'arrayValue',
  'kvlistValue',
  'bytesValue',
] as const;

/**
 * Validate and redact one OTLP `AnyValue`, returning its canonical
 * form. Unknown fields are dropped; more than one variant present
 * is ambiguity and rejected. `key` is the owning attribute key (or
 * '' for a log body), used for the core sensitive-key rules.
 */
export function canonicalizeAnyValue(
  key: string,
  raw: unknown,
  ctx: CanonicalizeContext,
  depth = 1,
): JsonRecord {
  ctx.totalValueNodes += 1;
  if (ctx.totalValueNodes > MAX_TOTAL_VALUE_NODES) {
    schemaViolation();
  }
  const value = requireRecord(raw);
  if (key.length > 0 && isSensitiveKey(key)) {
    ctx.diagnostics.increment('redactionsApplied');
    return { stringValue: REDACTED };
  }
  const present = ANY_VALUE_VARIANTS.filter((variant) => value[variant] !== undefined);
  if (present.length > 1) {
    schemaViolation();
  }
  const variant = present[0];
  if (variant === undefined) {
    // Empty AnyValue is OTLP null; unknown-only fields drop to it.
    return {};
  }
  const inner = value[variant];
  switch (variant) {
    case 'stringValue': {
      if (typeof inner !== 'string') {
        schemaViolation();
      }
      return {
        stringValue: truncateCounted(
          redactString(inner, { diagnostics: ctx.diagnostics }),
          MAX_STRING_LENGTH,
          ctx,
        ),
      };
    }
    case 'boolValue': {
      if (typeof inner !== 'boolean') {
        schemaViolation();
      }
      return { boolValue: inner };
    }
    case 'intValue':
      return { intValue: canonicalIntValue(inner) };
    case 'doubleValue':
      return { doubleValue: canonicalDoubleValue(inner) };
    case 'bytesValue': {
      // Opaque bytes cannot be value-redacted, and the browser
      // client never emits them. Forwarding them would be a
      // base64 exfiltration channel straight through redaction, so
      // a well-formed value is replaced, never forwarded.
      if (
        typeof inner !== 'string' ||
        inner.length > MAX_STRING_VALUE_LENGTH ||
        inner.length % 4 !== 0 ||
        !BASE64_SHAPE.test(inner)
      ) {
        schemaViolation();
      }
      ctx.diagnostics.increment('redactionsApplied');
      return { stringValue: REDACTED };
    }
    case 'arrayValue': {
      const holder = requireRecord(inner);
      const values = optionalArray(holder['values']);
      if (depth > MAX_DEPTH) {
        ctx.diagnostics.increment('valuesTruncated');
        return { stringValue: TRUNCATED };
      }
      if (values.length > MAX_ARRAY_ITEMS) {
        ctx.diagnostics.increment('valuesTruncated', values.length - MAX_ARRAY_ITEMS);
      }
      const kept: JsonRecord[] = [];
      for (let index = 0; index < values.length; index += 1) {
        // Every element is validated (and budgeted) even past the
        // kept cap, so a hostile tail cannot hide unvalidated work.
        const canonical = canonicalizeAnyValue(key, values[index], ctx, depth + 1);
        if (index < MAX_ARRAY_ITEMS) {
          kept.push(canonical);
        }
      }
      return { arrayValue: { values: kept } };
    }
    case 'kvlistValue': {
      const holder = requireRecord(inner);
      const values = optionalArray(holder['values']);
      if (depth > MAX_DEPTH) {
        ctx.diagnostics.increment('valuesTruncated');
        return { stringValue: TRUNCATED };
      }
      const entries = canonicalizeAttributeList(values, ctx, { nested: true, depth });
      if (entries.length > MAX_OBJECT_KEYS) {
        ctx.diagnostics.increment('valuesTruncated', entries.length - MAX_OBJECT_KEYS);
      }
      return { kvlistValue: { values: entries.slice(0, MAX_OBJECT_KEYS) } };
    }
  }
}

export interface AttributeListOptions {
  /** Resource level: only these keys may pass (spec section 8.5). */
  allowlist?: ReadonlySet<string>;
  /** Extra keys stripped before the duplicate check (stamped identity). */
  stripKeys?: ReadonlySet<string>;
  /** Nested kvlist: the 128-per-list cap does not apply (64 kept). */
  nested?: boolean;
  /** Nesting depth of the owning value; threaded so the depth cap
   * cannot be reset by alternating kvlist and attribute lists. */
  depth?: number;
}

export interface CanonicalAttribute {
  key: string;
  value: JsonRecord;
}

/**
 * Validate, strip, deduplicate, and redact one OTLP attribute list.
 * Identity stripping, allowlist filtering, and malformed
 * `session.id` removal all happen before the duplicate check, per
 * spec: ambiguity among surviving keys is a 400, never last-wins.
 */
export function canonicalizeAttributeList(
  raw: unknown,
  ctx: CanonicalizeContext,
  options: AttributeListOptions = {},
): CanonicalAttribute[] {
  const list = optionalArray(raw);
  if (options.nested !== true && list.length > MAX_ATTRIBUTES_PER_LIST) {
    schemaViolation();
  }
  ctx.totalAttributes += list.length;
  if (ctx.totalAttributes > MAX_TOTAL_ATTRIBUTES) {
    schemaViolation();
  }
  const seen = new Set<string>();
  const result: CanonicalAttribute[] = [];
  for (const entry of list) {
    const record = requireRecord(entry);
    const key = record['key'];
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_ATTRIBUTE_KEY_LENGTH) {
      schemaViolation();
    }
    const rawValue = record['value'] === undefined ? {} : record['value'];
    if (
      isIdentityKey(key) ||
      options.stripKeys?.has(key) === true ||
      (options.allowlist !== undefined && !options.allowlist.has(key))
    ) {
      ctx.diagnostics.increment('redactionsApplied');
      continue;
    }
    if (isUnsafeKey(key)) {
      ctx.diagnostics.increment('redactionsApplied');
      continue;
    }
    const canonicalKey = key.toLowerCase() === 'session.id' ? 'session.id' : key;
    if (canonicalKey === 'session.id') {
      const sessionValue = isRecord(rawValue) ? rawValue['stringValue'] : undefined;
      if (typeof sessionValue !== 'string' || !UUID_SHAPE.test(sessionValue)) {
        ctx.diagnostics.increment('redactionsApplied');
        continue;
      }
      if (seen.has(canonicalKey)) {
        throw new RelaySchemaError('duplicate_attribute_keys');
      }
      seen.add(canonicalKey);
      result.push({ key: canonicalKey, value: { stringValue: sessionValue.toLowerCase() } });
      continue;
    }
    if (options.allowlist !== undefined) {
      // Allowlisted resource values are identity-adjacent strings;
      // a non-string form is stripped, never forwarded.
      const stringValue = isRecord(rawValue) ? rawValue['stringValue'] : undefined;
      if (typeof stringValue !== 'string') {
        ctx.diagnostics.increment('redactionsApplied');
        continue;
      }
    }
    if (seen.has(canonicalKey)) {
      throw new RelaySchemaError('duplicate_attribute_keys');
    }
    seen.add(canonicalKey);
    result.push({
      key: canonicalKey,
      value: canonicalizeAnyValue(canonicalKey, rawValue, ctx, (options.depth ?? 0) + 1),
    });
  }
  return result;
}
