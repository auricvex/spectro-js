import {
  createWarnOnce,
  isLocalOrPrivateHost,
  normalizeEndpoint,
  parseOtlpHeaders,
  parseResourceAttributesEnv,
  signalEndpoint,
  type ValidatedSamplingConfig,
  validateLogLevel,
  validateRelayPath,
  validateSamplingConfig,
  validateServiceName,
  type WarnFn,
  warnUnknownConfigKeys,
} from '../core/config.js';
import type { SamplerMode } from '../core/sampling.js';
import type { RelayLimits } from '../relay/index.js';
import type { Attributes, LogLevel, Redactor, SamplingConfig } from '../types.js';
import { SpectroConfigError } from '../types.js';

/**
 * Node configuration: public config types plus the environment merge
 * (spec section 5). Precedence, highest first: explicit config
 * object, `OTEL_*` environment variables, defaults. Upstream
 * credentials come from `OTEL_EXPORTER_OTLP_HEADERS` only; there is
 * deliberately no headers config field.
 */

export interface SvelteKitServerOptions {
  /**
   * Relay interception path prefix. Default '/__spectro'. Must match
   * the browser client's relayPath.
   */
  relayPath?: string;
  /**
   * SvelteKit paths.base, e.g. '/base'. The request pathname includes
   * the base, so spectro strips it before relay matching. The browser
   * client's relayPath must include the base.
   */
  basePath?: string;
  /**
   * Relay auth callback. Omit with allowAnonymousRelay unset and the
   * relay is fail-closed.
   */
  relayAuth?: (request: Request) => Promise<boolean | { subjectId?: string }>;
  allowAnonymousRelay?: boolean;
  /** SvelteKit native tracing assumed on. Default true. */
  nativeTracing?: boolean;
  /** Relay limit overrides. Defaults are the documented values. */
  relayLimits?: RelayLimits;
}

export interface NodeConfig {
  /**
   * Optional here: OTEL_SERVICE_NAME may satisfy it. Validated after
   * the environment merge; missing from both throws at init.
   */
  serviceName?: string;
  /** Default: NODE_ENV if set. */
  environment?: string;
  /** Maps to resource service.version and spectro.release. */
  release?: string;
  /**
   * OTLP/HTTP base URL, e.g. 'https://example.com/otel'. Falls back
   * to OTEL_EXPORTER_OTLP_ENDPOINT. With no endpoint anywhere spectro
   * runs console-only and says so; it never defaults to localhost.
   * There is deliberately no headers field: upstream credentials come
   * from OTEL_EXPORTER_OTLP_HEADERS in the server environment only.
   */
  endpoint?: string;
  sampling?: SamplingConfig;
  redactor?: Redactor;
  /** Redact email addresses everywhere. Default true. */
  redactEmail?: boolean;
  /** Default 'info'. */
  logLevel?: LogLevel;
  /** Default true. */
  consoleLogs?: boolean;
  /** Default true. */
  runtimeMetrics?: boolean;
  /** Default true. */
  shutdownSignals?: boolean;
  /** Master switch. Default true. OTEL_SDK_DISABLED is stronger. */
  enabled?: boolean;
  /** Allowlist-filtered before export. */
  resourceAttributes?: Attributes;
  /** The only SvelteKit server configuration path. */
  sveltekit?: SvelteKitServerOptions;
}

export type SignalName = 'traces' | 'logs' | 'metrics';

/** Configuration after the env merge and validation. Immutable. */
export interface ResolvedNodeConfig {
  serviceName: string;
  environment?: string;
  release?: string;
  /** Resolved per-signal export URLs; absent = discard that signal. */
  endpoints: Partial<Record<SignalName, string>>;
  /** Upstream headers from OTEL_EXPORTER_OTLP_HEADERS only. */
  headers: Record<string, string>;
  sampling: ValidatedSamplingConfig;
  samplerMode: SamplerMode;
  redactor?: Redactor;
  redactEmail: boolean;
  logLevel: LogLevel;
  consoleLogs: boolean;
  runtimeMetrics: boolean;
  shutdownSignals: boolean;
  enabled: boolean;
  /** Strongest switch: no providers at all (spec section 5.2). */
  sdkDisabled: boolean;
  resourceAttributes: Attributes;
  sveltekit?: SvelteKitServerOptions;
  /** Plain-data view for duplicate-init identity comparison. */
  identitySource: Record<string, unknown>;
}

const KNOWN_KEYS: readonly string[] = [
  'serviceName',
  'environment',
  'release',
  'endpoint',
  'sampling',
  'redactor',
  'redactEmail',
  'logLevel',
  'consoleLogs',
  'runtimeMetrics',
  'shutdownSignals',
  'enabled',
  'resourceAttributes',
  'sveltekit',
];

const SAMPLER_ENV_MODES: Record<string, SamplerMode> = {
  parentbased_always_on: 'parentbased-always-on',
  parentbased_always_off: 'parentbased-always-off',
  always_on: 'always-on',
  always_off: 'always-off',
  parentbased_traceidratio: 'parentbased-traceidratio',
  traceidratio: 'traceidratio',
};

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value !== undefined && value.trim().length > 0 ? value.trim() : undefined;
}

