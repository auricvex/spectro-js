import type { Attributes, AttributeValue, Redactor } from '../types.js';
import type { DiagnosticsStore } from './diagnostics.js';
import { redactUrlsInText } from './url.js';

/**
 * Built-in redaction, identical in Node and the browser. Key rules use
 * tokenized matching (never substring), value rules apply to string
 * values regardless of key and to free text, and the custom redactor
 * runs last. Every replacement increments `redactionsApplied`.
 */

export const REDACTED = '[REDACTED]';
export const TRUNCATED = '[TRUNCATED]';
export const CIRCULAR = '[CIRCULAR]';

export const MAX_ATTRIBUTE_COUNT = 128;
export const MAX_STRING_LENGTH = 4096;
export const MAX_DEPTH = 4;
export const MAX_ARRAY_ITEMS = 64;
export const MAX_OBJECT_KEYS = 64;

export interface RedactionOptions {
  /** Redact email addresses everywhere. Default true. */
  redactEmail?: boolean;
  /** Custom redactor, applied after built-ins per attribute. */
  redactor?: Redactor;
  /** Counter sink; redaction is silent about counts without one. */
  diagnostics?: DiagnosticsStore;
}

/**
 * Exact keys that are never key-redacted, checked before token rules.
 * `session.id` is a random tab ID, not a credential; `session.token`
 * and `sessionToken` still redact. Value rules still apply to the
 * value, and a custom redactor may still drop it.
 */
export const REDACTION_ALLOWLIST: ReadonlySet<string> = new Set(['session.id']);

const SENSITIVE_TOKENS: ReadonlySet<string> = new Set([
  'password',
  'passwd',
  'secret',
  'token',
  'authorization',
  'cookie',
  'apikey',
  'privatekey',
  'creditcard',
  'cardnumber',
  'cvv',
  'ssn',
  'auth',
]);

/**
 * Split a key into lowercase tokens on non-alphanumeric separators and
 * camelCase boundaries: `x-api-key`, `api_key`, `apiKey`, and
 * `authToken` all tokenize so the sensitive part is visible.
 */
export function tokenizeKey(key: string): string[] {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return spaced
    .split(/[^A-Za-z0-9]+/)
    .filter((token) => token.length > 0)
    .map((token) => token.toLowerCase());
}

/**
 * True when a key names a secret under tokenized matching. Adjacent
 * tokens are also joined, so `api-key` (`api` + `key`) matches the
 * `apikey` token and `private-key` matches `privatekey`, while
 * unrelated keys merely containing a sensitive substring (for example
 * `author`) do not match.
 */
export function isSensitiveKey(key: string): boolean {
  if (REDACTION_ALLOWLIST.has(key.toLowerCase())) {
    return false;
  }
  const tokens = tokenizeKey(key);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token !== undefined && SENSITIVE_TOKENS.has(token)) {
      return true;
    }
    const next = tokens[index + 1];
    if (token !== undefined && next !== undefined && SENSITIVE_TOKENS.has(token + next)) {
      return true;
    }
  }
  return false;
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

type Count = () => void;

function replaceCounted(
  text: string,
  pattern: RegExp,
  replacement: (match: string, ...groups: string[]) => string,
  count: Count,
): string {
  return text.replace(pattern, (match: string, ...rest: unknown[]) => {
    const groups = rest.slice(0, -2).map((group) => (typeof group === 'string' ? group : ''));
    const replaced = replacement(match, ...groups);
    if (replaced !== match) {
      count();
    }
    return replaced;
  });
}

