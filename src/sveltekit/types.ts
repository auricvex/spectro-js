/**
 * Structural SvelteKit shapes for the server entry.
 *
 * `@sveltejs/kit` is an optional peer dependency and is not
 * installed in this package's own tree, so the entry cannot import
 * Kit's types without making the build depend on an optional peer.
 * These minimal structural shapes are the subset spectro reads;
 * a real Kit `RequestEvent` (2.70+ and 3.x, spec section 10.7)
 * satisfies them, and spectro's `handle`/`handleError` are
 * assignable to Kit's `Handle`/`HandleServerError` in an
 * application that has Kit installed. Anything spectro does not
 * read is deliberately absent: the narrower the shape, the fewer
 * Kit changes can break the integration.
 */

/** The span surface spectro touches on `event.tracing.root`. */
export interface SpectroSpanLike {
  spanContext(): { traceId: string; spanId: string; traceFlags: number };
  setAttribute(key: string, value: string | number | boolean): unknown;
  recordException(exception: unknown): void;
  setStatus(status: { code: number; message?: string }): unknown;
  /** Present on real spans; spectro only ends spans it created. */
  end?: () => void;
}

/** Minimal structural shape of the SvelteKit request event used here. */
export interface SpectroRequestEvent {
  request: Request;
  url: URL;
  route: { id: string | null };
  getClientAddress(): string;
  /**
   * Present when SvelteKit native tracing is enabled. `root` is
   * the request's root span; enrichment and trace-context
   * injection use it, never the sequenced child that happens to
   * be active inside a sequenced handle (spec section 10.3).
   */
  tracing?: { root?: SpectroSpanLike | null } | null;
  /** Kit data request: event.url is stripped of the data suffix. */
  isDataRequest?: boolean;
  /** Kit remote-function request: event.url is the page URL. */
  isRemoteRequest?: boolean;
  /** Same-origin server sub-request (event.fetch). */
  isSubRequest?: boolean;
}

/** Options spectro passes through `resolve` (spec section 10.5). */
export interface SpectroResolveOptions {
  transformPageChunk?: (input: { html: string; done: boolean }) => string | undefined;
}

/**
 * SvelteKit `resolve`. Spectro calls it with its own
 * `transformPageChunk` for trace-context injection; an application
 * handle later in a `sequence` passes its own options to its
 * `resolve`, and SvelteKit composes the transforms (spectro's
 * first, so the meta tag is present before application transforms
 * see the chunk — an application transform that strips unknown
 * meta tags would remove it, which is the application's choice).
 */
export type SpectroResolve = (
  event: SpectroRequestEvent,
  options?: SpectroResolveOptions,
) => Promise<Response>;

/** Input to spectro's server `handle`. */
export interface SpectroHandleInput {
  event: SpectroRequestEvent;
  resolve: SpectroResolve;
}

/**
 * Input to spectro's server `handleError`. Kit 3 passes
 * `{ kind, error, event }`; Kit 2 passes
 * `{ error, event, status, message }`. Every field except `error`
 * is optional here and destructured tolerantly (spec 10.4); the
 * Kit 2 `message` is never reflected to the client.
 */
export interface SpectroHandleErrorInput {
  error: unknown;
  event?: SpectroRequestEvent;
  status?: number;
  message?: string;
  kind?: string;
}

/** What `handleError` returns: generic message, correlation ID. */
export interface SpectroHandleErrorResult {
  message: string;
  errorId: string;
}
