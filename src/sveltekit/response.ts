/**
 * Response observation for the SvelteKit `handle`: streaming
 * completion tracking for RED metrics (spec section 6.4) and
 * trace-context meta injection (section 10.5). Bytes,
 * backpressure, and cancellation semantics are preserved: the
 * wrapper is a pull-based passthrough that reads exactly when
 * the consumer pulls and forwards cancellation to the source.
 */

export type ResponseOutcome =
  | { kind: 'complete'; status: number }
  | { kind: 'aborted'; status: number }
  | { kind: 'discarded'; status: number }
  | { kind: 'error'; status: number; error: unknown };

export interface ObservedResponse {
  response: Response;
  /** True when completion is observed through the body stream. */
  streaming: boolean;
}

/**
 * Finalization backstop for discarded bodies. SvelteKit
 * sometimes discards the response `handle` returned without
 * reading its body (etag revalidation is anticipated in
 * `handle`; a data-request redirect conversion is not), and an
 * application handle can do the same. Without a backstop the
 * RED duration would never record and `active_requests` would
 * leak upward forever. The wrapper stream is registered with a
 * FinalizationRegistry: if it is garbage-collected without a
 * terminal stream event, the outcome completes as `discarded`
 * and the source is cancelled. Injectable for tests, which
 * cannot force GC deterministically.
 */
export interface DiscardedBodyRegistry {
  register(target: object, held: () => void, token: object): void;
  unregister(token: object): void;
}

function defaultDiscardedBodyRegistry(): DiscardedBodyRegistry | undefined {
  try {
    if (typeof FinalizationRegistry === 'undefined') {
      return undefined;
    }
    const registry = new FinalizationRegistry<() => void>((held) => {
      try {
        held();
      } catch {
        // Completion must never crash the process from a GC callback.
      }
    });
    return {
      register: (target, held, token) => registry.register(target, held, token),
      unregister: (token) => {
        registry.unregister(token);
      },
    };
  } catch {
    return undefined;
  }
}

/**
 * Wrap a response body so `onTerminal` fires exactly once — on
 * full consumption, consumer cancellation (client disconnect),
 * stream error, request abort, or garbage collection of the
 * discarded wrapper stream, whichever comes first. A response
 * with no body, or a body that cannot be read (already
 * disturbed/locked), is returned untouched with
 * `streaming: false`; the caller then completes immediately.
 */
export function observeResponse(
  response: Response,
  requestSignal: AbortSignal | undefined,
  onTerminal: (outcome: ResponseOutcome) => void,
  registry: DiscardedBodyRegistry | undefined = defaultDiscardedBodyRegistry(),
): ObservedResponse {
  const status = response.status;
  let body: ReadableStream<Uint8Array> | null;
  try {
    body = response.body;
  } catch {
    return { response, streaming: false };
  }
  if (body === null) {
    return { response, streaming: false };
  }
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    return { response, streaming: false };
  }

  // Terminal state in a plain object so the finalization
  // callback can share it without capturing the wrapper stream
  // (a held value referencing its target would keep the target
  // alive forever and the callback would never fire).
  const state = { terminal: false };
  const unregisterToken = {};
  // Removing the abort listener via an internal AbortController
  // keeps `finish` from capturing the abort handler, which
  // captures the wrapper controller — and through it the
  // wrapper stream itself.
  const listenerLifetime = new AbortController();
  const finish = (outcome: ResponseOutcome): void => {
    if (state.terminal) {
      return;
    }
    state.terminal = true;
    try {
      listenerLifetime.abort();
    } catch {
      // Listener cleanup is best-effort.
    }
    try {
      registry?.unregister(unregisterToken);
    } catch {
      // Registry cleanup is best-effort.
    }
    try {
      onTerminal(outcome);
    } catch {
      // Telemetry completion must never break the response.
    }
  };
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  const onAbort = (): void => {
    if (state.terminal) {
      return;
    }
    // Client disconnect while streaming: record the status
    // already sent with error.type=aborted (spec 6.4), stop
    // pulling the source, and close the wrapper so a consumer
    // still holding it does not hang.
    finish({ kind: 'aborted', status });
    void reader.cancel().catch(() => undefined);
    try {
      controllerRef?.close();
    } catch {
      // Already closed or errored by the consumer side.
    }
  };
  try {
    if (requestSignal !== undefined) {
      if (requestSignal.aborted) {
        // Aborted before the body started: still wrap, so the
        // consumer sees a cleanly closed stream, and complete
        // as aborted on the first pull/cancel.
        queueMicrotask(onAbort);
      } else {
        requestSignal.addEventListener('abort', onAbort, {
          once: true,
          signal: listenerLifetime.signal,
        });
      }
    }
  } catch {
    // Abort observation is best-effort; cancel still works.
  }

  // highWaterMark 0: pull runs only when the consumer reads, so
  // the wrapper never pre-reads a chunk the consumer has not
  // asked for — backpressure matches the unwrapped body.
  const wrapped = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controllerRef = controller;
      },
      async pull(controller) {
        if (!state.terminal && requestSignal?.aborted === true) {
          onAbort();
        }
        if (state.terminal) {
          try {
            controller.close();
          } catch {
            // Already closed.
          }
          return;
        }
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (error) {
          finish({ kind: 'error', status, error });
          try {
            controller.error(error);
          } catch {
            // Consumer already gone.
          }
          return;
        }
        if (state.terminal) {
          // Aborted while the read was in flight; the abort path
          // already closed the wrapper and cancelled the source.
          return;
        }
        if (chunk.done) {
          finish({ kind: 'complete', status });
          try {
            controller.close();
          } catch {
            // Already closed.
          }
          return;
        }
        try {
          controller.enqueue(chunk.value);
        } catch {
          // Consumer cancelled between read and enqueue; the
          // cancel callback owns the terminal outcome.
        }
      },
      async cancel(reason) {
        // Consumer cancellation is the client-disconnect signal
        // from the server adapter. Forward it to the source so
        // upstream work stops, exactly as an unwrapped body would.
        finish({ kind: 'aborted', status });
        try {
          await reader.cancel(reason);
        } catch {
          // Source already errored or closed.
        }
      },
    },
    { highWaterMark: 0 },
  );

  try {
    const observed = new Response(wrapped, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    // Preserve the metadata the constructor cannot copy, so the
    // wrapper is indistinguishable from the original response.
    for (const key of ['url', 'redirected', 'type'] as const) {
      try {
        if (observed[key] !== response[key]) {
          Object.defineProperty(observed, key, { value: response[key] });
        }
      } catch {
        // Metadata preservation is best-effort.
      }
    }
    try {
      // Register the wrapper stream, not the response: a
      // consumer holding only the body (or a clone, whose tee
      // branches reference the wrapper) keeps it alive, while
      // a fully discarded response lets it collect. The held
      // callback captures the reader and terminal state only —
      // never the wrapper, its controller, or the response.
      registry?.register(
        wrapped,
        () => {
          if (state.terminal) {
            return;
          }
          finish({ kind: 'discarded', status });
          void reader.cancel().catch(() => undefined);
        },
        unregisterToken,
      );
    } catch {
      // The backstop is best-effort; stream events still apply.
    }
    return { response: observed, streaming: true };
  } catch {
    // A status/body combination the Response constructor
    // rejects (for example a body on a null-body status from a
    // hand-built response): return the original untouched and
    // let the caller complete immediately. The reader lock is
    // released so the original body stays readable.
    finish({ kind: 'complete', status });
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
    return { response, streaming: false };
  }
}

