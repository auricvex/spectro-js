import { SpanStatusCode } from '@opentelemetry/api';

import { markErrorRecorded } from '../core/error-dedupe.js';
import { errorFingerprint, extractErrorInfo, normalizeErrorType } from '../core/fingerprint.js';
import type { Attributes } from '../types.js';
import {
  correlationId,
  requestSpan,
  routePattern,
  type ServerState,
  validSpanContext,
} from './state.js';
import type {
  SpectroHandleErrorInput,
  SpectroHandleErrorResult,
  SpectroRequestEvent,
  SpectroSpanLike,
} from './types.js';

/**
 * Error recording for the SvelteKit server entry (spec sections
 * 10.3, 10.4): downstream throws and `handleError` record the
 * exception on the request span plus one error log per failure,
 * and `handleError` returns a generic message with the trace ID
 * (or a generated correlation ID) as the user-facing error ID.
 * Internal messages never reach the client through spectro.
 *
 * Expected errors — Kit 3 `kind` `app`/`framework`/`validation`
 * (the `error()` path and Kit's own 4xx), or a known 4xx status
 * in the Kit 2 shape — are warn-level control flow, unless a
 * known status is 5xx. Redirects are control flow entirely.
 * One failure produces one error log: downstream recording and
 * `handleError` dedupe by error object, and span-completion
 * error logs dedupe by trace + fingerprint in the processor.
 */

/** HTTP status carried by a thrown value, when it has a sane one. */
export function thrownStatus(error: unknown): number | undefined {
  try {
    if (typeof error !== 'object' || error === null) {
      return undefined;
    }
    const record = error as Record<string, unknown>;
    for (const key of ['status', 'statusCode'] as const) {
      const value = record[key];
      if (typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599) {
        return value;
      }
    }
  } catch {
    // Throwing getters fail closed to no status.
  }
  return undefined;
}

/**
 * Status a downstream throw will produce, including redirects
 * (300-308): a thrown redirect is control flow with a real
 * status, not a 500. Used for RED completion; `thrownStatus`
 * above stays 400-599 for error classification.
 */
export function downstreamStatus(error: unknown): number | undefined {
  try {
    if (typeof error !== 'object' || error === null) {
      return undefined;
    }
    const record = error as Record<string, unknown>;
    for (const key of ['status', 'statusCode'] as const) {
      const value = record[key];
      if (typeof value === 'number' && Number.isInteger(value) && value >= 300 && value <= 599) {
        return value;
      }
    }
  } catch {
    // Throwing getters fail closed to no status.
  }
  return undefined;
}

/** Kit `redirect()` shape: 3xx status plus a location string. */
export function isRedirectThrow(error: unknown): boolean {
  try {
    if (typeof error !== 'object' || error === null) {
      return false;
    }
    const record = error as Record<string, unknown>;
    const status = downstreamStatus(error);
    return (
      status !== undefined &&
      status >= 300 &&
      status <= 308 &&
      typeof record['location'] === 'string'
    );
  } catch {
    return false;
  }
}

/**
 * Expected-error classification shared by server and client
 * `handleError`: Kit 3 kinds `app`/`framework`/`validation`
 * are expected unless a known status is 5xx; without a kind
 * (Kit 2, or `unknown`), expected iff the known status is 4xx.
 */
export function isExpectedError(kind: unknown, status: number | undefined): boolean {
  if (kind === 'app' || kind === 'framework' || kind === 'validation') {
    return status === undefined || status < 500;
  }
  return status !== undefined && status >= 400 && status < 500;
}

/** Known status from a handleError input and/or its error value. */
export function knownErrorStatus(inputStatus: unknown, error: unknown): number | undefined {
  if (
    typeof inputStatus === 'number' &&
    Number.isInteger(inputStatus) &&
    inputStatus >= 100 &&
    inputStatus <= 599
  ) {
    return inputStatus;
  }
  return thrownStatus(error);
}

function recordOnSpan(span: SpectroSpanLike | undefined, error: unknown): void {
  if (span === undefined) {
    return;
  }
  try {
    const info = extractErrorInfo(error);
    if (error instanceof Error) {
      span.recordException(error);
    } else {
      span.recordException({ name: info.name, message: info.message });
    }
  } catch {
    // Recording must never replace the application error.
  }
}

