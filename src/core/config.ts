import type { LogLevel, SamplingConfig, SamplingRule } from '../types.js';
import { SpectroConfigError } from '../types.js';

/**
 * Configuration validation shared by every runtime. Invalid
 * configuration throws synchronously at `init()` naming the offending
 * field and never echoing secret values; unknown keys warn once and
 * never throw, so a config written for a newer spectro cannot crash
 * an older one.
 */

export function validateServiceName(
  serviceName: string | undefined,
  field = 'serviceName',
): string {
  if (typeof serviceName !== 'string' || serviceName.trim().length === 0) {
    throw new SpectroConfigError(`${field} is required and must be a non-empty string`);
  }
  return serviceName.trim();
}

export function validateRatio(ratio: number | undefined, field = 'sampling.ratio'): number {
  if (ratio === undefined) {
    return 1;
  }
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new SpectroConfigError(`${field} must be a number between 0 and 1`);
  }
  return ratio;
}

/** Sampling config after validation: deep-copied and frozen. */
export interface ValidatedSamplingConfig {
  ratio: number;
  forceKeep: readonly Readonly<SamplingRule>[];
}

const SAMPLING_RULE_KEYS: readonly string[] = ['spanName', 'route', 'attributes'];

function validateSamplingRule(rule: SamplingRule): Readonly<SamplingRule> {
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
    throw new SpectroConfigError('sampling.forceKeep rules must be objects');
  }
  for (const key of Object.keys(rule)) {
    if (!SAMPLING_RULE_KEYS.includes(key)) {
      throw new SpectroConfigError(`sampling.forceKeep rule has unknown key "${key}"`);
    }
  }
  const copy: { -readonly [K in keyof SamplingRule]: SamplingRule[K] } = {};
  let criteria = 0;
  for (const field of ['spanName', 'route'] as const) {
    const value = rule[field];
    if (value !== undefined) {
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new SpectroConfigError(`sampling.forceKeep rule ${field} must be a non-empty string`);
      }
      copy[field] = value;
      criteria += 1;
    }
  }
  if (rule.attributes !== undefined) {
    const attributes = rule.attributes;
    if (typeof attributes !== 'object' || attributes === null || Array.isArray(attributes)) {
      throw new SpectroConfigError(
        'sampling.forceKeep rule attributes must be an object of string, number, or boolean values',
      );
    }
    const copiedAttributes: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(attributes)) {
      if (
        typeof value !== 'string' &&
        typeof value !== 'boolean' &&
        !(typeof value === 'number' && Number.isFinite(value))
      ) {
        throw new SpectroConfigError(
          'sampling.forceKeep rule attributes must be string, number, or boolean values',
        );
      }
      Object.defineProperty(copiedAttributes, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      criteria += 1;
    }
    copy.attributes = Object.freeze(copiedAttributes);
  }
  if (criteria === 0) {
    throw new SpectroConfigError(
      'sampling.forceKeep rules must set at least one of spanName, route, or attributes',
    );
  }
  return Object.freeze(copy);
}

/**
 * Validate sampling config. Wrong types (a null rule, a string ratio,
 * non-scalar rule attributes) throw `SpectroConfigError` naming the
 * field. The result is a deep copy, frozen: mutating the caller's
 * config after init cannot change sampling behaviour.
 */
export function validateSamplingConfig(
  sampling: SamplingConfig | undefined,
): ValidatedSamplingConfig {
  try {
    if (sampling === undefined) {
      return Object.freeze({ ratio: 1, forceKeep: Object.freeze([]) });
    }
    if (typeof sampling !== 'object' || sampling === null || Array.isArray(sampling)) {
      throw new SpectroConfigError('sampling must be an object');
    }
    const ratio = validateRatio(sampling.ratio);
    const forceKeep = sampling.forceKeep ?? [];
    if (!Array.isArray(forceKeep)) {
      throw new SpectroConfigError('sampling.forceKeep must be an array of rules');
    }
    return Object.freeze({
      ratio,
      forceKeep: Object.freeze(forceKeep.map((rule) => validateSamplingRule(rule))),
    });
  } catch (error) {
    if (error instanceof SpectroConfigError) {
      throw error;
    }
    throw new SpectroConfigError('sampling is malformed');
  }
}