const HEAD_OPEN = /<head(?:\s[^>]*)?>/i;
const HEAD_CLOSE = /<\/head\s*>/i;
const HTML_OPEN = /<html(?:\s[^>]*)?>/i;
const DOCTYPE = /<!doctype[^>]*>/i;
// Any existing spectro traceparent meta, either attribute order.
const EXISTING_META =
  /<meta\b[^>]*\bname\s*=\s*(?:"spectro-traceparent"|'spectro-traceparent'|spectro-traceparent(?=[\s/>]))[^>]*>/gi;

/**
 * A `transformPageChunk` that injects the traceparent meta tag
 * exactly once. SvelteKit only calls the transform for HTML page
 * responses, so non-HTML responses are never touched; the caller
 * only supplies the transform when the root/fallback span is
 * sampled (spec 10.5). The tag lands right after `<head>` when a
 * chunk contains it (the shell chunk, in practice), else before
 * `</head>`, after `<html>`/doctype, or — when streamed chunks
 * split every landmark — at the start of the final chunk, so
 * injection is exactly-once even for pathological chunking. It
 * is never placed before the doctype, which would trigger
 * quirks mode.
 *
 * The transform always returns the chunk HTML, never
 * `undefined`: SvelteKit's `sequence` composition coalesces an
 * `undefined` transform result to an empty string, which would
 * delete the chunk. Any pre-existing spectro-traceparent metas
 * (an application template carrying a stale one, a duplicated
 * injection) are removed from every chunk, so the document
 * carries exactly one, with the current trace context.
 */
export function traceparentTransform(
  traceparent: string,
): (input: { html: string; done: boolean }) => string {
  const meta = `<meta name="spectro-traceparent" content="${traceparent}">`;
  let injected = false;
  return ({ html, done }) => {
    if (typeof html !== 'string') {
      return html;
    }
    const cleaned = html.replace(EXISTING_META, '');
    if (injected) {
      return cleaned;
    }
    const insertAfter = (pattern: RegExp): string | undefined => {
      const match = pattern.exec(cleaned);
      if (match === null) {
        return undefined;
      }
      const at = match.index + match[0].length;
      return `${cleaned.slice(0, at)}${meta}${cleaned.slice(at)}`;
    };
    const headOpen = insertAfter(HEAD_OPEN);
    if (headOpen !== undefined) {
      injected = true;
      return headOpen;
    }
    const headClose = HEAD_CLOSE.exec(cleaned);
    if (headClose !== null) {
      injected = true;
      return `${cleaned.slice(0, headClose.index)}${meta}${cleaned.slice(headClose.index)}`;
    }
    const htmlOpen = insertAfter(HTML_OPEN) ?? insertAfter(DOCTYPE);
    if (htmlOpen !== undefined) {
      injected = true;
      return htmlOpen;
    }
    if (done) {
      injected = true;
      return `${meta}${cleaned}`;
    }
    return cleaned;
  };
}
