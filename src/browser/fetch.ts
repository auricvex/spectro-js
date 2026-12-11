import { type Span, SpanStatusCode } from '@opentelemetry/api';

import { extractErrorInfo, normalizeErrorType } from '../core/fingerprint.js';
import { normalizeUrl, normalizeUrlPath } from '../core/url.js';
import type { Attributes } from '../types.js';
import type { ResolvedBrowserConfig } from './config.js';
import { FETCH_SPAN_ATTRIBUTE } from './processors.js';

/**
 * Fetch instrumentation (spec 7.5): the single sanctioned
 * monkey-patch. Wraps window.fetch exactly once, creates a client
 * span per call, and injects traceparent only same-origin or to
 * explicitly allowlisted cross-origin targets. Semantics are
 * preserved exactly: same promise, same rejection identity, Request
 * objects unmodified unless propagation requires a clone, streaming
 * bodies untouched, credentials forwarded verbatim.
 */

export interface FetchHost {
  config: ResolvedBrowserConfig;
  isEnabled: () => boolean;
  /** Start a client span, or undefined when span creation failed. */
  startSpan: (name: string, attributes: Attributes) => Span | undefined;
  correlationAttributes: () => Attributes;
  currentRoutePattern: () => string | undefined;
}

const WRAPPER_MARK = Symbol.for('@auricvex/spectro/fetch-wrapper');

interface FetchWrapperMark {
  isActive: () => boolean;
}

interface MarkedFetch {
  [WRAPPER_MARK]?: FetchWrapperMark;
}

export class FetchInstrumentation {
  readonly #host: FetchHost;
  #original: typeof fetch | undefined;
  #wrapper: typeof fetch | undefined;
  #active = false;
  #wrapperToken = 0;

  constructor(host: FetchHost) {
    this.#host = host;
  }

  get installed(): boolean {
    return this.#wrapper !== undefined && window.fetch === this.#wrapper;
  }

