import {
  type CanonicalizeContext,
  MAX_STRING_VALUE_LENGTH,
  redactFreeText,
  schemaViolation,
} from './attributes.js';

/**
 * Scalar OTLP field validation for the relay canonicalizer: IDs,
 * numeric-string timestamps, enums (numeric or proto-JSON name),
 * flags, trace state, and required names. Wrong types are schema
 * violations; free text is value-redacted and capped.
 */

const MAX_TRACE_STATE_LENGTH = 512;

const HEX_ID = /^[0-9a-fA-F]+$/;

export function canonicalId(value: unknown, hexLength: number): string {
  if (
    typeof value !== 'string' ||
    value.length !== hexLength ||
    !HEX_ID.test(value) ||
    /^0+$/.test(value)
  ) {
    schemaViolation();
  }
  return value.toLowerCase();
}

/** Optional ID: absent, empty, or all-zero means unset; else strict. */
export function optionalId(value: unknown, hexLength: number): string | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  if (typeof value === 'string' && /^0+$/.test(value) && value.length === hexLength) {
    return undefined;
  }
  return canonicalId(value, hexLength);
}

const MAX_UNIX_NANO = 2n ** 63n - 1n;

/** Timestamps must be numeric strings (spec section 8.5). */
export function canonicalTimestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) {
    schemaViolation();
  }
  if (BigInt(value) > MAX_UNIX_NANO) {
    schemaViolation();
  }
  return value;
}

export function optionalTimestamp(value: unknown): string | undefined {
  return value === undefined ? undefined : canonicalTimestamp(value);
}

export function canonicalEnum(
  value: unknown,
  names: Readonly<Record<string, number>>,
  max: number,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max) {
    return value;
  }
  if (typeof value === 'string' && names[value] !== undefined) {
    return names[value];
  }
  return schemaViolation();
}

export const SPAN_KIND_NAMES: Readonly<Record<string, number>> = {
  SPAN_KIND_UNSPECIFIED: 0,
  SPAN_KIND_INTERNAL: 1,
  SPAN_KIND_SERVER: 2,
  SPAN_KIND_CLIENT: 3,
  SPAN_KIND_PRODUCER: 4,
  SPAN_KIND_CONSUMER: 5,
};

export const STATUS_CODE_NAMES: Readonly<Record<string, number>> = {
  STATUS_CODE_UNSET: 0,
  STATUS_CODE_OK: 1,
  STATUS_CODE_ERROR: 2,
};

export const SEVERITY_NAMES: Readonly<Record<string, number>> = {
  SEVERITY_NUMBER_UNSPECIFIED: 0,
  SEVERITY_NUMBER_TRACE: 1,
  SEVERITY_NUMBER_DEBUG: 5,
  SEVERITY_NUMBER_INFO: 9,
  SEVERITY_NUMBER_WARN: 13,
  SEVERITY_NUMBER_ERROR: 17,
  SEVERITY_NUMBER_FATAL: 21,
};

export function canonicalFlags(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255) {
    return value;
  }
  return schemaViolation();
}

export function canonicalTraceState(value: unknown, ctx: CanonicalizeContext): string | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > MAX_TRACE_STATE_LENGTH) {
    schemaViolation();
  }
  // Printable ASCII only, value-redacted like any other free text.
  if (!/^[\x20-\x7e]+$/.test(value)) {
    schemaViolation();
  }
  return redactFreeText(value, MAX_TRACE_STATE_LENGTH, ctx);
}

export function requiredName(value: unknown, ctx: CanonicalizeContext): string {
  if (typeof value !== 'string' || value.length === 0) {
    schemaViolation();
  }
  return redactFreeText(value, MAX_STRING_VALUE_LENGTH, ctx);
}
