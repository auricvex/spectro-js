import { context, TraceFlags, trace } from '@opentelemetry/api';

import { markDroppedTrace } from '../core/dropped-traces.js';
import { getInstanceState } from '../core/lifecycle.js';
import { normalizeRoutePattern } from '../core/url.js';
import {
  getNodeInstanceInternals,
  type NodeInstanceInternals,
  type SvelteKitServerInternals,
} from '../node/internal.js';
import { normalizeHttpMethod } from '../node/metrics.js';
import type { SpectroRequestEvent, SpectroSpanLike } from './types.js';

/**
 * Shared state access for the SvelteKit server entry: the live
 * Node instance (through the internal seam, so duplicate module
 * copies share one instance), warn-once bookkeeping, and the
 * small event/span readers both `handle` and `handleError` use.
 * Every reader is defensive: a malformed event or a throwing
 * getter must never turn telemetry into an application error
 * (spec section 1, rule 4).
 */

export interface ServerState {
  internals: NodeInstanceInternals;
  server: SvelteKitServerInternals;
  /** Relay interception prefix, default '/__spectro'. */
  relayPath: string;
  /** Configured SvelteKit paths.base, when set. */
  basePath?: string;
  nativeTracing: boolean;
}

/**
 * The live server state, or undefined before `init()` / after
 * shutdown / when the active instance is not a Node instance.
 * Callers distinguish "never initialized" (warn once) from
 * "shut down" (silent pass-through) via {@link instanceState}.
 */
export function serverState(): ServerState | undefined {
  try {
    const internals = getNodeInstanceInternals();
    if (internals === undefined || !internals.sveltekit.isActive()) {
      return undefined;
    }
    const server = internals.sveltekit;
    const options = server.sveltekit;
    return {
      internals,
      server,
      relayPath: options?.relayPath ?? '/__spectro',
      ...(options?.basePath !== undefined ? { basePath: options.basePath } : {}),
      nativeTracing: options?.nativeTracing ?? true,
    };
  } catch {
    return undefined;
  }
}

export function instanceState(): string {
  try {
    return getInstanceState();
  } catch {
    return 'uninitialized';
  }
}

const WARNED_KEY = Symbol.for('@auricvex/spectro/sveltekit-warned');

/**
 * Warn once per key. With an instance, the seen-set rides on the
 * internals object (shared across duplicate module copies, and a
 * fresh instance after a test reset warns again); before init it
 * rides on `globalThis`. Warnings go to stderr, like every other
 * spectro configuration warning.
 */
export function warnOnce(owner: object | undefined, key: string, message: string): void {
  try {
    const holder = (owner ?? globalThis) as Record<symbol, unknown>;
    let seen = holder[WARNED_KEY] as Set<string> | undefined;
    if (!(seen instanceof Set)) {
      seen = new Set<string>();
      holder[WARNED_KEY] = seen;
    }
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    process.stderr.write(`${message}\n`);
  } catch {
    // A warning must never crash the application.
  }
}

/**
 * Route pattern for metrics/attributes; never a concrete path.
 * Charset/length-capped: an invalid or oversized route ID
 * falls back to `unmatched` rather than becoming a
 * high-cardinality attribute value.
 */
export function routePattern(event: SpectroRequestEvent | undefined): string {
  try {
    return normalizeRoutePattern(event?.route?.id) ?? 'unmatched';
  } catch {
    return 'unmatched';
  }
}

/** Normalized request method (known methods, else '_OTHER'). */
export function requestMethod(event: SpectroRequestEvent): string {
  try {
    return normalizeHttpMethod(event.request?.method);
  } catch {
    return '_OTHER';
  }
}

export interface ValidSpanContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
  sampled: boolean;
}

/** A span context worth trusting: real hex IDs, not all-zero. */
export function validSpanContext(span: SpectroSpanLike | undefined): ValidSpanContext | undefined {
  try {
    const spanContext = span?.spanContext();
    if (spanContext === undefined) {
      return undefined;
    }
    const { traceId, spanId, traceFlags } = spanContext;
    if (
      typeof traceId !== 'string' ||
      !/^[0-9a-f]{32}$/.test(traceId) ||
      /^0+$/.test(traceId) ||
      typeof spanId !== 'string' ||
      !/^[0-9a-f]{16}$/.test(spanId) ||
      /^0+$/.test(spanId) ||
      typeof traceFlags !== 'number'
    ) {
      return undefined;
    }
    return {
      traceId,
      spanId,
      traceFlags,
      sampled: (traceFlags & TraceFlags.SAMPLED) !== 0,
    };
  } catch {
    return undefined;
  }
}

