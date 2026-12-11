import {
  createWarnOnce,
  normalizeEndpoint,
  parseOtlpHeaders,
  validateServiceName,
  type WarnFn,
  warnUnknownConfigKeys,
} from '../core/config.js';
import { SpectroConfigError } from '../types.js';
import type { InternalRelayOptions, RelayLimits } from './handler.js';

/**
 * Relay option resolution (spec sections 8.3, 5.4): upstream
 * endpoint and credentials come from explicit server config or
 * `OTEL_*` server environment, never from the client. The relay
 * uses only fetch-standard APIs, so environment access goes through
 * `globalThis` and simply finds nothing on runtimes without a
 * process environment; explicit options remain available there.
 */

export interface ResolvedRelayLimits {
  maxWireBytes: number;
  maxDecompressedBytes: number;
  maxRecordsPerRequest: number;
  preAuthPerIpPerMinute: number;
  perSubjectPerMinute: number;
  perIpPerMinute: number;
  authTimeoutMs: number;
  upstreamTimeoutMs: number;
}

export interface ResolvedRelayOptions {
  upstreamEndpoint: string;
  upstreamHeaders: Readonly<Record<string, string>>;
  serviceName: string;
  environment?: string;
  release?: string;
  auth?: InternalRelayOptions['auth'];
  allowAnonymous: boolean;
  /** Fixed trusted origin; absent when supplied per request (internal). */
  trustedOrigin?: string;
  getClientAddress: (request: Request) => string | null;
  limits: ResolvedRelayLimits;
  warn: WarnFn;
}

const OPTION_KEYS: readonly string[] = [
  'upstreamEndpoint',
  'upstreamHeaders',
  'serviceName',
  'environment',
  'release',
  'auth',
  'allowAnonymous',
  'trustedOrigin',
  'getClientAddress',
  'limits',
];

const LIMIT_KEYS: readonly string[] = [
  'maxWireBytes',
  'maxDecompressedBytes',
  'maxRecordsPerRequest',
  'preAuthPerIpPerMinute',
  'perSubjectPerMinute',
  'perIpPerMinute',
  'authTimeoutMs',
  'upstreamTimeoutMs',
];

export function serverEnv(): Record<string, string | undefined> {
  const processLike = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  return processLike?.env ?? {};
}

/** `OTEL_SDK_DISABLED=true` disables the relay too (section 5.2). */
export function relaySdkDisabled(): boolean {
  return serverEnv()['OTEL_SDK_DISABLED']?.toLowerCase() === 'true';
}

function validateLimit(
  limits: RelayLimits,
  field: keyof RelayLimits,
  fallback: number,
  allowZero: boolean,
  max: number,
): number {
  const value = limits[field];
  if (value === undefined) {
    return fallback;
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > max ||
    (!allowZero && value === 0)
  ) {
    throw new SpectroConfigError(
      `limits.${field} must be a ${allowZero ? 'non-negative' : 'positive'} integer no greater than ${max}`,
    );
  }
  return value;
}

function resolveLimits(limits: RelayLimits | undefined, warn: WarnFn): ResolvedRelayLimits {
  const provided = limits ?? {};
  if (typeof provided !== 'object' || provided === null || Array.isArray(provided)) {
    throw new SpectroConfigError('limits must be an object');
  }
  warnUnknownConfigKeys(provided as Record<string, unknown>, LIMIT_KEYS, {
    scope: 'relay limits',
    warn,
  });
  return {
    // Upper bounds keep a config typo from disabling a cap or
    // overflowing setTimeout (which would fire immediately).
    maxWireBytes: validateLimit(provided, 'maxWireBytes', 262_144, false, 16 * 1024 * 1024),
    maxDecompressedBytes: validateLimit(
      provided,
      'maxDecompressedBytes',
      1_048_576,
      false,
      16 * 1024 * 1024,
    ),
    maxRecordsPerRequest: validateLimit(provided, 'maxRecordsPerRequest', 1000, false, 100_000),
    preAuthPerIpPerMinute: validateLimit(provided, 'preAuthPerIpPerMinute', 120, true, 1_000_000),
    perSubjectPerMinute: validateLimit(provided, 'perSubjectPerMinute', 60, true, 1_000_000),
    perIpPerMinute: validateLimit(provided, 'perIpPerMinute', 300, true, 1_000_000),
    authTimeoutMs: validateLimit(provided, 'authTimeoutMs', 2000, false, 600_000),
    upstreamTimeoutMs: validateLimit(provided, 'upstreamTimeoutMs', 10_000, false, 600_000),
  };
}