function validateBoolean(value: boolean | undefined, field: string, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    throw new SpectroConfigError(`${field} must be a boolean`);
  }
  return value;
}

function validateOptionalString(value: string | undefined, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SpectroConfigError(`${field} must be a non-empty string when set`);
  }
  return value.trim();
}

/**
 * Validate a per-signal endpoint override. Per-signal endpoints are
 * used as-is (no `/v1/...` appended, a signal suffix is expected),
 * but credentials, query strings, and fragments are still rejected.
 */
function validateSignalEndpoint(endpoint: string, field: string): string {
  let url: URL;
  try {
    url = new URL(endpoint.trim());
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
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function warnIfPlaintextRemote(url: string, warn: WarnFn): void {
  const parsed = new URL(url);
  if (parsed.protocol === 'http:' && !isLocalOrPrivateHost(parsed.hostname)) {
    warn(
      'spectro: OTLP endpoint uses plain http to a non-local host; ' +
        'telemetry and upstream headers will travel unencrypted',
    );
  }
}

function resolveEndpoints(
  config: NodeConfig,
  env: NodeJS.ProcessEnv,
  warn: WarnFn,
): Partial<Record<SignalName, string>> {
  const endpoints: Partial<Record<SignalName, string>> = {};
  // Explicit config endpoint overrides every env endpoint.
  if (config.endpoint !== undefined) {
    if (typeof config.endpoint !== 'string') {
      throw new SpectroConfigError('endpoint must be a string URL');
    }
    const base = normalizeEndpoint(config.endpoint, 'endpoint');
    warnIfPlaintextRemote(base, warn);
    for (const signal of ['traces', 'logs', 'metrics'] as const) {
      endpoints[signal] = signalEndpoint(base, signal, 'endpoint');
    }
    return endpoints;
  }
  const baseEnv = envValue(env, 'OTEL_EXPORTER_OTLP_ENDPOINT');
  const base =
    baseEnv === undefined ? undefined : normalizeEndpoint(baseEnv, 'OTEL_EXPORTER_OTLP_ENDPOINT');
  if (base !== undefined) {
    warnIfPlaintextRemote(base, warn);
  }
  for (const signal of ['traces', 'logs', 'metrics'] as const) {
    const variable = `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`;
    const perSignal = envValue(env, variable);
    if (perSignal !== undefined) {
      endpoints[signal] = validateSignalEndpoint(perSignal, variable);
      warnIfPlaintextRemote(endpoints[signal], warn);
    } else if (base !== undefined) {
      endpoints[signal] = `${base}/v1/${signal}`;
    }
  }
  return endpoints;
}

function resolveSampling(
  config: NodeConfig,
  env: NodeJS.ProcessEnv,
): { sampling: ValidatedSamplingConfig; samplerMode: SamplerMode } {
  if (config.sampling !== undefined) {
    const sampling = validateSamplingConfig(config.sampling);
    return {
      sampling,
      samplerMode: sampling.ratio >= 1 ? 'parentbased-always-on' : 'parentbased-traceidratio',
    };
  }
  const samplerName = envValue(env, 'OTEL_TRACES_SAMPLER');
  if (samplerName === undefined) {
    return { sampling: validateSamplingConfig(undefined), samplerMode: 'parentbased-always-on' };
  }
  const mode = SAMPLER_ENV_MODES[samplerName.toLowerCase()];
  if (mode === undefined) {
    throw new SpectroConfigError(
      'OTEL_TRACES_SAMPLER must be one of parentbased_always_on, parentbased_always_off, ' +
        'always_on, always_off, parentbased_traceidratio, traceidratio',
    );
  }
  let ratio = 1;
  if (mode === 'traceidratio' || mode === 'parentbased-traceidratio') {
    const arg = envValue(env, 'OTEL_TRACES_SAMPLER_ARG');
    if (arg !== undefined) {
      ratio = Number(arg);
      if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
        throw new SpectroConfigError('OTEL_TRACES_SAMPLER_ARG must be a number between 0 and 1');
      }
    }
  }
  return { sampling: validateSamplingConfig({ ratio }), samplerMode: mode };
}

function validateSvelteKitOptions(
  options: SvelteKitServerOptions | undefined,
): SvelteKitServerOptions | undefined {
  if (options === undefined) {
    return undefined;
  }
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new SpectroConfigError('sveltekit must be an object');
  }
  const copy: SvelteKitServerOptions = { ...options };
  if (copy.relayPath !== undefined) {
    copy.relayPath = validateRelayPath(copy.relayPath, 'sveltekit.relayPath');
  }
  if (copy.basePath !== undefined) {
    copy.basePath = validateRelayPath(copy.basePath, 'sveltekit.basePath');
  }
  if (copy.relayAuth !== undefined && typeof copy.relayAuth !== 'function') {
    throw new SpectroConfigError('sveltekit.relayAuth must be a function');
  }
  validateBoolean(copy.allowAnonymousRelay, 'sveltekit.allowAnonymousRelay', false);
  validateBoolean(copy.nativeTracing, 'sveltekit.nativeTracing', true);
  return copy;
}