/**
 * Record an error thrown by a downstream handler. Redirects
 * record nothing. Expected 4xx throws record the span
 * exception only — `handleError` emits the single warn log.
 * Unexpected throws record the exception and one error log
 * (via the fallback span's processor log, or captureException
 * on the native path), deduped by error object against a
 * later `handleError` for the same failure. The caller
 * rethrows the original error unchanged.
 */
export function recordDownstreamError(
  state: ServerState,
  event: SpectroRequestEvent,
  error: unknown,
  fallbackSpan: SpectroSpanLike | undefined,
): void {
  try {
    if (isRedirectThrow(error)) {
      return;
    }
    const status = thrownStatus(error);
    const expected = status !== undefined && status >= 400 && status < 500;
    if (expected) {
      recordOnSpan(fallbackSpan ?? requestSpan(event), error);
      return;
    }
    if (markErrorRecorded(error)) {
      return;
    }
    if (fallbackSpan !== undefined) {
      // Spectro owns this span: exception plus error status, and
      // the span processor emits the error log on completion
      // (spec 6.5), so capturing here too would double-log.
      recordOnSpan(fallbackSpan, error);
      try {
        const info = extractErrorInfo(error);
        fallbackSpan.setStatus({ code: SpanStatusCode.ERROR, message: info.message });
      } catch {
        // Status is decoration; never mask the throw.
      }
      return;
    }
    recordOnSpan(requestSpan(event), error);
    state.server.captureException(error, {
      'http.route': routePattern(event),
      ...(status !== undefined ? { 'http.response.status_code': status } : {}),
    });
  } catch {
    // Telemetry never throws into the application.
  }
}

const EXPECTED_WARN_LIMIT_PER_MINUTE = 60;
const expectedWarnWindows = new WeakMap<object, { windowStart: number; count: number }>();

/** Rate-cap expected-error warns per instance (60/minute). */
function claimExpectedWarn(state: ServerState): boolean {
  const now = Date.now();
  let window = expectedWarnWindows.get(state);
  if (window === undefined || now - window.windowStart >= 60_000) {
    window = { windowStart: now, count: 0 };
    expectedWarnWindows.set(state, window);
  }
  window.count += 1;
  return window.count <= EXPECTED_WARN_LIMIT_PER_MINUTE;
}

/**
 * Server `handleError` (spec 10.4). Tolerates both Kit input
 * shapes. Expected errors are warn-level without stack noise;
 * unexpected errors record the span exception and an error
 * log with fingerprint, deduped against the downstream
 * record of the same error object. Always returns the generic
 * shape; the input `message` and the error's own message are
 * never reflected to the client.
 */
export function handleServerError(
  state: ServerState | undefined,
  input: SpectroHandleErrorInput,
): SpectroHandleErrorResult {
  let error: unknown;
  let event: SpectroRequestEvent | undefined;
  let status: number | undefined;
  let kind: unknown;
  try {
    error = input?.error;
    event = input?.event;
    kind = input?.kind;
    status = knownErrorStatus(input?.status, error);
  } catch {
    error = undefined;
    event = undefined;
    status = undefined;
    kind = undefined;
  }
  const span = requestSpan(event);
  const spanContext = validSpanContext(span);
  const errorId = spanContext?.traceId ?? correlationId();
  const expected = isExpectedError(kind, status);
  try {
    if (state !== undefined && !markErrorRecorded(error)) {
      const route = routePattern(event);
      const attributes: Attributes = {
        'http.route': route,
        'spectro.error_id': errorId,
        ...(status !== undefined ? { 'http.response.status_code': status } : {}),
      };
      if (expected) {
        // Warn, no stack: an expected error is control flow,
        // not a failure. Counted as captured so diagnostics
        // explain the record either way; rate-capped so a
        // 404 flood cannot flood the log pipeline.
        state.server.diagnostics.increment('errorsCaptured');
        if (claimExpectedWarn(state)) {
          const info = extractErrorInfo(error);
          state.server.logger.warn(info.message, {
            ...attributes,
            'error.type': normalizeErrorType(info.name),
            'exception.type': info.name,
            'spectro.error.fingerprint': errorFingerprint(error),
          });
        } else {
          state.server.diagnostics.increment('errorsRateCapped');
        }
      } else {
        recordOnSpan(span, error);
        state.server.captureException(error, attributes);
      }
    }
  } catch {
    // handleError must always answer with the generic shape.
  }
  return { message: 'Internal Error', errorId };
}
