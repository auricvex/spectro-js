import type { LogLevel, SamplingConfig } from '../types.js';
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

export function validateSamplingConfig(
  sampling: SamplingConfig | undefined,
): Required<Pick<SamplingConfig, 'ratio'>> & SamplingConfig {
  if (sampling === undefined) {
    return { ratio: 1, forceKeep: [] };
  }
  const ratio = validateRatio(sampling.ratio);
  const forceKeep = sampling.forceKeep ?? [];
  for (const rule of forceKeep) {
    const criteria =
      (rule.spanName === undefined ? 0 : 1) +
      (rule.route === undefined ? 0 : 1) +
      Object.keys(rule.attributes ?? {}).length;
    if (criteria === 0) {
      throw new SpectroConfigError(
        'sampling.forceKeep rules must set at least one of spanName, route, or attributes',
      );
    }
  }
  return { ratio, forceKeep };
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
  if (SIGNAL_SUFFIX.test(url.pathname)) {
    throw new SpectroConfigError(
      `${field} is a base URL and must not end in /v1/traces, /v1/logs, or /v1/metrics`,
    );
  }
  const path = url.pathname.replace(/\/+$/, '');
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

/**
 * Browser direct-endpoint rule: HTTPS, or HTTP on a local/private
 * host for development. Anything else throws at init.
 */
export function validateBrowserEndpoint(endpoint: string, field = 'endpoint'): string {
  const normalized = normalizeEndpoint(endpoint, field);
  const url = new URL(normalized);
  if (url.protocol !== 'https:' && !isLocalOrPrivateHost(url.hostname)) {
    throw new SpectroConfigError(
      `${field} must use https (http is allowed only for localhost or private hosts)`,
    );
  }
  return normalized;
}

/** Validate a relay base path such as `/__spectro`. */
export function validateRelayPath(relayPath: string, field = 'relayPath'): string {
  const trimmed = typeof relayPath === 'string' ? relayPath.trim() : '';
  if (
    !trimmed.startsWith('/') ||
    trimmed === '/' ||
    trimmed.endsWith('/') ||
    /[?#\s]/.test(trimmed)
  ) {
    throw new SpectroConfigError(
      `${field} must be an absolute path like '/__spectro' with no trailing slash, query, or fragment`,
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
      result[key] = entryValue;
    } catch {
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
