/**
 * spectro SvelteKit server entry: `handle` and `handleError`.
 * All options come from `init({ sveltekit: {...} })` in
 * `src/instrumentation.server.ts`; there is no separate handle
 * factory (spec section 10.3, D25).
 *
 * ```ts
 * // src/hooks.server.ts
 * import { handle, handleError } from '@auricvex/spectro/sveltekit';
 * export { handle, handleError };
 * ```
 *
 * Composing with application hooks uses SvelteKit's `sequence`,
 * spectro first so relay interception and metrics wrap
 * everything; relay requests then bypass application hooks, and
 * `sveltekit.relayAuth` is the one auth point for relay traffic.
 *
 * The event types are minimal structural shapes (see types.ts):
 * `@sveltejs/kit` is an optional peer, so this entry must build
 * and typecheck without Kit installed, while remaining
 * assignable to Kit's `Handle`/`HandleServerError` in an
 * application that has it.
 */
import { context, ROOT_CONTEXT, type Span, SpanKind, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

import { markErrorRecorded } from '../core/error-dedupe.js';
import { extractErrorInfo, normalizeErrorType } from '../core/fingerprint.js';
import { downstreamStatus, handleServerError, recordDownstreamError } from './errors.js';
import { handleRelayRequest, relaySignal, warnOnBaseMismatch } from './relay.js';
import { observeResponse, traceparentTransform } from './response.js';
import {
  activeSpan,
  instanceState,
  isPrerenderRequest,
  requestMethod,
  rootSpan,
  routePattern,
  serverState,
  stampDroppedSpans,
  traceparentOf,
  validSpanContext,
  warnOnce,
} from './state.js';
import type {
  SpectroHandleErrorInput,
  SpectroHandleErrorResult,
  SpectroHandleInput,
  SpectroRequestEvent,
  SpectroSpanLike,
} from './types.js';

export type { NodeConfig, SvelteKitServerOptions } from '../node/index.js';
export type {
  SpectroHandleErrorInput,
  SpectroHandleErrorResult,
  SpectroHandleInput,
  SpectroRequestEvent,
  SpectroResolve,
  SpectroResolveOptions,
  SpectroSpanLike,
} from './types.js';

const propagator = new W3CTraceContextPropagator();

/**
 * Raw request pathname (base included), the only pathname
 * relay interception keys on. `event.url.pathname` is not
 * used: SvelteKit strips data-request (`__data.json`) and
 * remote-function markers from `event.url`, so a diverted
 * request could carry a relay-looking `event.url` while its
 * real path is elsewhere (and vice versa). `event.url` is
 * trusted for its origin only.
 */
function pathnameOf(event: SpectroRequestEvent): string {
  try {
    return new URL(event.request.url).pathname;
  } catch {
    // Fall through to the event URL for malformed requests.
  }
  try {
    return typeof event.url?.pathname === 'string' ? event.url.pathname : '';
  } catch {
    return '';
  }
}

function isDefaultRelayPath(pathname: string): boolean {
  return (
    pathname === '/__spectro/v1/traces' ||
    pathname === '/__spectro/v1/logs' ||
    pathname.endsWith('/__spectro/v1/traces') ||
    pathname.endsWith('/__spectro/v1/logs')
  );
}

function relayUnavailableResponse(): Response {
  return new Response(JSON.stringify({ error: 'spectro_not_initialized' }), {
    status: 503,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/**
 * SvelteKit `handle`: relay interception, RED metrics by route
 * pattern, root-span enrichment, and trace-context injection.
 * Never duplicates SvelteKit's native spans when native tracing
 * is on (the default); with `sveltekit.nativeTracing: false` it
 * creates one server span per request honouring the incoming
 * `traceparent`.
 *
 * Before `init()` (missing `instrumentation.server.ts`) and
 * after shutdown, application requests pass through
 * uninstrumented and relay paths return 503 — never a crash
 * (spec section 4.8).
 */
export async function handle<E extends SpectroRequestEvent>(
  input: SpectroHandleInput<E>,
): Promise<Response> {
  const event = input.event;
  const resolve = input.resolve;
  const pathname = pathnameOf(event);
  const state = serverState();

  if (isPrerenderRequest(event)) {
    // Build-time prerendering is not a user request: no relay
    // interception, no RED metrics, no trace-context injection
    // (a baked-in build trace ID in the static HTML would link
    // every visitor to a build-time trace), and the native
    // spans are stamped/marked so they never export.
    stampDroppedSpans(event, 'spectro.prerender');
    return resolve(event);
  }

  if (state === undefined) {
    if (instanceState() === 'uninitialized') {
      warnOnce(
        undefined,
        'handle-before-init',
        'spectro: the SvelteKit handle ran before init(); add ' +
          'src/instrumentation.server.ts calling init() from ' +
          '@auricvex/spectro/node. Application requests pass through ' +
          'uninstrumented and relay paths return 503 until then.',
      );
    }
    if (isDefaultRelayPath(pathname)) {
      stampDroppedSpans(event, 'spectro.relay');
      return relayUnavailableResponse();
    }
    return resolve(event);
  }

  const signal = relaySignal(pathname, state.relayPath, state.basePath);
  if (signal !== undefined) {
    // Relay requests: no RED metrics, no enrichment. Stamp the
    // native root/active spans and mark the trace dropped
    // before delegation, so no native, sequenced, load, or
    // auth-callback span for telemetry traffic exports under
    // any sampler mode; the unsampled context below is the
    // second layer. Interception wins over application routes
    // and hooks (spec 10.3).
    stampDroppedSpans(event, 'spectro.relay');
    const existing = validSpanContext(rootSpan(event) ?? activeSpan());
    const unsampled =
      existing === undefined
        ? ROOT_CONTEXT
        : trace.setSpan(
            context.active(),
            trace.wrapSpanContext({
              traceId: existing.traceId,
              spanId: existing.spanId,
              traceFlags: 0,
            }),
          );
    return context.with(unsampled, () => handleRelayRequest(state, event, signal));
  }
  warnOnBaseMismatch(state, pathname);

  const method = requestMethod(event);
  const routeAtStart = routePattern(event);
  const startedAt = performance.now();
  const enabled = state.server.isEnabled();
  const gaugeDone = state.internals.httpServerRequestStarted(method);

  let fallbackSpan: SpectroSpanLike | undefined;
  let completed = false;
  const complete = (statusCode: number | undefined, errorType?: string): void => {
    if (completed) {
      return;
    }
    completed = true;
    try {
      const routeAtCompletion = routePattern(event);
      state.internals.recordHttpServerRequest({
        method,
        route: routeAtCompletion !== 'unmatched' ? routeAtCompletion : routeAtStart,
        // Absent when no response was ever sent (abort while
        // resolve was pending): no fabricated status attribute.
        ...(statusCode !== undefined ? { statusCode } : {}),
        durationSeconds: Math.max(0, (performance.now() - startedAt) / 1000),
        ...(errorType !== undefined ? { errorType } : {}),
      });
    } catch {
      // Metrics must never break the response.
    }
    if (fallbackSpan !== undefined) {
      try {
        if (statusCode !== undefined) {
          fallbackSpan.setAttribute('http.response.status_code', statusCode);
        }
        if (
          errorType !== undefined &&
          ((statusCode !== undefined && statusCode >= 500) || errorType === 'aborted')
        ) {
          fallbackSpan.setAttribute('error.type', normalizeErrorType(errorType));
        }
      } catch {
        // Attributes are decoration.
      }
      try {
        fallbackSpan.end?.();
      } catch {
        // Already ended.
      }
    }
    gaugeDone();
  };

  const root = rootSpan(event);
  const active = activeSpan();
  let injectionTraceparent: string | undefined;
  let parentContext = context.active();

  if (state.nativeTracing) {
    const enrich = root ?? active;
    if (enrich !== undefined && enabled) {
      try {
        if (routeAtStart !== 'unmatched') {
          enrich.setAttribute('http.route', routeAtStart);
        }
        enrich.setAttribute('spectro.sveltekit.route', routeAtStart);
        enrich.setAttribute('http.request.method', method);
      } catch {
        // Enrichment must never break the request.
      }
    }
    if (root === undefined && active === undefined && enabled) {
      warnOnce(
        state.internals,
        'native-tracing-missing',
        'spectro: sveltekit.nativeTracing is true (the default) but no ' +
          'SvelteKit native root span was present; enable SvelteKit ' +
          'tracing in the app config, or set sveltekit.nativeTracing ' +
          'to false so spectro creates the server span.',
      );
    }
    const spanContext = validSpanContext(root ?? active);
    if (enabled && spanContext?.sampled === true) {
      injectionTraceparent = traceparentOf(spanContext);
    }
    if (root !== undefined && active === undefined) {
      // Resolve inside the root context so downstream traced()
      // and logger calls correlate with the native trace. When
      // a sequenced child is already active, its context is the
      // one SvelteKit intends downstream code to see.
      parentContext = trace.setSpan(context.active(), root as unknown as Span);
    }
  } else {
    if (root !== undefined && enabled) {
      warnOnce(
        state.internals,
        'native-tracing-mismatch',
        'spectro: sveltekit.nativeTracing is false but SvelteKit ' +
          'native tracing produced a root span; spectro will create ' +
          'its own server span as configured, which duplicates the ' +
          'native one. Enable nativeTracing or disable SvelteKit tracing.',
      );
    }
    if (active === undefined) {
      // Honour the incoming traceparent (W3C only; baggage is
      // dropped, spec 6.6).
      try {
        parentContext = propagator.extract(context.active(), event.request.headers, {
          get: (headers, key) => headers.get(key) ?? undefined,
          keys: (headers) => [...headers.keys()],
        });
      } catch {
        parentContext = context.active();
      }
    }
    try {
      const tracer = state.server.tracer();
      if (tracer !== undefined) {
        const span = tracer.startSpan(
          `${method} ${routeAtStart}`,
          {
            kind: SpanKind.SERVER,
            attributes: {
              'http.request.method': method,
              'spectro.sveltekit.route': routeAtStart,
              ...(routeAtStart !== 'unmatched' ? { 'http.route': routeAtStart } : {}),
              'url.scheme': safeScheme(event),
            },
          },
          parentContext,
        );
        fallbackSpan = span;
        parentContext = trace.setSpan(parentContext, span);
        const spanContext = validSpanContext(span);
        if (enabled && spanContext?.sampled === true) {
          injectionTraceparent = traceparentOf(spanContext);
        }
      }
    } catch {
      fallbackSpan = undefined;
    }
  }

  const runResolve = (): Promise<Response> | Response =>
    resolve(
      event,
      injectionTraceparent === undefined
        ? undefined
        : { transformPageChunk: traceparentTransform(injectionTraceparent) },
    );

  // Abort while resolve is still pending: the client is gone
  // before any response existed, so RED/gauge/fallback-span
  // complete immediately with error.type=aborted and NO
  // status_code attribute (none was sent). Resolve is still
  // awaited — handle must return its response to SvelteKit —
  // but a late body is cancelled and a late throw records
  // nothing further. Exactly-once against a late return/throw
  // is the `completed` guard in complete(). A HEAD request
  // aborted before its response is an abort like any other;
  // only post-response HEAD body cancellation is routine.
  let requestSignal: AbortSignal | undefined;
  try {
    requestSignal = event.request.signal;
  } catch {
    requestSignal = undefined;
  }
  let abortRecorded = false;
  const onAbortBeforeResponse = (): void => {
    if (completed) {
      return;
    }
    abortRecorded = true;
    complete(undefined, 'aborted');
  };
  try {
    if (requestSignal !== undefined) {
      if (requestSignal.aborted) {
        onAbortBeforeResponse();
      } else {
        requestSignal.addEventListener('abort', onAbortBeforeResponse, { once: true });
      }
    }
  } catch {
    // Abort observation is best-effort.
  }
  const removeAbortListener = (): void => {
    try {
      requestSignal?.removeEventListener('abort', onAbortBeforeResponse);
    } catch {
      // A hostile signal object must not break completion.
    }
  };

  let response: Response;
  try {
    response = await context.with(parentContext, runResolve);
  } catch (error) {
    removeAbortListener();
    if (abortRecorded) {
      // Late throw after the abort already completed the
      // request: suppress the downstream-error record (and,
      // via the mark, handleError's repeat of it).
      markErrorRecorded(error);
      throw error;
    }
    recordDownstreamError(state, event, error, fallbackSpan);
    complete(downstreamStatus(error) ?? 500, extractErrorInfo(error).name);
    throw error;
  }
  removeAbortListener();

  if (!(response instanceof Response)) {
    complete(500, 'error');
    return response;
  }
  if (abortRecorded) {
    // The client left while resolve ran; the late body will
    // never be read. Cancel it so upstream work stops, and
    // return the response for SvelteKit/adapter disposal.
    try {
      void response.body?.cancel().catch(() => undefined);
    } catch {
      // Body already disturbed or locked.
    }
    return response;
  }
  if (!enabled) {
    // Disabled telemetry does not wrap the body: RED helpers
    // count the drop, the gauge comes back down, and the
    // original response object is returned untouched.
    complete(response.status);
    return response;
  }
  if (isEtagRevalidation(event, response)) {
    // SvelteKit answers a matching If-None-Match with a 304
    // and discards this 200 body unread. Anticipate it:
    // complete RED as the 304 the client receives, bring the
    // gauge down now, and cancel the discarded body instead
    // of leaving it to the finalization backstop.
    complete(304);
    try {
      void response.body?.cancel().catch(() => undefined);
    } catch {
      // Body already disturbed or locked.
    }
    return response;
  }

  let observed: ReturnType<typeof observeResponse>;
  try {
    observed = observeResponse(response, requestSignal, (outcome) => {
      if (outcome.kind === 'complete' || outcome.kind === 'discarded') {
        complete(outcome.status);
      } else if (outcome.kind === 'aborted') {
        // A HEAD response has no body to abort; adapters cancel
        // the discarded body as a matter of course.
        complete(outcome.status, method === 'HEAD' ? undefined : 'aborted');
      } else {
        recordDownstreamError(state, event, outcome.error, fallbackSpan);
        complete(outcome.status, extractErrorInfo(outcome.error).name);
      }
    });
  } catch {
    // Observation must never break the response: complete now
    // and return the original untouched.
    complete(response.status);
    return response;
  }
  if (!observed.streaming) {
    complete(response.status);
  }
  return observed.response;
}

/**
 * True when SvelteKit will convert this 200 response into a
 * 304: an `etag` header whose value exactly matches the
 * request's `if-none-match` (weak `W/` prefix ignored, as
 * Kit does). Mirrors Kit's respond logic in both majors.
 */
function isEtagRevalidation(event: SpectroRequestEvent, response: Response): boolean {
  try {
    if (response.status !== 200) {
      return false;
    }
    const etag = response.headers.get('etag');
    if (etag === null) {
      return false;
    }
    let ifNoneMatch = event.request.headers.get('if-none-match');
    if (ifNoneMatch === null) {
      return false;
    }
    if (ifNoneMatch.startsWith('W/"')) {
      ifNoneMatch = ifNoneMatch.substring(2);
    }
    return ifNoneMatch === etag;
  } catch {
    return false;
  }
}

function safeScheme(event: SpectroRequestEvent): string {
  try {
    return event.url.protocol.replace(/:$/, '') || 'https';
  } catch {
    return 'https';
  }
}

/**
 * SvelteKit server `handleError`: records the exception and
 * returns a generic message with the trace ID as the
 * user-facing error ID (a generated correlation ID, also in the
 * log record, when there is no trace). Tolerates the Kit 3
 * `{ kind, error, event }` and Kit 2
 * `{ error, event, status, message }` shapes; internal messages
 * never reach the client.
 */
export function handleError<E extends SpectroRequestEvent>(
  input: SpectroHandleErrorInput<E>,
): SpectroHandleErrorResult {
  return handleServerError(serverState(), input);
}
