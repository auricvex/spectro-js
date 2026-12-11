/**
 * spectro browser entry: browser `init()`, guard, logger, `traced()`,
 * `captureException()`, `setUser()`, and `setEnabled()`.
 *
 * One call collects navigation, Core Web Vitals, errors, minimal
 * user actions, fetch spans, and logs over OTLP/JSON to the
 * same-origin relay by default, or to a generic direct endpoint
 * (spec section 7). The browser configuration type has no credential
 * fields by construction, consent gates all collection, and
 * telemetry never crashes the application.
 */
import { buildConfigIdentity, decideInit, getActiveInstance } from '../core/lifecycle.js';
import type { SpectroGuard } from '../types.js';
import { SpectroConfigError } from '../types.js';
import {
  type BrowserConfig,
  browserWarnOnce,
  evaluateEnabledFunction,
  resolveBrowserConfig,
} from './config.js';
import { BrowserInstance } from './instance.js';

export { captureException, diagnostics, logger, traced } from '../core/dispatch.js';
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
export type { BrowserConfig } from './config.js';

/**
 * Start browser telemetry. One call, one required field
 * (serviceName). Duplicate `init()` with an identical normalized
 * config returns the existing guard (the HMR path) and never
 * double-wraps fetch; a differing serviceName, endpoint, relayPath,
 * environment, or release throws; other differences warn once and
 * are ignored. Init after shutdown throws. Calling this outside a
 * browser throws immediately.
 */
export function init(config: BrowserConfig): SpectroGuard {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new SpectroConfigError(
      '@auricvex/spectro/browser init() requires a browser; use @auricvex/spectro/node on the server',
    );
  }
  const resolved = resolveBrowserConfig(config, window.location.origin, browserWarnOnce, {
    deferEnabledEvaluation: true,
  });
  const decision = decideInit(buildConfigIdentity(resolved.identitySource));
  if (decision.action === 'return-existing') {
    decision.record.diagnostics?.increment('initIgnored');
    if (decision.differingOther.length > 0) {
      browserWarnOnce(
        `spectro: duplicate init() ignored; differing options (${decision.differingOther.join(', ')}) ` +
          'do not take effect, first init wins',
      );
    }
    return decision.record.guard;
  }
  if (typeof config.enabled === 'function') {
    resolved.enabled = evaluateEnabledFunction(config.enabled);
  }
  return new BrowserInstance(resolved, browserWarnOnce);
}

/**
 * Attach an opaque user ID to subsequent browser telemetry, or clear
 * it with null. There are deliberately no email/name/profile fields.
 * While consent is off the ID is dropped, not retained (spec 4.5).
 * Safe no-op before init and after shutdown.
 */
export function setUser(user: { id: string } | null): void {
  try {
    const instance = getActiveInstance();
    if (instance instanceof BrowserInstance) {
      instance.setUser(user);
    }
  } catch {
    // Telemetry never crashes the app.
  }
}

/**
 * Runtime consent switch (spec 7.4). Granting installs
 * instrumentations then, with no backfill; revoking removes them,
 * purges queues, and clears the stored user. Safe no-op before init.
 */
export function setEnabled(enabled: boolean): void {
  try {
    getActiveInstance()?.setEnabled(enabled);
  } catch {
    // Telemetry never crashes the app.
  }
}
