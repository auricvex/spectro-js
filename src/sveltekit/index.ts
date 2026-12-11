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

import { extractErrorInfo } from '../core/fingerprint.js';
import { handleServerError, recordDownstreamError, thrownStatus } from './errors.js';
import { handleRelayRequest, relaySignal, warnOnBaseMismatch } from './relay.js';
import { observeResponse, traceparentTransform } from './response.js';
import {
  activeSpan,
  instanceState,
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
export async function handle(input: SpectroHandleInput): Promise<Response> {
  const event = input.event;
  const resolve = input.resolve;
  const pathname = pathnameOf(event);
  const state = serverState();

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
  const complete = (statusCode: number, errorType?: string): void => {
    if (completed) {
      return;
    }
    completed = true;
    try {
      const routeAtCompletion = routePattern(event);
      state.internals.recordHttpServerRequest({
        method,
        route: routeAtCompletion !== 'unmatched' ? routeAtCompletion : routeAtStart,
        statusCode,
        durationSeconds: Math.max(0, (performance.now() - startedAt) / 1000),
        ...(errorType !== undefined ? { errorType } : {}),
      });
    } catch {
      // Metrics must never break the response.
    }
    if (fallbackSpan !== undefined) {
      try {
        fallbackSpan.setAttribute('http.response.status_code', statusCode);
        if (errorType !== undefined && (statusCode >= 500 || errorType === 'aborted')) {
          fallbackSpan.setAttribute('error.type', errorType);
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

  const runResolve = (): Promise<Response> =>
    resolve(
      event,
      injectionTraceparent === undefined
        ? undefined
        : { transformPageChunk: traceparentTransform(injectionTraceparent) },
    );

  let response: Response;
  try {
    response = await context.with(parentContext, runResolve);
  } catch (error) {
    recordDownstreamError(state, event, error, fallbackSpan);
    complete(thrownStatus(error) ?? 500, extractErrorInfo(error).name);
    throw error;
  }

  if (!(response instanceof Response)) {
    complete(500, 'error');
    return response;
  }
  if (!enabled) {
    // Disabled telemetry does not wrap the body: RED helpers
    // count the drop, the gauge comes back down, and the
    // original response object is returned untouched.
    complete(response.status);
    return response;
  }

  let requestSignal: AbortSignal | undefined;
  try {
    requestSignal = event.request.signal;
  } catch {
    requestSignal = undefined;
  }
  let observed: ReturnType<typeof observeResponse>;
  try {
    observed = observeResponse(response, requestSignal, (outcome) => {
      if (outcome.kind === 'complete') {
        complete(response.status);
      } else if (outcome.kind === 'aborted') {
        // A HEAD response has no body to abort; adapters cancel
        // the discarded body as a matter of course.
        complete(response.status, method === 'HEAD' ? undefined : 'aborted');
      } else {
        recordDownstreamError(state, event, outcome.error, fallbackSpan);
        complete(response.status, extractErrorInfo(outcome.error).name);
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
export function handleError(input: SpectroHandleErrorInput): SpectroHandleErrorResult {
  return handleServerError(serverState(), input);
}
