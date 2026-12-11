import { type RedactionOptions, redactString } from './redaction.js';

/**
 * Error fingerprinting: a stable hash of error name + normalized
 * message + top stack frame, so repeat occurrences of the same bug
 * dedupe even when IDs, numbers, and URLs in the message change.
 */

export interface ErrorInfo {
  name: string;
  message: string;
  stack?: string;
}

/** Extract name/message/stack from anything thrown. Never throws:
 * throwing `name`/`message`/`stack` getters fail closed to generic
 * values rather than propagating into application code. */
export function extractErrorInfo(error: unknown): ErrorInfo {
  try {
    if (error instanceof Error) {
      const info: ErrorInfo = {
        name: safeString(() => error.name) || 'Error',
        message: safeString(() => error.message) ?? 'Unknown error',
      };
      const stack = safeString(() => error.stack);
      if (stack !== undefined && stack.length > 0) {
        info.stack = stack;
      }
      return info;
    }
    if (typeof error === 'string') {
      return { name: 'Error', message: error };
    }
    if (typeof error === 'object' && error !== null) {
      const record = error as Record<string, unknown>;
      const info: ErrorInfo = {
        name: safeString(() => record['name']) || 'Error',
        message: safeString(() => record['message']) ?? 'Unknown error',
      };
      const stack = safeString(() => record['stack']);
      if (stack !== undefined) {
        info.stack = stack;
      }
      return info;
    }
  } catch {
    // A hostile proxy can throw on `instanceof` itself.
    return { name: 'Error', message: 'Unknown error' };
  }
  return { name: 'Error', message: 'Unknown error' };
}

function safeString(read: () => unknown): string | undefined {
  try {
    const value = read();
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

const UUID = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const URL_LIKE = /(?<![A-Za-z0-9+.-])(?:[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/|\/)[^\s"'<>\])}]+/g;
const LONG_HEX = /\b[0-9a-fA-F]{16,}\b/g;
const NUMBER = /\b[0-9]+(?:\.[0-9]+)?\b/g;

/**
 * Normalize an error message for fingerprinting: secrets and emails
 * are redacted first, then URLs, UUIDs, long hex strings, and numbers
 * are scrubbed to placeholders and whitespace is collapsed.
 */
export function normalizeErrorMessage(message: string, options: RedactionOptions = {}): string {
  return redactString(message, options)
    .replace(/[?#]\[REDACTED\]/g, '?')
    .replace(URL_LIKE, '[URL]')
    .replace(UUID, '[UUID]')
    .replace(LONG_HEX, '[HEX]')
    .replace(NUMBER, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The top stack frame as `function@file` with line/column and query
 * removed, or an empty string when no frame can be parsed. The origin
 * of a URL file is stripped so the same build fingerprints the same
 * across hosts.
 */
export function topStackFrame(stack: string | undefined): string {
  if (stack === undefined) {
    return '';
  }
  for (const line of stack.split('\n')) {
    const trimmed = line.trim();
    // V8: "at fn (file:line:col)" / "at file:line:col"
    // Firefox/Safari: "fn@file:line:col"
    const v8 = /^at\s+(?:(.+?)\s+\()?(.+?)(?::[0-9]+(?::[0-9]+)?)?\)?$/.exec(trimmed);
    const atSign = /^([^@\s]+)@(.+?)(?::[0-9]+(?::[0-9]+)?)?$/.exec(trimmed);
    const match = trimmed.startsWith('at ') ? v8 : atSign;
    if (match === null) {
      continue;
    }
    const fn = (match[1] ?? '').trim() || '<anonymous>';
    let file = (match[2] ?? '').trim();
    if (file.length === 0 || file === '<anonymous>') {
      continue;
    }
    file = file.replace(/^[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^/]+/, '');
    file = file.split(/[?#]/)[0] ?? file;
    return `${fn}@${file}`;
  }
  return '';
}

function cyrb53(text: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ char, 2654435761);
    h2 = Math.imul(h2 ^ char, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * Fingerprint an error as 16 lowercase hex characters. Synchronous
 * and dependency-free so it runs identically in Node and the browser.
 */
export function errorFingerprint(error: unknown, options: RedactionOptions = {}): string {
  let info: ErrorInfo;
  try {
    info = extractErrorInfo(error);
  } catch {
    info = { name: 'Error', message: 'Unknown error' };
  }
  const material = [
    info.name,
    normalizeErrorMessage(info.message, options),
    topStackFrame(info.stack),
  ].join('\n');
  const first = cyrb53(material, 0);
  const second = cyrb53(material, 1);
  const hex = (value: number): string => Math.floor(value).toString(16).padStart(14, '0').slice(-8);
  return hex(first) + hex(second);
}

/** Redact a stack trace and truncate it to 8192 characters. */
export function redactStackTrace(stack: string, options: RedactionOptions = {}): string {
  const redacted = redactString(stack, options);
  if (redacted.length <= 8192) {
    return redacted;
  }
  options.diagnostics?.increment('valuesTruncated');
  return `${redacted.slice(0, 8192 - '[TRUNCATED]'.length)}[TRUNCATED]`;
}

const ERROR_TYPE_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;

/**
 * Closed-set `error.type` normalization, used on every span,
 * log, metric, and error event so the attribute stays
 * low-cardinality and cannot carry attacker-controlled text:
 * `5xx`/`4xx` status classes, `aborted`, `timeout`, a sanitized
 * exception name, or `error` for anything else. A numeric
 * status (or its string form) maps to its class.
 */
export function normalizeErrorType(errorType: unknown): string {
  if (typeof errorType === 'number' && Number.isInteger(errorType)) {
    if (errorType >= 500 && errorType <= 599) return '5xx';
    if (errorType >= 400 && errorType <= 499) return '4xx';
    return 'error';
  }
  if (typeof errorType !== 'string') {
    return 'error';
  }
  const value = errorType.trim();
  if (value === '5xx' || value === '4xx' || value === 'aborted' || value === 'timeout') {
    return value;
  }
  if (/^[45]\d\d$/.test(value)) {
    return value.startsWith('5') ? '5xx' : '4xx';
  }
  return ERROR_TYPE_NAME.test(value) ? value : 'error';
}

/**
 * Dedupe key for one-error-log-per-trace: name + normalized
 * message only, no stack frame. The same failure reaches the
 * log pipeline through paths whose stacks legitimately differ
 * (a native load span's built-file stack vs captureException's
 * source-mapped stack), so including the frame would defeat
 * the dedupe; within one trace, same name+message is the same
 * failure for log purposes.
 */
export function errorLogDedupeKey(
  name: string,
  message: string,
  options: RedactionOptions = {},
): string {
  return errorFingerprint({ name, message }, options);
}