const LOG_LEVELS: readonly LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

export function validateLogLevel(logLevel: LogLevel | undefined, field = 'logLevel'): LogLevel {
  if (logLevel === undefined) {
    return 'info';
  }
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new SpectroConfigError(`${field} must be one of ${LOG_LEVELS.join(', ')}`);
  }
  return logLevel;
}

const SIGNAL_SUFFIX = /\/v1\/(?:traces|logs|metrics)\/?$/;

/**
 * Normalize an OTLP/HTTP base endpoint: trailing slashes trimmed, a
 * path prefix preserved (signal paths append after it). Embedded
 * credentials, query strings, fragments, non-HTTP(S) schemes, and a
 * base already ending in `/v1/traces|logs|metrics` are config errors.
 */
export function normalizeEndpoint(endpoint: string, field = 'endpoint'): string {
  const trimmed = typeof endpoint === 'string' ? endpoint.trim() : '';
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new SpectroConfigError(`${field} must be a valid absolute URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SpectroConfigError(`${field} must use http or https`);
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new SpectroConfigError(
      `${field} must not contain embedded credentials; use OTEL_EXPORTER_OTLP_HEADERS on the server`,
    );
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new SpectroConfigError(`${field} must not contain a query string or fragment`);
  }
  const path = url.pathname.replace(/\/+$/, '');
  // Check the suffix after trimming trailing slashes, so
  // `/v1/traces//` cannot bypass the signal-suffix rejection.
  if (SIGNAL_SUFFIX.test(path)) {
    throw new SpectroConfigError(
      `${field} is a base URL and must not end in /v1/traces, /v1/logs, or /v1/metrics`,
    );
  }
  if (url.pathname.includes('//') || /%2f|%5c/i.test(url.pathname)) {
    throw new SpectroConfigError(
      `${field} must not contain empty path segments or encoded path separators`,
    );
  }
  return url.origin + path;
}

/** Append a signal path to a base endpoint, normalizing the base. */
export function signalEndpoint(
  base: string,
  signal: 'traces' | 'logs' | 'metrics',
  field = 'endpoint',
): string {
  return `${normalizeEndpoint(base, field)}/v1/${signal}`;
}

/** True for localhost, loopback, private, and `.local` hostnames. */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host === '::1') {
    return true;
  }
  const ipv4 = /^([0-9]+)\.([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(host);
  if (ipv4 === null) {
    return false;
  }
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a === 0
  );
}