/**
 * Merge config + environment, validate everything, and produce the
 * immutable resolved config. Invalid configuration throws
 * `SpectroConfigError` naming the field; unknown keys warn once.
 */
export function resolveNodeConfig(
  config: NodeConfig,
  env: NodeJS.ProcessEnv = process.env,
  warn: WarnFn = createWarnOnce((message) => {
    process.stderr.write(`${message}\n`);
  }),
): ResolvedNodeConfig {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new SpectroConfigError('config must be an object');
  }
  warnUnknownConfigKeys(config as Record<string, unknown>, KNOWN_KEYS, {
    scope: 'node',
    warn,
  });

  const serviceName = validateServiceName(
    config.serviceName ?? envValue(env, 'OTEL_SERVICE_NAME'),
    config.serviceName === undefined ? 'serviceName (or OTEL_SERVICE_NAME)' : 'serviceName',
  );
  const environment =
    validateOptionalString(config.environment, 'environment') ?? envValue(env, 'NODE_ENV');
  const release = validateOptionalString(config.release, 'release');
  const endpoints = resolveEndpoints(config, env, warn);
  const headersEnv = env['OTEL_EXPORTER_OTLP_HEADERS'];
  const headers =
    headersEnv === undefined || headersEnv.trim().length === 0 ? {} : parseOtlpHeaders(headersEnv);
  const { sampling, samplerMode } = resolveSampling(config, env);

  if (
    config.redactor !== undefined &&
    (typeof config.redactor !== 'object' ||
      config.redactor === null ||
      typeof config.redactor.redact !== 'function')
  ) {
    throw new SpectroConfigError('redactor must be an object with a redact(key, value) function');
  }
  if (
    config.resourceAttributes !== undefined &&
    (typeof config.resourceAttributes !== 'object' ||
      config.resourceAttributes === null ||
      Array.isArray(config.resourceAttributes))
  ) {
    throw new SpectroConfigError('resourceAttributes must be an object');
  }
  const resourceEnv = envValue(env, 'OTEL_RESOURCE_ATTRIBUTES');
  const resourceAttributes: Attributes = {
    ...(resourceEnv === undefined ? {} : parseResourceAttributesEnv(resourceEnv)),
    ...config.resourceAttributes,
  };
  const sveltekit = validateSvelteKitOptions(config.sveltekit);
  const sdkDisabled = envValue(env, 'OTEL_SDK_DISABLED')?.toLowerCase() === 'true';

  const resolved: ResolvedNodeConfig = {
    serviceName,
    endpoints,
    headers,
    sampling,
    samplerMode,
    redactEmail: validateBoolean(config.redactEmail, 'redactEmail', true),
    logLevel: validateLogLevel(config.logLevel),
    consoleLogs: validateBoolean(config.consoleLogs, 'consoleLogs', true),
    runtimeMetrics: validateBoolean(config.runtimeMetrics, 'runtimeMetrics', true),
    shutdownSignals: validateBoolean(config.shutdownSignals, 'shutdownSignals', true),
    enabled: validateBoolean(config.enabled, 'enabled', true),
    sdkDisabled,
    resourceAttributes,
    identitySource: {},
  };
  if (environment !== undefined) {
    resolved.environment = environment;
  }
  if (release !== undefined) {
    resolved.release = release;
  }
  if (config.redactor !== undefined) {
    resolved.redactor = config.redactor;
  }
  if (sveltekit !== undefined) {
    resolved.sveltekit = sveltekit;
  }

  // Identity for duplicate-init comparison: resolved values, so a
  // config value and the env value it overrides compare equal.
  // `endpoint` carries every resolved signal URL, so any endpoint
  // difference is a critical-field difference. Headers are excluded:
  // credentials never enter an identity record.
  const identity: Record<string, unknown> = {
    serviceName,
    endpoint: JSON.stringify(endpoints),
    sampling: { ratio: sampling.ratio, forceKeep: sampling.forceKeep },
    samplerMode,
    redactEmail: resolved.redactEmail,
    logLevel: resolved.logLevel,
    consoleLogs: resolved.consoleLogs,
    runtimeMetrics: resolved.runtimeMetrics,
    shutdownSignals: resolved.shutdownSignals,
    enabled: resolved.enabled,
    sdkDisabled,
    resourceAttributes,
  };
  if (environment !== undefined) {
    identity['environment'] = environment;
  }
  if (release !== undefined) {
    identity['release'] = release;
  }
  if (config.redactor !== undefined) {
    identity['redactor'] = config.redactor;
  }
  if (sveltekit !== undefined) {
    identity['sveltekit'] = sveltekit;
  }
  resolved.identitySource = identity;
  return resolved;
}
