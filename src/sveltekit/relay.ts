import { createRelayHandlerInternal, type InternalRelayHandler } from '../relay/handler.js';
import type { Diagnostics } from '../types.js';
import { type ServerState, warnOnce } from './state.js';
import type { SpectroRequestEvent } from './types.js';

/**
 * Relay interception for the SvelteKit `handle` (spec sections
 * 8.2, 10.3; D47): exact-path matching on the request pathname
 * after stripping the configured base path, and relay counters
 * merged into the guard's diagnostics (section 4.6).
 *
 * One relay handler per upstream base — never per origin. The
 * standalone handler takes a fixed `trustedOrigin`; here the
 * trusted origin (from `event.url.origin`) and the client
 * address are supplied per request to the internal handler
 * variant. Rate-limiter buckets and diagnostics therefore live
 * in exactly one handler: a client churning spoofed Host/origin
 * values cannot reset its rate-limit budget by evicting
 * per-origin handlers from a cache, and the cache key space is
 * config-derived (at most one entry per signal), not
 * attacker-controlled.
 */

/**
 * Cache bound. Keys are upstream bases from configuration (one
 * shared base, or one per signal when endpoints diverge), so
 * this bound is never approached in practice; it exists so the
 * structure stays bounded by construction.
 */
const MAX_CACHED_HANDLERS = 16;

const CACHE_KEY = Symbol.for('@auricvex/spectro/sveltekit-relay-cache');

type RelaySignal = 'traces' | 'logs';

interface CacheEntry {
  handler: InternalRelayHandler;
  /** Last handler diagnostics snapshot merged into the guard. */
  merged: Diagnostics;
  /** lastExportError value this entry last pushed to the guard. */
  pushedExportError?: string | undefined;
}

type CacheValue = CacheEntry | { failed: true };

function cacheFor(state: ServerState): Map<string, CacheValue> {
  const holder = state.internals as unknown as Record<symbol, unknown>;
  let cache = holder[CACHE_KEY] as Map<string, CacheValue> | undefined;
  if (!(cache instanceof Map)) {
    cache = new Map<string, CacheValue>();
    holder[CACHE_KEY] = cache;
  }
  return cache;
}

/** Pathname with the configured base stripped, when it applies. */
export function stripBasePath(pathname: string, basePath: string | undefined): string {
  if (basePath === undefined) {
    return pathname;
  }
  if (pathname === basePath) {
    return '/';
  }
  return pathname.startsWith(`${basePath}/`) ? pathname.slice(basePath.length) : pathname;
}

/**
 * The relay signal for a request pathname, exact match only: no
 * trailing-slash variants, no prefix matches. Interception wins
 * over application routes, so the reserved prefix must be exact
 * (spec 10.3, route shadowing). The pathname is the raw request
 * pathname (base included, then stripped here), never
 * `event.url.pathname`: SvelteKit strips data-request and
 * remote-function markers from `event.url`, so keying on it
 * would intercept diverted requests whose real path is
 * elsewhere, and miss nothing the client actually sent.
 */
export function relaySignal(
  pathname: string,
  relayPath: string,
  basePath: string | undefined,
): RelaySignal | undefined {
  // With a base configured, only paths under the base intercept:
  // request pathnames include the base, and the browser
  // client's relayPath must include it too. A bare relay path in a
  // base deployment is a misconfigured client, warned about in
  // warnOnBaseMismatch, not silently intercepted.
  if (basePath !== undefined && pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
    return undefined;
  }
  const stripped = stripBasePath(pathname, basePath);
  if (stripped === `${relayPath}/v1/traces`) {
    return 'traces';
  }
  if (stripped === `${relayPath}/v1/logs`) {
    return 'logs';
  }
  return undefined;
}

/**
 * Warn once when a request path looks like a relay request under
 * an unconfigured (or differently configured) base: interception
 * misses and the application route runs, which otherwise fails
 * as silent browser-export 404s (spec 10.3).
 *
 * The warn-once key contains only configuration values, never
 * the request-derived prefix: an attacker varying the prefix
 * must not be able to flood stderr with one warning per prefix.
 * The prefix shown in the message is charset-validated and
 * truncated for the same reason.
 */