function validateTrustedOrigin(trustedOrigin: string): string {
  let url: URL;
  try {
    url = new URL(typeof trustedOrigin === 'string' ? trustedOrigin.trim() : '');
  } catch {
    throw new SpectroConfigError(
      "trustedOrigin must be an exact origin like 'https://example.com'",
    );
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    throw new SpectroConfigError(
      "trustedOrigin must be an exact origin like 'https://example.com' with no path, query, fragment, or credentials",
    );
  }
  return url.origin;
}

function validateIdentityField(
  value: string | undefined,
  field: 'environment' | 'release',
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0 || /[\r\n\0]/.test(value)) {
    throw new SpectroConfigError(`${field} must be a non-empty string without control characters`);
  }
  return value.trim();
}

const FORBIDDEN_UPSTREAM_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'content-encoding',
]);

function validateUpstreamHeaders(
  headers: Record<string, string>,
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  const seenNames = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    if (seenNames.has(name.toLowerCase())) {
      throw new SpectroConfigError(
        'upstreamHeaders contains duplicate header names (case-insensitive)',
      );
    }
    seenNames.add(name.toLowerCase());
    if (typeof value !== 'string' || /[\r\n\0]/.test(name) || /[\r\n\0]/.test(value)) {
      throw new SpectroConfigError('upstreamHeaders entries must be strings without CR or LF');
    }
    if (FORBIDDEN_UPSTREAM_HEADERS.has(name.toLowerCase())) {
      throw new SpectroConfigError(`upstreamHeaders must not set ${name.toLowerCase()}`);
    }
    try {
      // Header-name validity is the platform's call.
      new Headers([[name, value]]);
    } catch {
      throw new SpectroConfigError('upstreamHeaders contains an invalid header name');
    }
    Object.defineProperty(result, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return Object.freeze(result);
}

export function resolveRelayOptions(options: InternalRelayOptions): ResolvedRelayOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new SpectroConfigError('relay options must be an object');
  }
  const warn = createWarnOnce();
  warnUnknownConfigKeys(options as unknown as Record<string, unknown>, OPTION_KEYS, {
    scope: 'relay',
    warn,
  });
  const env = serverEnv();

  const rawEndpoint = options.upstreamEndpoint ?? env['OTEL_EXPORTER_OTLP_ENDPOINT'];
  if (rawEndpoint === undefined || rawEndpoint.trim().length === 0) {
    throw new SpectroConfigError(
      'upstreamEndpoint is required: set it in relay options or OTEL_EXPORTER_OTLP_ENDPOINT',
    );
  }
  const upstreamEndpoint = normalizeEndpoint(rawEndpoint, 'upstreamEndpoint');

  let upstreamHeaders: Readonly<Record<string, string>>;
  if (options.upstreamHeaders !== undefined) {
    if (
      typeof options.upstreamHeaders !== 'object' ||
      options.upstreamHeaders === null ||
      Array.isArray(options.upstreamHeaders)
    ) {
      throw new SpectroConfigError('upstreamHeaders must be an object of string values');
    }
    upstreamHeaders = validateUpstreamHeaders(options.upstreamHeaders);
  } else if (env['OTEL_EXPORTER_OTLP_HEADERS'] !== undefined) {
    upstreamHeaders = validateUpstreamHeaders(parseOtlpHeaders(env['OTEL_EXPORTER_OTLP_HEADERS']));
  } else {
    upstreamHeaders = Object.freeze({});
  }

  if (options.auth !== undefined && typeof options.auth !== 'function') {
    throw new SpectroConfigError('auth must be a function');
  }
  if (options.getClientAddress !== undefined && typeof options.getClientAddress !== 'function') {
    throw new SpectroConfigError('getClientAddress must be a function');
  }
  const allowAnonymous = options.allowAnonymous === true;
  if (options.auth !== undefined && allowAnonymous) {
    warn(
      'spectro relay: both auth and allowAnonymous are set; auth wins and anonymous mode is ignored',
    );
  }
  if (options.auth === undefined && !allowAnonymous) {
    warn(
      'spectro relay: no auth callback and allowAnonymous is not set; the relay is fail-closed and will reject every request with 403',
    );
  }

  const resolved: ResolvedRelayOptions = {
    upstreamEndpoint,
    upstreamHeaders,
    serviceName: validateServiceName(options.serviceName),
    auth: options.auth,
    allowAnonymous,
    ...(options.trustedOrigin !== undefined
      ? { trustedOrigin: validateTrustedOrigin(options.trustedOrigin) }
      : {}),
    getClientAddress: options.getClientAddress ?? (() => null),
    limits: resolveLimits(options.limits, warn),
    warn,
  };
  const environment = validateIdentityField(options.environment, 'environment');
  if (environment !== undefined) {
    resolved.environment = environment;
  }
  const release = validateIdentityField(options.release, 'release');
  if (release !== undefined) {
    resolved.release = release;
  }
  return resolved;
}
