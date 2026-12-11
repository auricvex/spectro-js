/**
 * spectro Node.js entry: server `init()`, guard, logger, `traced()`,
 * diagnostics, and HTTP RED metric helpers.
 *
 * One call composes traces, logs, and metrics over OTLP/HTTP with
 * redaction before export (spec section 6). With no endpoint
 * configured spectro runs console-only and says so at init; it never
 * defaults to localhost. Upstream credentials come from
 * `OTEL_EXPORTER_OTLP_HEADERS` in the server environment only.
 */
import { createWarnOnce } from '../core/config.js';
import { buildConfigIdentity, decideInit, getInstanceRecord } from '../core/lifecycle.js';
import type { SpectroGuard } from '../types.js';
import { SpectroConfigError } from '../types.js';
import { type NodeConfig, resolveNodeConfig } from './config.js';
import { duplicateCriticalDifferences } from './duplicate.js';
import { NodeInstance } from './instance.js';
import { getNodeInstanceInternals } from './internal.js';
import type { HttpServerRequestRecord } from './metrics.js';

export { captureException, diagnostics, logger, traced } from '../core/dispatch.js';
export type { RelayLimits } from '../relay/index.js';
export type {
  Attributes,
  AttributeValue,
  Diagnostics,
  Logger,
  LogLevel,
  OtelEscapeHatch,
  Redactor,
  SamplingConfig,
  SamplingRule,
  SpectroGuard,
  TracedOptions,
} from '../types.js';
export { SpectroConfigError } from '../types.js';
export type { NodeConfig, SvelteKitServerOptions } from './config.js';
export type { HttpServerRequestRecord } from './metrics.js';

const warnOnce = createWarnOnce((message) => {
  process.stderr.write(`${message}\n`);
});

/**
 * Start server telemetry: traces, logs, and metrics over OTLP/HTTP
 * with redaction before export. One call, one required field
 * (serviceName, from config or OTEL_SERVICE_NAME).
 *
 * Duplicate `init()` with an identical normalized config returns the
 * existing guard (the HMR path); a differing serviceName, endpoint,
 * environment, or release throws; other differences warn once and
 * are ignored — including invalid non-critical options, which are
 * never validated because they will never take effect (identity is
 * checked before validation). Init after shutdown throws. Calling
 * this outside Node.js throws immediately. The config argument is
 * optional: `init()` alone is satisfied entirely from OTEL_* env.
 */
export function init(config: NodeConfig = {}): SpectroGuard {
  if (
    typeof process === 'undefined' ||
    typeof process.versions?.node !== 'string' ||
    process.versions.node.length === 0
  ) {
    throw new SpectroConfigError(
      '@auricvex/spectro/node init() requires Node.js; use @auricvex/spectro/browser in a browser',
    );
  }
  const existing = getInstanceRecord();
  if (existing !== undefined && existing.state !== 'active') {
    // Init after shutdown throws regardless of config validity.
    decideInit({ scalars: {}, functions: {} });
  }
  let resolved: ReturnType<typeof resolveNodeConfig>;
  try {
    resolved = resolveNodeConfig(config, process.env, warnOnce);
  } catch (error) {
    if (existing !== undefined && error instanceof SpectroConfigError) {
      // Identity before validation: a duplicate init whose critical
      // fields match returns the existing guard and warn-ignores
      // the invalid non-critical options instead of throwing.
      const differingCritical = duplicateCriticalDifferences(
        config,
        process.env,
        existing.identity.scalars,
        warnOnce,
      );
      if (differingCritical.length > 0) {
        throw new SpectroConfigError(
          `spectro is already initialized with a different ${differingCritical.join(', ')}; ` +
            'two different services in one process is a bug',
        );
      }
      existing.diagnostics?.increment('initIgnored');
      warnOnce(
        'spectro: duplicate init() ignored; differing options do not take effect, ' +
          'first init wins',
      );
      return existing.guard;
    }
    throw error;
  }
  const decision = decideInit(buildConfigIdentity(resolved.identitySource));
  if (decision.action === 'return-existing') {
    decision.record.diagnostics?.increment('initIgnored');
    if (decision.differingOther.length > 0) {
      warnOnce(
        `spectro: duplicate init() ignored; differing options (${decision.differingOther.join(', ')}) ` +
          'do not take effect, first init wins',
      );
    }
    return decision.record.guard;
  }
  return new NodeInstance(resolved, warnOnce);
}

/**
 * Record one completed HTTP server request (RED metrics). Method
 * and error.type are normalized inside; `route` must be the route
 * pattern, never a concrete path. Safe no-op before init.
 */
export function recordHttpServerRequest(record: HttpServerRequestRecord): void {
  try {
    getNodeInstanceInternals()?.recordHttpServerRequest(record);
  } catch {
    // Telemetry never crashes the app.
  }
}

/**
 * Increment the active-requests gauge; returns an idempotent
 * completion callback that decrements exactly once. Safe no-op
 * before init.
 */
export function httpServerRequestStarted(method: string): () => void {
  try {
    return getNodeInstanceInternals()?.httpServerRequestStarted(method) ?? (() => {});
  } catch {
    return () => {};
  }
}