/** `event.tracing.root` when present and readable. */
export function rootSpan(event: SpectroRequestEvent | undefined): SpectroSpanLike | undefined {
  try {
    const root = event?.tracing?.root;
    return root !== null && root !== undefined && typeof root.spanContext === 'function'
      ? root
      : undefined;
  } catch {
    return undefined;
  }
}

/** The span active in the current context, when it is a real one. */
export function activeSpan(): SpectroSpanLike | undefined {
  try {
    const span = trace.getSpan(context.active());
    return span !== undefined && validSpanContext(span) !== undefined ? span : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The span spectro records request errors and enrichment on: the
 * native root when SvelteKit provides it, else the active span.
 * In a sequenced handle the active span is the sequenced child,
 * not the root, so the root wins whenever it exists (spec 10.3).
 */
export function requestSpan(event: SpectroRequestEvent | undefined): SpectroSpanLike | undefined {
  return rootSpan(event) ?? activeSpan();
}

/** W3C traceparent for a sampled span context. */
export function traceparentOf(spanContext: ValidSpanContext): string {
  return `00-${spanContext.traceId}-${spanContext.spanId}-01`;
}

/** A fresh correlation ID for errors with no trace to name. */
export function correlationId(): string {
  try {
    return globalThis.crypto.randomUUID();
  } catch {
    // Node >= 22 always has Web Crypto; this is belt and braces.
    let hex = '';
    for (let index = 0; index < 32; index += 1) {
      hex += Math.floor(Math.random() * 16).toString(16);
    }
    return hex;
  }
}

/**
 * Stamp the native root and active spans as never-export
 * (`spectro.relay` / `spectro.prerender`) and mark the whole
 * trace dropped, before relay delegation or prerender
 * pass-through. The sampler already drops the root when its
 * relay-prefixed `http.url` is visible at creation; the stamp
 * plus trace mark cover sequenced/load/auth children and
 * non-parent-based sampler modes that would otherwise
 * resurrect them. Best-effort: a throwing span must never
 * break the request.
 */
export function stampDroppedSpans(
  event: SpectroRequestEvent | undefined,
  attribute: 'spectro.relay' | 'spectro.prerender',
): void {
  const spans = [rootSpan(event), activeSpan()];
  const seen = new Set<SpectroSpanLike>();
  for (const span of spans) {
    if (span === undefined || seen.has(span)) {
      continue;
    }
    seen.add(span);
    try {
      span.setAttribute(attribute, true);
    } catch {
      // Decoration only; the trace mark below still applies.
    }
    const spanContext = validSpanContext(span);
    if (spanContext !== undefined) {
      markDroppedTrace(spanContext.traceId);
    }
  }
}

/**
 * True when this request is SvelteKit prerendering at build
 * time. Kit exposes no event flag for it; two signals exist in
 * both supported majors (verified in the installed Kit
 * source):
 *
 * - The prerender origin defaults to
 *   `http://sveltekit-prerender` (`paths.origin` unset), so
 *   `event.url.origin` is that literal during prerendering.
 * - When `paths.origin` is configured, the origin is the real
 *   one, but `event.getClientAddress()` throws
 *   "Cannot read clientAddress during prerendering" — the
 *   prerenderer supplies a throwing implementation. Calling it
 *   is a pure read on real adapters; any other throw (adapter
 *   without address support, missing forwarded header) is not
 *   prerendering and the request proceeds normally.
 */
export function isPrerenderRequest(event: SpectroRequestEvent): boolean {
  try {
    if (event.url?.origin === 'http://sveltekit-prerender') {
      return true;
    }
  } catch {
    // Fall through to the address check.
  }
  try {
    if (new URL(event.request.url).origin === 'http://sveltekit-prerender') {
      return true;
    }
  } catch {
    // Malformed request URL; the address check still applies.
  }
  try {
    event.getClientAddress();
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return message.includes('during prerendering');
  }
  return false;
}
