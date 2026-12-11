import { SpanStatusCode } from '@opentelemetry/api';

import { errorFingerprint, extractErrorInfo } from '../core/fingerprint.js';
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
 * 10.3, 10.4): downstream throws and `handleError` both record
 * the exception on the request span plus an error log, and
 * `handleError` returns a generic message with the trace ID (or
 * a generated correlation ID) as the user-facing error ID.
 * Internal messages never reach the client through spectro.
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
 * Record an error thrown by a downstream handler: exception on
 * the request span (root when present; spectro does not set the
 * native root's status — SvelteKit owns it) and an error log via
 * the capture path, which force-keeps past ratio sampling. The
 * caller rethrows the original error unchanged.
 */
export function recordDownstreamError(
  state: ServerState,
  event: SpectroRequestEvent,
  error: unknown,
  fallbackSpan: SpectroSpanLike | undefined,
): void {
  try {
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
    const status = thrownStatus(error);
    state.server.captureException(error, {
      'http.route': routePattern(event),
      ...(status !== undefined ? { 'http.response.status_code': status } : {}),
    });
  } catch {
    // Telemetry never throws into the application.
  }
}

/**
 * Server `handleError` (spec 10.4). Tolerates both Kit input
 * shapes. Expected errors (4xx status, the `error()` path) are
 * recorded at warn level without exception stack noise;
 * unexpected errors record the span exception and an error log
 * with fingerprint. Always returns the generic shape; the input
 * `message` and the error's own message are never reflected.
 */
export function handleServerError(
  state: ServerState | undefined,
  input: SpectroHandleErrorInput,
): SpectroHandleErrorResult {
  let error: unknown;
  let event: SpectroRequestEvent | undefined;
  let status: number | undefined;
  try {
    error = input?.error;
    event = input?.event;
    status =
      typeof input?.status === 'number' &&
      Number.isInteger(input.status) &&
      input.status >= 100 &&
      input.status <= 599
        ? input.status
        : thrownStatus(error);
  } catch {
    error = undefined;
    event = undefined;
    status = undefined;
  }
  const span = requestSpan(event);
  const spanContext = validSpanContext(span);
  const errorId = spanContext?.traceId ?? correlationId();
  const expected = status !== undefined && status >= 400 && status < 500;
  try {
    if (state !== undefined) {
      const route = routePattern(event);
      const attributes: Attributes = {
        'http.route': route,
        'spectro.error_id': errorId,
        ...(status !== undefined ? { 'http.response.status_code': status } : {}),
      };
      if (expected) {
        // Warn, no stack: an expected 4xx is control flow, not a
        // failure. Counted as a captured error so diagnostics
        // explain the record either way.
        state.server.diagnostics.increment('errorsCaptured');
        const info = extractErrorInfo(error);
        state.server.logger.warn(info.message, {
          ...attributes,
          'error.type': info.name,
          'exception.type': info.name,
          'spectro.error.fingerprint': errorFingerprint(error),
        });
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
