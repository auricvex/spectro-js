import {
  createWarnOnce,
  validateBrowserEndpoint,
  validateLogLevel,
  validateRatio,
  validateRelayPath,
  validateServiceName,
  type WarnFn,
  warnUnknownConfigKeys,
} from '../core/config.js';
import type { LogLevel, Redactor } from '../types.js';
import { SpectroConfigError } from '../types.js';

/**
 * Browser configuration (spec sections 4.4, 5.3, 5.4). There are
 * deliberately no credential fields of any kind: a browser config
 * object is safe to commit and safe to bundle by construction.
 */
export interface BrowserConfig {
  /** The only required field. */
  serviceName: string;
  environment?: string;
  /** Maps to resource service.version and spectro.release. */
  release?: string;
  /** Same-origin relay base path. Default '/__spectro'. */
  relayPath?: string;
  /**
   * Generic mode: absolute OTLP/HTTP base URL. Mutually exclusive
   * with relayPath; setting both throws at init. No credential fields
   * exist in browser configuration.
   */
  endpoint?: string;
  /** Session-based sampling. Default ratio 1.0. */
  sampling?: { ratio?: number };
  redactor?: Redactor;
  /** Redact email addresses everywhere. Default true. */
  redactEmail?: boolean;
  /**
   * Consent gate: boolean, or a function evaluated once at init.
   * Runtime changes go through setEnabled(). Default true.
   */
  enabled?: boolean | (() => boolean);
  /** Default true, minimal (no text, values, or element IDs). */
  userActions?: boolean;
  /** Default true. */
  webVitals?: boolean;
  /** Default true. */
  navigation?: boolean;
  /** Default true. */
  fetchSpans?: boolean;
  /** Default false. */
  consoleCapture?: boolean;
  /** Default false. */
  resourceTiming?: boolean;
  /** Cross-origin fetch targets that may receive traceparent. */
  propagateTraceHeaderCorsUrls?: (string | RegExp)[];
  /** Default 'info'. */
  logLevel?: LogLevel;
}

export interface ResolvedBrowserConfig {
  serviceName: string;
  environment: string | undefined;
  release: string | undefined;
  /** Relay base path, or undefined in direct-endpoint mode. */
  relayPath: string | undefined;
  /** Direct OTLP base URL, or undefined in relay mode. */
  endpoint: string | undefined;
  /** Absolute signal URLs the transport posts to. */
  tracesUrl: string;
  logsUrl: string;
  samplingRatio: number;
  redactor: Redactor | undefined;
  redactEmail: boolean;
  /** Consent state evaluated once at init. */
  enabled: boolean;
  userActions: boolean;
  webVitals: boolean;
  navigation: boolean;
  fetchSpans: boolean;
  consoleCapture: boolean;
  resourceTiming: boolean;
  propagateTraceHeaderCorsUrls: readonly (string | RegExp)[];
  logLevel: LogLevel;
  /** Normalized plain-data view for duplicate-init comparison. */
  identitySource: Record<string, unknown>;
}

/** Evaluate the consent function form of `enabled`, exactly once. */
export function evaluateEnabledFunction(fn: () => boolean): boolean {
  let result: unknown;
  try {
    result = fn();
  } catch {
    throw new SpectroConfigError('enabled function threw during init');
  }
  if (typeof result !== 'boolean') {
    throw new SpectroConfigError('enabled function must return a boolean');
  }
  return result;
}

const KNOWN_KEYS: readonly string[] = [
  'serviceName',
  'environment',
  'release',
  'relayPath',
  'endpoint',
  'sampling',
  'redactor',
  'redactEmail',
  'enabled',
  'userActions',
  'webVitals',
  'navigation',
  'fetchSpans',
  'consoleCapture',
  'resourceTiming',
  'propagateTraceHeaderCorsUrls',
  'logLevel',
];

function optionalBoolean(value: boolean | undefined, field: string, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    throw new SpectroConfigError(`${field} must be a boolean`);
  }
  return value;
}

function optionalNonEmptyString(value: string | undefined, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SpectroConfigError(`${field} must be a non-empty string when set`);
  }
  return value.trim();
}

/** Shared warn-once for browser config/lifecycle warnings. */
export const browserWarnOnce: WarnFn = createWarnOnce();

/**
 * Validate and normalize browser config. Invalid configuration throws
 * synchronously naming the field (spec 5.1); unknown keys warn once
 * and never throw. `origin` is the page origin used to absolutize the
 * relay signal URLs.
 */
