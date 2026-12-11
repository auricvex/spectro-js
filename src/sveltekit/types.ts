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
 * SvelteKit `resolve`, generic over the application's event
 * type so spectro's `handle` is assignable to Kit's `Handle`
 * (and composable with `sequence`) in both supported majors:
 * The return is `Promise<Response> | Response` because Kit 2
 * `resolve` returns `MaybePromise<Response>` while Kit 3
 * returns `Promise<Response>`.
 * Kit's `resolve` accepts Kit's `RequestEvent`, and a
 * non-generic spectro resolve accepting only the structural
 * subset would not be assignable to it.
 *
 * Spectro calls `resolve` with its own `transformPageChunk`
 * for trace-context injection. In a `sequence(spectroHandle,
 * appHandle)` composition SvelteKit applies transforms in
 * reverse handler order: the application transform runs first,
 * spectro's second, so the injected meta tag is added after
 * application transforms have seen the chunk and cannot be
 * stripped by them.
 */
export type SpectroResolve<E extends SpectroRequestEvent = SpectroRequestEvent> = (
  event: E,
  options?: SpectroResolveOptions,
) => Promise<Response> | Response;

/** Input to spectro's server `handle`. */
export interface SpectroHandleInput<E extends SpectroRequestEvent = SpectroRequestEvent> {
  event: E;
  resolve: SpectroResolve<E>;
}

/**
 * Input to spectro's server `handleError`. Kit 3 passes
 * `{ kind, error, event }`; Kit 2 passes
 * `{ error, event, status, message }`. Every field except `error`
 * is optional here and destructured tolerantly (spec 10.4); the
 * Kit 2 `message` is never reflected to the client.
 */
export interface SpectroHandleErrorInput<E extends SpectroRequestEvent = SpectroRequestEvent> {
  error: unknown;
  event?: E;
  status?: number;
  message?: string;
  kind?: string;
}

/** What `handleError` returns: generic message, correlation ID. */
export interface SpectroHandleErrorResult {
  message: string;
  errorId: string;
}