export function warnOnBaseMismatch(state: ServerState, pathname: string): void {
  for (const signal of ['traces', 'logs'] as const) {
    const suffix = `${state.relayPath}/v1/${signal}`;
    if (pathname === suffix && state.basePath !== undefined) {
      warnOnce(
        state.internals,
        `base-missing:${state.basePath}:${state.relayPath}`,
        `spectro: a relay request arrived at '${suffix}' without the ` +
          `configured sveltekit.basePath '${state.basePath}'; relay ` +
          `interception missed and the application route ran. The ` +
          `browser client's relayPath must include the base: ` +
          `'${state.basePath}${state.relayPath}'.`,
      );
      return;
    }
    if (pathname === suffix || !pathname.endsWith(suffix)) {
      continue;
    }
    const prefix = pathname.slice(0, pathname.length - suffix.length);
    if (prefix === '' || prefix === state.basePath) {
      continue;
    }
    if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@%-]+(\/[A-Za-z0-9._~!$&'()*+,;=:@%-]+)*$/.test(prefix)) {
      continue;
    }
    const shownPrefix = prefix.length > 64 ? `${prefix.slice(0, 61)}...` : prefix;
    warnOnce(
      state.internals,
      `base-mismatch:${state.basePath ?? ''}:${state.relayPath}`,
      `spectro: a relay request arrived under '${shownPrefix}' but sveltekit.basePath is ` +
        `${state.basePath === undefined ? 'not configured' : `'${state.basePath}'`}; ` +
        `relay interception missed and the application route ran. Set ` +
        `sveltekit.basePath to the deployment base (and include it in the browser ` +
        `client's relayPath) if the app is deployed under a base.`,
    );
    return;
  }
}

/**
 * Upstream base URL for one signal, derived from the resolved
 * per-signal endpoint by removing its `/v1/<signal>` suffix (the
 * relay appends the signal path itself). A per-signal endpoint
 * with a custom path that does not end in the signal suffix
 * cannot be expressed as a relay base; the relay then answers
 * 503 for that signal instead of forwarding somewhere the
 * operator did not configure.
 */
function upstreamBase(state: ServerState, signal: RelaySignal): string | undefined {
  const endpoint = state.server.endpoints[signal];
  if (endpoint === undefined) {
    return undefined;
  }
  const suffix = `/v1/${signal}`;
  return endpoint.endsWith(suffix) ? endpoint.slice(0, endpoint.length - suffix.length) : undefined;
}

