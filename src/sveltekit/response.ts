/**
 * Response observation for the SvelteKit `handle`: streaming
 * completion tracking for RED metrics (spec section 6.4) and
 * trace-context meta injection (section 10.5). Bytes,
 * backpressure, and cancellation semantics are preserved: the
 * wrapper is a pull-based passthrough that reads exactly when
 * the consumer pulls and forwards cancellation to the source.
 */

export type ResponseOutcome =
  | { kind: 'complete' }
  | { kind: 'aborted' }
  | { kind: 'error'; error: unknown };

export interface ObservedResponse {
  response: Response;
  /** True when completion is observed through the body stream. */
  streaming: boolean;
}

/**
 * Wrap a response body so `onTerminal` fires exactly once — on
 * full consumption, consumer cancellation (client disconnect),
 * stream error, or request abort, whichever comes first. A
 * response with no body, or a body that cannot be read (already
 * disturbed/locked), is returned untouched with
 * `streaming: false`; the caller then completes immediately.
 */
export function observeResponse(
  response: Response,
  requestSignal: AbortSignal | undefined,
  onTerminal: (outcome: ResponseOutcome) => void,
): ObservedResponse {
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

  let terminal = false;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  const finish = (outcome: ResponseOutcome): void => {
    if (terminal) {
      return;
    }
    terminal = true;
    try {
      requestSignal?.removeEventListener('abort', onAbort);
    } catch {
      // A hostile signal object must not break completion.
    }
    try {
      onTerminal(outcome);
    } catch {
      // Telemetry completion must never break the response.
    }
  };
  const onAbort = (): void => {
    // Client disconnect while streaming: record the status
    // already sent with error.type=aborted (spec 6.4), stop
    // pulling the source, and close the wrapper so a consumer
    // still holding it does not hang.
    finish({ kind: 'aborted' });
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
        requestSignal.addEventListener('abort', onAbort, { once: true });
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
        if (!terminal && requestSignal?.aborted === true) {
          onAbort();
        }
        if (terminal) {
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
          finish({ kind: 'error', error });
          try {
            controller.error(error);
          } catch {
            // Consumer already gone.
          }
          return;
        }
        if (terminal) {
          // Aborted while the read was in flight; the abort path
          // already closed the wrapper and cancelled the source.
          return;
        }
        if (chunk.done) {
          finish({ kind: 'complete' });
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
        finish({ kind: 'aborted' });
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
    return { response: observed, streaming: true };
  } catch {
    // A status/body combination the Response constructor
    // rejects (for example a body on a null-body status from a
    // hand-built response): return the original untouched and
    // let the caller complete immediately. The reader lock is
    // released so the original body stays readable.
    finish({ kind: 'complete' });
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
 */
export function traceparentTransform(
  traceparent: string,
): (input: { html: string; done: boolean }) => string | undefined {
  const meta = `<meta name="spectro-traceparent" content="${traceparent}">`;
  let injected = false;
  return ({ html, done }) => {
    if (injected || typeof html !== 'string') {
      return undefined;
    }
    const insertAfter = (pattern: RegExp): string | undefined => {
      const match = pattern.exec(html);
      if (match === null) {
        return undefined;
      }
      const at = match.index + match[0].length;
      return `${html.slice(0, at)}${meta}${html.slice(at)}`;
    };
    const headOpen = insertAfter(HEAD_OPEN);
    if (headOpen !== undefined) {
      injected = true;
      return headOpen;
    }
    const headClose = HEAD_CLOSE.exec(html);
    if (headClose !== null) {
      injected = true;
      return `${html.slice(0, headClose.index)}${meta}${html.slice(headClose.index)}`;
    }
    const htmlOpen = insertAfter(HTML_OPEN) ?? insertAfter(DOCTYPE);
    if (htmlOpen !== undefined) {
      injected = true;
      return htmlOpen;
    }
    if (done) {
      injected = true;
      return `${meta}${html}`;
    }
    return undefined;
  };
}