const PEM_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const BEARER_OR_BASIC = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_WITH_HEADER = /\beyJ[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\b/g;
const JWT_SHAPED = /\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const KEY_VALUE_SECRET =
  /(["']?(?:password|passwd|api[_-]?key|secret|token|authorization|auth|cookie|private[_-]?key|credit[_-]?card|card[_-]?number|cvv|ssn)["']?\s*[:=]\s*)((?:Bearer|Basic)\s+[^\s,;]+|"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const CARD_CANDIDATE = /\b(?:[0-9][ -]?){12,18}[0-9]\b/g;

/**
 * Apply the built-in value rules to a string (an attribute value, a log
 * body, a status message): PEM blocks, Bearer/Basic credentials, JWTs,
 * key=value secrets in free text, card-like numbers passing Luhn,
 * email addresses (unless opted out), and URL query/fragment stripping.
 */
export function redactString(
  value: string,
  options: RedactionOptions = {},
  count: Count = () => {
    options.diagnostics?.increment('redactionsApplied');
  },
): string {
  let result = value;
  result = replaceCounted(result, PEM_BLOCK, () => REDACTED, count);
  result = redactUrlsInText(result, count);
  result = replaceCounted(
    result,
    KEY_VALUE_SECRET,
    (_match, prefix) => `${prefix}${REDACTED}`,
    count,
  );
  result = replaceCounted(
    result,
    BEARER_OR_BASIC,
    (_match, scheme) => `${scheme} ${REDACTED}`,
    count,
  );
  result = replaceCounted(result, JWT_WITH_HEADER, () => REDACTED, count);
  result = replaceCounted(result, JWT_SHAPED, () => REDACTED, count);
  result = replaceCounted(
    result,
    CARD_CANDIDATE,
    (match) => {
      const digits = match.replace(/[^0-9]/g, '');
      return digits.length >= 13 && digits.length <= 19 && luhnValid(digits) ? REDACTED : match;
    },
    count,
  );
  if (options.redactEmail !== false) {
    result = replaceCounted(result, EMAIL, () => REDACTED, count);
  }
  return result;
}

/** Redact free text (log body, message) and cap it at 4096 chars. */
export function redactText(text: string, options: RedactionOptions = {}): string {
  return truncateString(redactString(text, options), options);
}

function truncateString(value: string, options: RedactionOptions): string {
  if (value.length <= MAX_STRING_LENGTH) {
    return value;
  }
  options.diagnostics?.increment('valuesTruncated');
  return value.slice(0, MAX_STRING_LENGTH - TRUNCATED.length) + TRUNCATED;
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

interface WalkState {
  options: RedactionOptions;
  ancestors: Set<object>;
  /** Structural caps only (used for custom-redactor output). */
  capsOnly: boolean;
}

function walk(key: string, value: unknown, depth: number, state: WalkState): AttributeValue {
  const { options } = state;
  if (!state.capsOnly && value !== null && value !== undefined && isSensitiveKey(key)) {
    options.diagnostics?.increment('redactionsApplied');
    return REDACTED;
  }
  if (typeof value === 'string') {
    const redacted = state.capsOnly ? value : redactString(value, options);
    return truncateString(redacted, options);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !isPlainObject(value)
  ) {
    // Date, Error, and other class instances are not attribute
    // values; record their string form, redacted and capped.
    const text =
      value instanceof Date
        ? value.toISOString()
        : value instanceof Error
          ? `${value.name}: ${value.message}`
          : String(value);
    return truncateString(state.capsOnly ? text : redactString(text, options), options);
  }
  if (Array.isArray(value) || (typeof value === 'object' && value !== null)) {
    if (depth > MAX_DEPTH) {
      options.diagnostics?.increment('valuesTruncated');
      return TRUNCATED;
    }
    if (state.ancestors.has(value)) {
      options.diagnostics?.increment('valuesTruncated');
      return CIRCULAR;
    }
    state.ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        const items = value.slice(0, MAX_ARRAY_ITEMS);
        if (value.length > MAX_ARRAY_ITEMS) {
          options.diagnostics?.increment('valuesTruncated');
        }
        return items.map((item) => walk(key, item, depth + 1, state));
      }
      const entries = Object.entries(value as Record<string, unknown>);
      const kept = entries.slice(0, MAX_OBJECT_KEYS);
      if (entries.length > MAX_OBJECT_KEYS) {
        options.diagnostics?.increment('valuesTruncated');
      }
      const result: { [key: string]: AttributeValue } = {};
      for (const [childKey, childValue] of kept) {
        if (childValue === undefined) {
          continue;
        }
        result[childKey] = walk(childKey, childValue, depth + 1, state);
      }
      return result;
    } finally {
      state.ancestors.delete(value);
    }
  }
  // undefined, function, symbol, bigint: not representable as an
  // attribute value. Represented as null inside containers; top-level
  // attributes with such values are dropped by redactAttributes.
  return null;
}

/**
 * Redact one attribute value with built-in rules and caps. Nested
 * object keys are checked individually, recursion stops at depth 4
 * with `[TRUNCATED]`, arrays cap at 64 items, objects at 64 keys,
 * strings at 4096 chars post-redaction, and circular references become
 * `[CIRCULAR]`. The custom redactor is not applied here; it runs per
 * attribute in {@link redactAttributes}.
 */
export function redactValue(
  key: string,
  value: unknown,
  options: RedactionOptions = {},
): AttributeValue {
  return walk(key, value, 1, { options, ancestors: new Set(), capsOnly: false });
}

/** Apply only structural caps to a value (custom-redactor output). */
export function capValue(value: unknown, options: RedactionOptions = {}): AttributeValue {
  return walk('', value, 1, { options, ancestors: new Set(), capsOnly: true });
}

function isRepresentable(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'object'
  );
}

/**
 * Redact a whole attribute set: at most 128 attributes (the rest are
 * dropped and counted in `attributesTruncated`), built-in rules first,
 * then the custom redactor per attribute. A custom redactor returning
 * `undefined` drops the attribute; one that throws also drops it and
 * increments `redactionErrors`. Custom output is re-capped
 * structurally so caps hold no matter what it returns.
 */
export function redactAttributes(
  attributes: Record<string, unknown>,
  options: RedactionOptions = {},
): Attributes {
  const entries = Object.entries(attributes);
  const kept = entries.slice(0, MAX_ATTRIBUTE_COUNT);
  if (entries.length > MAX_ATTRIBUTE_COUNT) {
    options.diagnostics?.increment('attributesTruncated', entries.length - MAX_ATTRIBUTE_COUNT);
  }
  const result: Attributes = {};
  for (const [key, value] of kept) {
    if (key.length === 0 || !isRepresentable(value)) {
      options.diagnostics?.increment('attributesTruncated');
      continue;
    }
    let redacted = redactValue(key, value, options);
    if (options.redactor !== undefined) {
      let custom: AttributeValue | undefined;
      try {
        custom = options.redactor.redact(key, redacted);
      } catch {
        options.diagnostics?.increment('redactionErrors');
        continue;
      }
      if (custom === undefined) {
        continue;
      }
      redacted = capValue(custom, options);
    }
    result[key] = redacted;
  }
  return result;
}
