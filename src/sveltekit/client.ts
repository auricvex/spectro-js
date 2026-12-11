/**
 * spectro SvelteKit client entry: browser `init()` with SvelteKit
 * defaults, client `handleError`, and the optional navigation
 * helper (spec 10.2, 10.4-10.6).
 *
 * This entry is deliberately thin: there is exactly one browser
 * configuration path, so client `init()` delegates to the browser
 * entry unchanged (relay path default '/__spectro', consent gate,
 * session sampling, redaction). The SvelteKit-specific behaviour is
 * only what the browser entry cannot know: the `handleError` input
 * shapes of both Kit majors, and exact route patterns supplied by
 * the application's own navigation functions.
 *
 * Trace joining (spec 10.5) is inherited from the browser entry:
 * the server injects `<meta name="spectro-traceparent">` on HTML
 * responses, and browser init reads and removes it synchronously,
 * linking (never parenting) the initial navigation event to the
 * server span via `spectro.linked_trace_id`. The meta element is
 * removed even when consent is off or the value is malformed or
 * unsampled; in those cases nothing is retained and no link is
 * emitted (spec 7.4: pre-consent data must not exist).
 */

import { trace } from '@opentelemetry/api';

import { type BrowserConfig, init as browserInit } from '../browser/index.js';
import { BrowserInstance } from '../browser/instance.js';
import { randomId } from '../browser/session.js';
import { markErrorRecorded } from '../core/error-dedupe.js';
import { normalizeErrorType } from '../core/fingerprint.js';
import { getActiveInstance } from '../core/lifecycle.js';
import type { Attributes, SpectroGuard } from '../types.js';
import { takePendingRoutePattern, validRoutePattern } from './client-navigation.js';

export type { BrowserConfig } from '../browser/index.js';
export {
  captureException,
  diagnostics,
  logger,
  setEnabled,
  setUser,
  traced,
} from '../browser/index.js';
export type { SpectroGuard } from '../types.js';
export {
  type SpectroAfterNavigate,
  type SpectroBeforeNavigate,
  type SpectroNavigation,
  type SpectroNavigationTarget,
  spectroNavigation,
} from './client-navigation.js';

/**
 * Start browser telemetry with SvelteKit defaults. Called at module
 * evaluation in `src/hooks.client.ts`, which SvelteKit evaluates
 * before hydration, so error/rejection listeners and the fetch
 * wrapper are installed synchronously and first-load errors are
 * captured. The relay defaults to '/__spectro' (include any
 * `paths.base` prefix in `relayPath`); consent is the browser
 * consent gate (`enabled` boolean or function evaluated once, then
 * `setEnabled()`), passed through unchanged.
 */
export function init(config: BrowserConfig): SpectroGuard {
  const guard = browserInit(config);
  const pending = takePendingRoutePattern();
  if (pending.present && guard.enabled && guard instanceof BrowserInstance) {
    // A route pattern observed before init (spectroNavigation wired
    // first) is applied only under consent; while consent is off it
    // is dropped, not retained for a later grant (spec 7.4).
    guard.setRoutePattern(pending.routePattern);
  }
  return guard;
}

/** Input shapes of both Kit majors, destructured tolerantly (D37). */
export interface ClientHandleErrorInput {
  error: unknown;
  event?: {
    route?: { id: string | null } | null;
    url?: URL;
  } | null;
  /** Kit 2: HTTP status of the error. Kit 3 carries it on the error. */
  status?: number;
  /** Kit 2: the expected-error message. Never returned to the user. */
  message?: string;
  /** Kit 3: error kind discriminator. */
  kind?: string;
}

/**
 * SvelteKit client `handleError`: captures the error through the
 * browser pipeline (fingerprint dedupe applies, so an error also
 * seen by the global handlers is one event, spec 7.7) and returns
 * the generic shape with a correlation ID as the user-facing error
 * ID: the active trace ID when a span is active, else the session
 * ID, else a generated ID. The internal error message never reaches
 * the returned object. Expected errors (4xx status, from either
 * input shape) are recorded at warn level without stack noise;
 * unexpected errors go through the force-kept error pipeline.
 * With consent off (or before init) nothing is captured and the
 * generic shape is still returned. Never throws.
 */
