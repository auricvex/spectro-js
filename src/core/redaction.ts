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

// Tokenized sensitive names. Beyond the spec list, concatenated
// compounds (`clientsecret`, `accesstoken`, `authtoken`,
// `userpassword`) and common credential names (`pwd`, `passphrase`,
// `credentials`, `encryptionkey`, `signingkey`, `accesskey`, `bearer`,
// `jwt`, `otp`) are included as a spec-consistent extension (spec
// section 6.6): tokenized matching still never matches substrings, so
// `author` and `authority` stay clean.
const SENSITIVE_TOKENS: ReadonlySet<string> = new Set([
  'password',
  'passwd',
  'pwd',
  'passphrase',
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
  'credentials',
  'credential',
  'encryptionkey',
  'signingkey',
  'accesskey',
  'bearer',
  'jwt',
  'otp',
  'clientsecret',
  'accesstoken',
  'authtoken',
  'userpassword',
]);

/** Strip a trailing digit run: `token1` and `apiKey2` name secrets too. */
function stripTrailingDigits(token: string): string {
  return token.replace(/[0-9]+$/, '');
}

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
  const tokens = tokenizeKey(key).map(stripTrailingDigits);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token !== undefined && token.length > 0 && SENSITIVE_TOKENS.has(token)) {
      return true;
    }
    const next = tokens[index + 1];
    if (
      token !== undefined &&
      next !== undefined &&
      next.length > 0 &&
      SENSITIVE_TOKENS.has(token + next)
    ) {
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

// PEM and PGP private-key blocks (`BEGIN PGP PRIVATE KEY BLOCK`
// included), to the matching END line or end of text.
const PEM_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
// Bearer tokens may contain colons; Basic credentials are base64.
const BEARER_OR_BASIC = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=:-]+/gi;
// JWTs anchored on the `eyJ` header prefix, including short and
// unsigned (`header.payload.` / `header.payload`) forms: the header
// prefix keeps false positives near zero, so segments may be short
// and the signature may be empty or absent.
const JWT_WITH_HEADER = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g;
const JWT_SHAPED = /\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
// Key=value secrets in free text. The value is one token or a quoted
// string; an unquoted multi-word value is a documented limit (only
// its first word is redacted), because prose after `password:` is
// indistinguishable from a passphrase without quotes.
const KEY_VALUE_SECRET =
  /(["']?(?:password|passwd|pwd|passphrase|api[_-]?key|secret|client[_-]?secret|access[_-]?token|auth[_-]?token|token|authorization|auth|cookie|private[_-]?key|encryption[_-]?key|signing[_-]?key|access[_-]?key|credentials?|bearer|jwt|otp|credit[_-]?card|card[_-]?number|cvv|ssn)[0-9]*["']?\s*[:=]\s*)((?:Bearer|Basic)\s+[^\s,;]+|"[^"]*"|'[^']*'|[^\s,;]+)/gi;
// Emails, including bracketed-IP domains (`user@[127.0.0.1]`) and
// `user@localhost`.
const EMAIL =
  /\b[A-Za-z0-9._%+-]+@(?:\[[0-9A-Fa-f:.]+\]|localhost\b|[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b)/gi;
// Maximal digit runs (spaces/dashes allowed between groups). No word
// boundary is required, so a card number glued to a letter or buried
// in a longer digit run is still examined; the Luhn check decides.
const CARD_CANDIDATE = /[0-9]+(?:[ -][0-9]+)*/g;

/**
 * True when a digit string is, or contains, a Luhn-valid card-like
 * sequence of 13-19 digits. Runs longer than 19 digits are scanned
 * window by window so a card number inside a longer run cannot hide.
 */
function containsCardNumber(digits: string): boolean {
  if (digits.length < 13) {
    return false;
  }
  if (digits.length <= 19) {
    return luhnValid(digits);
  }
  for (let start = 0; start + 13 <= digits.length; start += 1) {
    const maxLength = Math.min(19, digits.length - start);
    for (let length = 13; length <= maxLength; length += 1) {
      if (luhnValid(digits.slice(start, start + length))) {
        return true;
      }
    }
  }
  return false;
}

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
      return containsCardNumber(digits) ? REDACTED : match;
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

export const MAX_ATTRIBUTE_KEY_LENGTH = 256;

/**
 * True when an attribute key itself carries data the value rules
 * would redact (an email address, a `token=...` pair, a card
 * number, a URL query) or is unusable as a key (over-long, control
 * characters). Such attributes are dropped: redacting the value
 * while forwarding the key would leak exactly what redaction
 * exists to stop.
 */
export function isUnsafeAttributeKey(key: string, options: RedactionOptions = {}): boolean {
  if (key.length === 0 || key.length > MAX_ATTRIBUTE_KEY_LENGTH) {
    return true;
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are the point
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    return true;
  }
  return (
    redactString(
      key,
      options.redactEmail === undefined ? {} : { redactEmail: options.redactEmail },
    ) !== key
  );
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

interface WalkState {
  options: RedactionOptions;
  ancestors: Set<object>;
}

/** Assign without ever invoking the `__proto__` setter. */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function walk(key: string, value: unknown, depth: number, state: WalkState): AttributeValue {
  const { options } = state;
  if (value !== null && value !== undefined && isSensitiveKey(key)) {
    options.diagnostics?.increment('redactionsApplied');
    return REDACTED;
  }
  if (typeof value === 'string') {
    return truncateString(redactString(value, options), options);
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
    // values; record their string form, redacted and capped. A value
    // that cannot even be stringified (invalid Date, throwing
    // name/message/toString getters) fails closed: redacted, counted
    // as a redaction error, never thrown into application code.
    let text: string;
    try {
      text =
        value instanceof Date
          ? value.toISOString()
          : value instanceof Error
            ? `${value.name}: ${value.message}`
            : String(value);
    } catch {
      options.diagnostics?.increment('redactionErrors');
      return REDACTED;
    }
    return truncateString(redactString(text, options), options);
  }
  if (Array.isArray(value) || (typeof value === 'object' && value !== null)) {
    if (depth > MAX_DEPTH) {
      options.diagnostics?.increment('valuesTruncated');
      return TRUNCATED;
    }
    if (state.ancestors.has(value)) {
      // A circular reference counts as one truncated value, like any
      // other value cut by a cap.
      options.diagnostics?.increment('valuesTruncated');
      return CIRCULAR;
    }
    state.ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        // Truncation counts per dropped item, not per container.
        if (value.length > MAX_ARRAY_ITEMS) {
          options.diagnostics?.increment('valuesTruncated', value.length - MAX_ARRAY_ITEMS);
        }
        const result: AttributeValue[] = [];
        for (let index = 0; index < Math.min(value.length, MAX_ARRAY_ITEMS); index += 1) {
          try {
            result.push(walk(key, value[index], depth + 1, state));
          } catch {
            // Throwing getter: fail closed for this item only.
            options.diagnostics?.increment('redactionErrors');
            result.push(REDACTED);
          }
        }
        return result;
      }
      let keys: string[];
      try {
        keys = Object.keys(value as Record<string, unknown>);
      } catch {
        options.diagnostics?.increment('redactionErrors');
        return REDACTED;
      }
      if (keys.length > MAX_OBJECT_KEYS) {
        options.diagnostics?.increment('valuesTruncated', keys.length - MAX_OBJECT_KEYS);
      }
      const result: { [key: string]: AttributeValue } = {};
      for (const childKey of keys.slice(0, MAX_OBJECT_KEYS)) {
        let childValue: unknown;
        try {
          childValue = (value as Record<string, unknown>)[childKey];
        } catch {
          // Throwing getter: drop this key, keep its siblings.
          options.diagnostics?.increment('redactionErrors');
          continue;
        }
        if (childValue === undefined) {
          options.diagnostics?.increment('valuesTruncated');
          continue;
        }
        if (isUnsafeAttributeKey(childKey, options)) {
          options.diagnostics?.increment('redactionsApplied');
          continue;
        }
        try {
          setOwn(result, childKey, walk(childKey, childValue, depth + 1, state));
        } catch {
          options.diagnostics?.increment('redactionErrors');
        }
      }
      return result;
    } finally {
      state.ancestors.delete(value);
    }
  }
  // undefined, function, symbol, bigint: not representable as an
  // attribute value. Represented as null inside containers (counted
  // as one truncated value); top-level attributes with such values
  // are dropped by redactAttributes.
  options.diagnostics?.increment('valuesTruncated');
  return null;
}

/**
 * Redact one attribute value with built-in rules and caps. Nested
 * object keys are checked individually, recursion stops at depth 4
 * with `[TRUNCATED]`, arrays cap at 64 items, objects at 64 keys,
 * strings at 4096 chars post-redaction, and circular references become
 * `[CIRCULAR]`. Truncation counters increment per dropped item/value.
 * The custom redactor is not applied here; it runs per attribute in
 * {@link redactAttributes}. Never throws: a value that cannot be read
 * (throwing getter, invalid Date) fails closed as `[REDACTED]` with
 * `redactionErrors` incremented.
 */
export function redactValue(
  key: string,
  value: unknown,
  options: RedactionOptions = {},
): AttributeValue {
  try {
    return walk(key, value, 1, { options, ancestors: new Set() });
  } catch {
    options.diagnostics?.increment('redactionErrors');
    return REDACTED;
  }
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
 * dropped and counted per attribute in `attributesTruncated`),
 * built-in rules first, then the custom redactor per attribute. A
 * custom redactor returning `undefined` drops the attribute; one that
 * throws also drops it and increments `redactionErrors`. Custom
 * output is re-run through the built-in value rules and caps, so a
 * custom redactor cannot reintroduce a secret the built-ins would
 * have caught. Never throws: an attribute whose value cannot be read
 * is dropped and counted in `redactionErrors`.
 */
export function redactAttributes(
  attributes: Record<string, unknown>,
  options: RedactionOptions = {},
): Attributes {
  let keys: string[];
  try {
    keys = Object.keys(attributes);
  } catch {
    options.diagnostics?.increment('redactionErrors');
    return {};
  }
  const kept = keys.slice(0, MAX_ATTRIBUTE_COUNT);
  if (keys.length > MAX_ATTRIBUTE_COUNT) {
    options.diagnostics?.increment('attributesTruncated', keys.length - MAX_ATTRIBUTE_COUNT);
  }
  const result: Attributes = {};
  for (const key of kept) {
    let value: unknown;
    try {
      value = attributes[key];
    } catch {
      options.diagnostics?.increment('redactionErrors');
      continue;
    }
    if (key.length === 0 || !isRepresentable(value)) {
      options.diagnostics?.increment('attributesTruncated');
      continue;
    }
    if (isUnsafeAttributeKey(key, options)) {
      options.diagnostics?.increment('redactionsApplied');
      continue;
    }
    let redacted: AttributeValue;
    try {
      redacted = walk(key, value, 1, { options, ancestors: new Set() });
    } catch {
      options.diagnostics?.increment('redactionErrors');
      continue;
    }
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
      // Built-in value rules and caps run again on custom output.
      // The key itself is not re-checked (the custom redactor may
      // legitimately return a value for a sensitive key it has
      // already seen redacted), but nested keys are.
      try {
        redacted = walk('', custom, 1, { options, ancestors: new Set() });
      } catch {
        options.diagnostics?.increment('redactionErrors');
        continue;
      }
    }
    setOwn(result, key, redacted);
  }
  return result;
}