export function resolveBrowserConfig(
  config: BrowserConfig,
  origin: string,
  warn: WarnFn = browserWarnOnce,
  options: { deferEnabledEvaluation?: boolean } = {},
): ResolvedBrowserConfig {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new SpectroConfigError('browser config must be an object');
  }
  warnUnknownConfigKeys(config as unknown as Record<string, unknown>, KNOWN_KEYS, {
    scope: 'browser',
    warn,
  });
  const serviceName = validateServiceName(config.serviceName);
  const environment = optionalNonEmptyString(config.environment, 'environment');
  const release = optionalNonEmptyString(config.release, 'release');
  if (config.endpoint !== undefined && config.relayPath !== undefined) {
    throw new SpectroConfigError(
      'endpoint and relayPath are mutually exclusive; set only one of them',
    );
  }
  const endpoint =
    config.endpoint === undefined ? undefined : validateBrowserEndpoint(config.endpoint);
  const relayPath =
    endpoint === undefined ? validateRelayPath(config.relayPath ?? '/__spectro') : undefined;
  const base = endpoint ?? `${origin}${relayPath ?? '/__spectro'}`;
  if (
    config.sampling !== undefined &&
    (typeof config.sampling !== 'object' ||
      config.sampling === null ||
      Array.isArray(config.sampling))
  ) {
    throw new SpectroConfigError('sampling must be an object');
  }
  const samplingRatio = validateRatio(config.sampling?.ratio);
  if (
    config.redactor !== undefined &&
    (typeof config.redactor !== 'object' ||
      config.redactor === null ||
      typeof config.redactor.redact !== 'function')
  ) {
    throw new SpectroConfigError('redactor must be an object with a redact(key, value) function');
  }
  let enabled: boolean;
  if (config.enabled === undefined) {
    enabled = true;
  } else if (typeof config.enabled === 'function') {
    // Evaluated exactly once, at init (spec 7.4): it exists to read a
    // consent cookie at startup. Runtime changes use setEnabled().
    // The caller may defer evaluation until it knows this init will
    // actually create the instance, so a duplicate init (HMR) never
    // re-evaluates it.
    enabled =
      options.deferEnabledEvaluation === true ? true : evaluateEnabledFunction(config.enabled);
  } else if (typeof config.enabled === 'boolean') {
    enabled = config.enabled;
  } else {
    throw new SpectroConfigError('enabled must be a boolean or a function returning a boolean');
  }
  const propagate = config.propagateTraceHeaderCorsUrls ?? [];
  if (
    !Array.isArray(propagate) ||
    propagate.some((entry) => typeof entry !== 'string' && !(entry instanceof RegExp))
  ) {
    throw new SpectroConfigError(
      'propagateTraceHeaderCorsUrls must be an array of strings and RegExps',
    );
  }
  const resolved: ResolvedBrowserConfig = {
    serviceName,
    environment,
    release,
    relayPath,
    endpoint,
    tracesUrl: `${base}/v1/traces`,
    logsUrl: `${base}/v1/logs`,
    samplingRatio,
    redactor: config.redactor,
    redactEmail: optionalBoolean(config.redactEmail, 'redactEmail', true),
    enabled,
    userActions: optionalBoolean(config.userActions, 'userActions', true),
    webVitals: optionalBoolean(config.webVitals, 'webVitals', true),
    navigation: optionalBoolean(config.navigation, 'navigation', true),
    fetchSpans: optionalBoolean(config.fetchSpans, 'fetchSpans', true),
    consoleCapture: optionalBoolean(config.consoleCapture, 'consoleCapture', false),
    resourceTiming: optionalBoolean(config.resourceTiming, 'resourceTiming', false),
    propagateTraceHeaderCorsUrls: [...propagate],
    logLevel: validateLogLevel(config.logLevel),
    identitySource: {},
  };
  resolved.identitySource = {
    serviceName,
    environment,
    release,
    relayPath,
    endpoint,
    sampling: { ratio: samplingRatio },
    ...(config.redactor === undefined ? {} : { redactor: config.redactor }),
    redactEmail: resolved.redactEmail,
    // A consent function compares by presence, a boolean by value.
    enabled: typeof config.enabled === 'function' ? config.enabled : enabled,
    userActions: resolved.userActions,
    webVitals: resolved.webVitals,
    navigation: resolved.navigation,
    fetchSpans: resolved.fetchSpans,
    consoleCapture: resolved.consoleCapture,
    resourceTiming: resolved.resourceTiming,
    propagateTraceHeaderCorsUrls: [...propagate],
    logLevel: resolved.logLevel,
  };
  return resolved;
}