export function handleError(input: ClientHandleErrorInput): {
  message: string;
  errorId: string;
} {
  const errorId = correlationId();
  try {
    const safe: ClientHandleErrorInput =
      typeof input === 'object' && input !== null ? input : { error: input };
    const instance = getActiveInstance();
    if (instance instanceof BrowserInstance) {
      const status = extractStatus(safe);
      const attributes: Attributes = {
        'spectro.error_id': errorId,
        'spectro.sveltekit.handle_error': true,
      };
      if (status !== undefined) {
        attributes['http.response.status_code'] = status;
      }
      if (typeof safe.kind === 'string' && /^[a-z][a-z_-]{0,63}$/.test(safe.kind)) {
        attributes['spectro.sveltekit.kind'] = safe.kind;
      }
      const routePattern = validRoutePattern(safe.event?.route?.id);
      if (routePattern !== undefined) {
        attributes['http.route'] = routePattern;
      }
      const expected =
        safe.kind === 'app' || safe.kind === 'framework' || safe.kind === 'validation'
          ? status === undefined || status < 500
          : status !== undefined && status >= 400 && status < 500;
      if (expected) {
        // Expected error: warn level, no exception stack (spec
        // 10.4). The message is an attribute of an internal record
        // and passes through redaction like every log attribute;
        // consent and sampling gate it in the log pipeline.
        if (!markErrorRecorded(safe.error) && claimExpectedWarn(instance)) {
          const message = errorMessage(safe);
          instance.logger.warn('sveltekit.expected_error', {
            ...attributes,
            'error.type': normalizeErrorType(errorName(safe.error)),
            ...(message === undefined ? {} : { 'exception.message': message }),
          });
        }
      } else {
        // The pipeline gates on consent itself (counted as
        // consentDropped while off, never emitted), dedupes by
        // fingerprint against the global handlers, and force-keeps
        // under the session rate cap.
        instance.captureException(safe.error, attributes);
      }
    }
  } catch {
    // Telemetry never crashes the app; the generic shape below is
    // returned regardless.
  }
  return { message: 'Internal Error', errorId };
}

// ---- handleError helpers ----------------------------------------------

function correlationId(): string {
  try {
    const instance = getActiveInstance();
    if (instance instanceof BrowserInstance && instance.enabled) {
      const spanContext = trace.getActiveSpan()?.spanContext();
      if (
        spanContext !== undefined &&
        /^[0-9a-f]{32}$/.test(spanContext.traceId) &&
        !/^0+$/.test(spanContext.traceId)
      ) {
        return spanContext.traceId;
      }
      if (instance.sessionId !== undefined) {
        return instance.sessionId;
      }
    }
  } catch {
    // Fall through to a generated ID.
  }
  // Consent off, before init, or no session yet: a generated ID
  // correlates nothing and exposes no stored identifier.
  return randomId();
}

function extractStatus(input: ClientHandleErrorInput): number | undefined {
  const fromInput = validStatus(input.status);
  if (fromInput !== undefined) {
    return fromInput;
  }
  const error = input.error;
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { status?: unknown; statusCode?: unknown };
    return validStatus(candidate.status) ?? validStatus(candidate.statusCode);
  }
  return undefined;
}

function validStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599
    ? value
    : undefined;
}

function errorName(error: unknown): string {
  try {
    if (error instanceof Error && error.name.length > 0) {
      return error.name.slice(0, 128);
    }
    if (typeof error === 'object' && error !== null) {
      const name = (error as { name?: unknown }).name;
      if (typeof name === 'string' && name.length > 0) {
        return name.slice(0, 128);
      }
    }
  } catch {
    // A throwing getter must not break handleError.
  }
  return 'Error';
}

function errorMessage(input: ClientHandleErrorInput): string | undefined {
  try {
    if (input.error instanceof Error && input.error.message.length > 0) {
      return input.error.message.slice(0, 1024);
    }
    if (typeof input.message === 'string' && input.message.length > 0) {
      return input.message.slice(0, 1024);
    }
    if (typeof input.error === 'string' && input.error.length > 0) {
      return input.error.slice(0, 1024);
    }
    if (typeof input.error === 'object' && input.error !== null) {
      const message = (input.error as { message?: unknown }).message;
      if (typeof message === 'string' && message.length > 0) {
        return message.slice(0, 1024);
      }
    }
  } catch {
    // A throwing getter must not break handleError.
  }
  return undefined;
}

const EXPECTED_WARN_LIMIT_PER_MINUTE = 60;
const expectedWarnWindows = new WeakMap<object, { windowStart: number; count: number }>();

/** Rate-cap expected-error warns per instance (60/minute). */
function claimExpectedWarn(instance: object): boolean {
  const now = Date.now();
  let window = expectedWarnWindows.get(instance);
  if (window === undefined || now - window.windowStart >= 60_000) {
    window = { windowStart: now, count: 0 };
    expectedWarnWindows.set(instance, window);
  }
  window.count += 1;
  return window.count <= EXPECTED_WARN_LIMIT_PER_MINUTE;
}