  install(): void {
    if (this.#wrapper !== undefined && window.fetch === this.#wrapper) {
      this.#active = true;
      return;
    }
    if (this.#wrapper !== undefined && window.fetch === this.#original) {
      // Re-install after a revoke that restored the original.
      this.#active = true;
      window.fetch = this.#wrapper;
      return;
    }
    const current = window.fetch;
    const mark = (current as MarkedFetch)[WRAPPER_MARK];
    if (mark?.isActive()) {
      // A duplicate module copy already wrapped fetch and is live;
      // the instance registry should prevent this, but never
      // double-wrap a live wrapper.
      return;
    }
    // Either a first install, a re-grant where application code
    // wrapped over (or replaced) spectro's wrapper, or a previous
    // spectro wrapper left inactive in the chain by shutdown/reset.
    // Wrap the current fetch; the token check in #handle makes any
    // older spectro wrapper still in the chain a pure passthrough,
    // so the chain can never double-instrument.
    this.#wrapperToken += 1;
    const token = this.#wrapperToken;
    this.#original = current;
    const original = current;
    const wrapper = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      token === this.#wrapperToken
        ? this.#handle(original, input, init)
        : original.call(window, input, init)) as typeof fetch;
    (wrapper as MarkedFetch)[WRAPPER_MARK] = {
      isActive: () => this.#active && token === this.#wrapperToken,
    };
    // Preserve fetch's own properties (preconnect etc.) where present.
    for (const key of Object.keys(current)) {
      try {
        Object.defineProperty(wrapper, key, Object.getOwnPropertyDescriptor(current, key) ?? {});
      } catch {
        // Non-configurable properties stay behind; fetch still works.
      }
    }
    this.#wrapper = wrapper;
    this.#active = true;
    window.fetch = wrapper;
  }

  uninstall(): void {
    this.#active = false;
    if (this.#wrapper !== undefined && window.fetch === this.#wrapper && this.#original) {
      window.fetch = this.#original;
    }
    // If other code wrapped over spectro, leave the chain intact and
    // keep the wrapper disabled internally (spec 4.8).
  }

  #isOwnExportUrl(url: URL): boolean {
    const { config } = this.#host;
    const href = `${url.origin}${url.pathname}`;
    if (href === config.tracesUrl || href === config.logsUrl) {
      return true;
    }
    if (
      config.relayPath !== undefined &&
      url.origin === window.location.origin &&
      (url.pathname === `${config.relayPath}/v1/traces` ||
        url.pathname === `${config.relayPath}/v1/logs`)
    ) {
      return true;
    }
    return false;
  }

  #shouldPropagate(url: URL): boolean {
    if (url.origin === window.location.origin) {
      return true;
    }
    for (const entry of this.#host.config.propagateTraceHeaderCorsUrls) {
      if (typeof entry === 'string') {
        // A string entry is an origin, optionally with a path
        // prefix. It is parsed as a URL and matched on origin plus
        // a path-segment boundary, never as a raw string prefix:
        // 'https://api.example.com' must not match
        // 'https://api.example.com.evil.example' or a userinfo
        // lookalike such as 'https://api.example.com@evil.example'.
        let allowed: URL;
        try {
          allowed = new URL(entry);
        } catch {
          continue;
        }
        if (allowed.origin !== url.origin) {
          continue;
        }
        const prefix = allowed.pathname.replace(/\/+$/, '');
        if (prefix === '' || url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
          return true;
        }
      } else {
        entry.lastIndex = 0;
        if (entry.test(url.href)) {
          return true;
        }
      }
    }
    return false;
  }

  #handle(original: typeof fetch, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (!this.#active || !this.#host.isEnabled() || !this.#host.config.fetchSpans) {
      return original.call(window, input, init);
    }
    let url: URL;
    let method = 'GET';
    try {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      url = new URL(rawUrl, window.location.href);
      method = (
        init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')
      ).toUpperCase();
    } catch {
      // Unparseable input: let the platform fetch produce its error.
      return original.call(window, input, init);
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || this.#isOwnExportUrl(url)) {
      return original.call(window, input, init);
    }

    const routePattern = this.#host.currentRoutePattern();
    const attributes: Attributes = {
      ...this.#host.correlationAttributes(),
      [FETCH_SPAN_ATTRIBUTE]: true,
      'http.request.method': method,
      'url.full': normalizeUrl(`${url.origin}${url.pathname}`),
      'url.path': normalizeUrlPath(url.pathname),
      'url.scheme': url.protocol.replace(':', ''),
      'server.address': url.hostname,
      ...(routePattern === undefined ? {} : { 'http.route': routePattern }),
    };
    const span = this.#host.startSpan(`HTTP ${method}`, attributes);
    if (span === undefined) {
      return original.call(window, input, init);
    }
    const spanContext = span.spanContext();
    const sampled = (spanContext.traceFlags & 1) !== 0;

    let callInput: RequestInfo | URL = input;
    let callInit: RequestInit | undefined = init;
    if (sampled && this.#shouldPropagate(url)) {
      try {
        const traceparent = `00-${spanContext.traceId}-${spanContext.spanId}-01`;
        const tracestate = spanContext.traceState?.serialize();
        if (typeof input === 'object' && !(input instanceof URL)) {
          // Request object: inject via a clone, preserving method,
          // body, credentials, and abort signal.
          const effective = init === undefined ? input : new Request(input, init);
          const headers = new Headers(effective.headers);
          headers.set('traceparent', traceparent);
          if (tracestate !== undefined && tracestate.length > 0) {
            headers.set('tracestate', tracestate);
          }
          callInput = new Request(effective, { headers });
          callInit = undefined;
        } else {
          const headers = new Headers(init?.headers);
          headers.set('traceparent', traceparent);
          if (tracestate !== undefined && tracestate.length > 0) {
            headers.set('tracestate', tracestate);
          }
          callInit = { ...init, headers };
        }
      } catch {
        // Header injection must never break the request; send the
        // original call untouched.
        callInput = input;
        callInit = init;
      }
    }

    let promise: Promise<Response>;
    try {
      promise = original.call(window, callInput, callInit);
    } catch (error) {
      this.#recordFailure(span, error);
      span.end();
      throw error;
    }
    // Observe without replacing the promise: the caller receives the
    // identical promise and the identical rejection object.
    promise.then(
      (response) => {
        try {
          span.setAttribute('http.response.status_code', response.status);
          if (response.status >= 400) {
            span.setAttribute('error.type', normalizeErrorType(response.status));
            span.setStatus({ code: SpanStatusCode.ERROR });
          }
        } catch {
          // Telemetry must never break the application.
        }
        span.end();
      },
      (error: unknown) => {
        this.#recordFailure(span, error);
        span.end();
      },
    );
    return promise;
  }

  #recordFailure(span: Span, error: unknown): void {
    try {
      const info = extractErrorInfo(error);
      if (error instanceof Error) {
        span.recordException(error);
      } else {
        span.recordException({ name: info.name, message: info.message });
      }
      span.setAttribute(
        'error.type',
        info.name === 'AbortError' ? 'aborted' : normalizeErrorType(info.name),
      );
      span.setStatus({ code: SpanStatusCode.ERROR, message: info.message });
    } catch {
      // Recording must never replace the application error.
    }
  }
}