function relayUnavailable(state: ServerState, reason: string, message: string): Response {
  warnOnce(state.internals, `relay-unavailable:${reason}`, message);
  const diagnostics = state.server.diagnostics;
  diagnostics.increment('relayRequests');
  diagnostics.increment('relayRejected');
  return new Response(JSON.stringify({ error: 'relay_unavailable' }), {
    status: 503,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/** Merge a handler's cumulative counters into the guard's store. */
function mergeDiagnostics(state: ServerState, entry: CacheEntry): void {
  try {
    const current = entry.handler.diagnostics();
    const store = state.server.diagnostics;
    for (const [key, value] of Object.entries(current)) {
      if (key === 'lastExportError' || typeof value !== 'number') {
        continue;
      }
      const previous = entry.merged[key as keyof Diagnostics];
      const delta = value - (typeof previous === 'number' ? previous : 0);
      if (delta > 0) {
        store.increment(key as Exclude<keyof Diagnostics, 'lastExportError'>, delta);
      }
    }
    // lastExportError is a sanitized string, not a counter: push
    // the handler's value when it changes, and clear the guard's
    // only when it still holds the value this entry pushed (an
    // exporter error recorded since is not ours to erase).
    if (current.lastExportError !== entry.merged.lastExportError) {
      if (current.lastExportError !== undefined) {
        const match = /^([A-Za-z][A-Za-z0-9_.]{0,63})(?: HTTP ([0-9]{3}))?$/.exec(
          current.lastExportError,
        );
        if (match !== null) {
          const error = new Error('relay upstream error');
          error.name = match[1] as string;
          store.setLastExportError(error, match[2] === undefined ? undefined : Number(match[2]));
          entry.pushedExportError = current.lastExportError;
        }
      } else if (
        entry.pushedExportError !== undefined &&
        store.snapshot().lastExportError === entry.pushedExportError
      ) {
        store.clearLastExportError();
        entry.pushedExportError = undefined;
      }
    }
    entry.merged = current;
  } catch {
    // Diagnostics merging must never break a relay response.
  }
}

function handlerFor(state: ServerState, signal: RelaySignal): CacheEntry | Response {
  const tracesBase = upstreamBase(state, 'traces');
  const logsBase = upstreamBase(state, 'logs');
  const base = signal === 'traces' ? tracesBase : logsBase;
  if (base === undefined) {
    const configured = state.server.endpoints[signal] !== undefined;
    return relayUnavailable(
      state,
      configured ? `endpoint-shape:${signal}` : 'no-endpoint',
      configured
        ? `spectro: the configured ${signal} endpoint does not end in /v1/${signal}, ` +
            'so the SvelteKit relay cannot derive an upstream base URL for it; ' +
            'relay requests for that signal return 503. Configure a base endpoint ' +
            '(endpoint or OTEL_EXPORTER_OTLP_ENDPOINT) to use the relay.'
        : 'spectro: no OTLP endpoint is configured, so the SvelteKit relay has ' +
            'nowhere to forward browser telemetry; relay requests return 503. ' +
            'Set endpoint in init() or OTEL_EXPORTER_OTLP_ENDPOINT in the server environment.',
    );
  }
  // One handler when both signals share a base (the normal
  // base-endpoint configuration), so rate limits cover traces
  // and logs together. Divergent per-signal endpoints get one
  // handler per signal, with limiter state split by signal —
  // the only shape the relay core can express. Either way the
  // handler is shared across origins: the trusted origin is a
  // per-request value, not part of the cache key.
  const sharedBase = tracesBase !== undefined && tracesBase === logsBase;
  const key = sharedBase ? base : `${base}\n${signal}`;
  const cache = cacheFor(state);
  const existing = cache.get(key);
  if (existing !== undefined) {
    // LRU refresh.
    cache.delete(key);
    cache.set(key, existing);
    if ('failed' in existing) {
      return relayUnavailable(
        state,
        'handler-creation',
        'spectro: the SvelteKit relay handler could not be created from the ' +
          'resolved configuration; relay requests return 503. Check ' +
          'sveltekit.relayLimits and OTEL_EXPORTER_OTLP_HEADERS.',
      );
    }
    return existing;
  }
  const options = state.server.sveltekit;
  let handler: InternalRelayHandler;
  try {
    handler = createRelayHandlerInternal({
      upstreamEndpoint: base,
      // Credentials from the resolved server configuration only;
      // client Authorization/Cookie headers are never forwarded
      // (the relay builds its upstream header set from scratch).
      upstreamHeaders: { ...state.server.headers },
      serviceName: state.server.serviceName,
      ...(state.server.environment !== undefined ? { environment: state.server.environment } : {}),
      ...(state.server.release !== undefined ? { release: state.server.release } : {}),
      ...(options?.relayAuth !== undefined ? { auth: options.relayAuth } : {}),
      allowAnonymous: options?.allowAnonymousRelay ?? false,
      // No fixed trustedOrigin: supplied per request from
      // event.url.origin in handleRelayRequest.
      ...(options?.relayLimits !== undefined ? { limits: options.relayLimits } : {}),
    });
  } catch (error) {
    // Invalid relay limits or upstream headers are configuration
    // errors, but they surface here, inside a request, where
    // telemetry must never throw into the application: warn once
    // with the validation message (it names the field, never a
    // secret value) and fail the relay closed with 503.
    cache.set(key, { failed: true });
    evict(cache);
    const detail = error instanceof Error ? error.message : 'invalid relay configuration';
    return relayUnavailable(
      state,
      'handler-creation',
      `spectro: the SvelteKit relay handler could not be created (${detail}); ` +
        'relay requests return 503.',
    );
  }
  const entry: CacheEntry = {
    handler,
    merged: handler.diagnostics(),
  };
  cache.set(key, entry);
  evict(cache);
  return entry;
}

function evict(cache: Map<string, CacheValue>): void {
  while (cache.size > MAX_CACHED_HANDLERS) {
    const oldest = cache.keys().next();
    if (oldest.done === true) {
      return;
    }
    cache.delete(oldest.value);
  }
}

/**
 * Delegate one intercepted request to the shared relay handler,
 * supplying this request's trusted origin (from `event.url`,
 * the one place `event.url` is trusted — its pathname is not,
 * see relaySignal) and trusted client address. Relay requests
 * produce no RED metrics and no span enrichment; the caller
 * stamps the native spans and marks the trace dropped, and runs
 * this inside an unsampled context.
 */
export async function handleRelayRequest(
  state: ServerState,
  event: SpectroRequestEvent,
  signal: RelaySignal,
): Promise<Response> {
  if (!state.server.isEnabled()) {
    // SDK-disabled or enabled:false (spec 5.2, 6.9): the relay is
    // an export path, so it stops with everything else.
    const diagnostics = state.server.diagnostics;
    diagnostics.increment('relayRequests');
    diagnostics.increment('relayRejected');
    return new Response(JSON.stringify({ error: 'sdk_disabled' }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }
  let origin: string;
  try {
    origin = event.url.origin;
  } catch {
    origin = '';
  }
  if (!/^https?:\/\/[^/]+$/.test(origin)) {
    return relayUnavailable(
      state,
      'origin',
      'spectro: could not derive a trusted origin from the request URL; ' +
        'relay requests return 503.',
    );
  }
  const entry = handlerFor(state, signal);
  if (entry instanceof Response) {
    return entry;
  }
  let address: string | null = null;
  try {
    const provided: unknown = event.getClientAddress();
    address = typeof provided === 'string' && provided.trim().length > 0 ? provided : null;
  } catch {
    address = null;
  }
  try {
    return await entry.handler(event.request, {
      trustedOrigin: origin,
      clientAddress: address,
    });
  } catch {
    // The relay handler handles its own failure modes; anything
    // escaping it is a spectro bug, answered as a relay 502
    // rather than thrown into the application.
    state.server.diagnostics.increment('relayRejected');
    return new Response(JSON.stringify({ error: 'relay_error' }), {
      status: 502,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  } finally {
    mergeDiagnostics(state, entry);
  }
}