/** True only for localhost names and loopback addresses. */
export function isLocalhostHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') {
    return true;
  }
  const ipv4 = /^([0-9]+)\.([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(host);
  return ipv4 !== null && Number(ipv4[1]) === 127;
}

/**
 * Browser direct-endpoint rule (spec section 5.2): HTTPS, or HTTP on
 * localhost only. Private/LAN hosts are not widened in: a page served
 * over HTTPS must not export telemetry over plaintext to the LAN.
 * Anything else throws at init.
 */
export function validateBrowserEndpoint(endpoint: string, field = 'endpoint'): string {
  const normalized = normalizeEndpoint(endpoint, field);
  const url = new URL(normalized);
  if (url.protocol !== 'https:' && !isLocalhostHost(url.hostname)) {
    throw new SpectroConfigError(`${field} must use https (http is allowed only for localhost)`);
  }
  return normalized;
}

/** True when the string contains C0/C1-style control characters. */
function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasCrLfOrNul(value: string): boolean {
  return value.includes('\r') || value.includes('\n') || value.includes('\u0000');
}

/**
 * Validate a relay base path such as `/__spectro`. Empty segments
 * (`//`), backslashes, dot segments (`.` / `..`, including encoded
 * forms), encoded separators, whitespace, query, and fragment are
 * rejected: the relay path is matched literally against request
 * paths, so anything a proxy or router might normalize differently
 * is a config error, not a silent mismatch.
 */
export function validateRelayPath(relayPath: string, field = 'relayPath'): string {
  const trimmed = typeof relayPath === 'string' ? relayPath.trim() : '';
  const segments = trimmed.startsWith('/') ? trimmed.slice(1).split('/') : [];
  const invalid =
    !trimmed.startsWith('/') ||
    trimmed === '/' ||
    trimmed.endsWith('/') ||
    /[?#\s\\]/.test(trimmed) ||
    hasControlCharacters(trimmed) ||
    /%2f|%5c|%2e/i.test(trimmed) ||
    segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..');
  if (invalid) {
    throw new SpectroConfigError(
      `${field} must be an absolute path like '/__spectro' with no trailing slash, ` +
        'empty or dot segments, backslashes, query, or fragment',
    );
  }
  return trimmed;
}

function parseKeyValueList(value: string, variableName: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (value.trim().length === 0) {
    return result;
  }
  for (const pair of value.split(',')) {
    const trimmed = pair.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const equals = trimmed.indexOf('=');
    if (equals <= 0) {
      throw new SpectroConfigError(`${variableName} is malformed: every entry must be key=value`);
    }
    try {
      const key = decodeURIComponent(trimmed.slice(0, equals).trim());
      const entryValue = decodeURIComponent(trimmed.slice(equals + 1).trim());
      if (key.length === 0) {
        throw new Error('empty key');
      }
      if (hasCrLfOrNul(key) || hasCrLfOrNul(entryValue)) {
        // Decoded CR/LF in a header name or value is header
        // injection; reject it naming the variable, never the value.
        throw new SpectroConfigError(
          `${variableName} is malformed: entries must not contain CR or LF`,
        );
      }
      Object.defineProperty(result, key, {
        value: entryValue,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } catch (error) {
      if (error instanceof SpectroConfigError) {
        throw error;
      }
      throw new SpectroConfigError(`${variableName} is malformed: invalid percent-encoding`);
    }
  }
  return result;
}

/**
 * Parse `OTEL_EXPORTER_OTLP_HEADERS` (W3C baggage-style `k=v,k2=v2`,
 * percent-decoded). Malformed input throws naming the variable and
 * never echoing its value.
 */
export function parseOtlpHeaders(value: string): Record<string, string> {
  return parseKeyValueList(value, 'OTEL_EXPORTER_OTLP_HEADERS');
}

/** Parse `OTEL_RESOURCE_ATTRIBUTES` with the same rules. */
export function parseResourceAttributesEnv(value: string): Record<string, string> {
  return parseKeyValueList(value, 'OTEL_RESOURCE_ATTRIBUTES');
}

export type WarnFn = (message: string) => void;

const defaultWarn: WarnFn = (message) => {
  console.warn(message);
};

/** A warn function that emits each distinct message at most once. */
export function createWarnOnce(warn: WarnFn = defaultWarn): WarnFn {
  const seen = new Set<string>();
  return (message) => {
    if (seen.has(message)) {
      return;
    }
    seen.add(message);
    warn(message);
  };
}

const unknownKeyWarnings = new Set<string>();

/**
 * Warn once per unknown top-level config key, naming the key. Never
 * throws: forward compatibility beats strictness here, and TypeScript
 * still catches typos for same-version users.
 */
export function warnUnknownConfigKeys(
  config: Record<string, unknown>,
  knownKeys: readonly string[],
  options: { scope?: string; warn?: WarnFn } = {},
): string[] {
  const known = new Set(knownKeys);
  const unknown = Object.keys(config).filter((key) => !known.has(key));
  const warn = options.warn ?? defaultWarn;
  for (const key of unknown) {
    const marker = `${options.scope ?? 'config'}:${key}`;
    if (unknownKeyWarnings.has(marker)) {
      continue;
    }
    unknownKeyWarnings.add(marker);
    warn(`spectro: unknown config key "${key}" will be ignored`);
  }
  return unknown;
}

/** Clear warn-once state. For the `/testing` reset path only. */
export function resetUnknownKeyWarnings(): void {
  unknownKeyWarnings.clear();
}
