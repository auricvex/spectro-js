import type { RelaySignal } from './canonicalize.js';

/**
 * Upstream forwarding (spec section 8.5): one attempt, bounded by
 * `upstreamTimeoutMs`, credentials from server config/env only.
 * Client `Authorization` and `Cookie` headers are never forwarded:
 * the upstream header set is built from scratch. Redirects are not
 * followed, so upstream credentials cannot be bounced to another
 * host. There is no relay-side retry: the browser client owns batch
 * retry (section 7.6), and a relay retry would only duplicate.
 */

export interface ForwardResult {
  status: number;
  /** Sanitized Retry-After from an upstream 429, when present. */
  retryAfter?: string;
  /** OTLP partial-success rejected-record count on a 2xx. */
  rejectedRecords: number;
}

const MAX_UPSTREAM_BODY_BYTES = 64 * 1024;

async function readUpstreamBody(response: Response): Promise<string> {
  if (response.body === null) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > MAX_UPSTREAM_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return '';
      }
      chunks.push(value);
    }
  } catch {
    return '';
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function rejectedCount(value: unknown): number {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : 0;
  }
  return 0;
}

/** Extract the partial-success rejected count; never reflect the body. */
function parsePartialSuccess(signal: RelaySignal, bodyText: string): number {
  if (bodyText.length === 0) {
    return 0;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return 0;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return 0;
  }
  const partial = (parsed as Record<string, unknown>)['partialSuccess'];
  if (typeof partial !== 'object' || partial === null) {
    return 0;
  }
  const record = partial as Record<string, unknown>;
  return rejectedCount(
    signal === 'traces' ? record['rejectedSpans'] : record['rejectedLogRecords'],
  );
}

function sanitizeRetryAfter(value: string | null): string | undefined {
  if (value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^[0-9]{1,6}$/.test(trimmed)) {
    return trimmed;
  }
  // HTTP-date form: pass through only if it parses as a date and
  // carries no header-breaking characters.
  if (/^[\x20-\x7e]+$/.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) {
    return trimmed;
  }
  return undefined;
}

export interface ForwardOptions {
  upstreamEndpoint: string;
  upstreamHeaders: Readonly<Record<string, string>>;
  signal: RelaySignal;
  canonicalBody: string;
  timeoutMs: number;
  /** Client disconnect aborts the upstream attempt too. */
  clientSignal?: AbortSignal;
  fetchFn?: typeof fetch;
}

export async function forwardToUpstream(options: ForwardOptions): Promise<ForwardResult> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(options.upstreamHeaders)) {
    headers.set(name, value);
  }
  headers.set('content-type', 'application/json');
  headers.set('accept', 'application/json');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const onClientAbort = (): void => controller.abort();
  if (options.clientSignal !== undefined) {
    if (options.clientSignal.aborted) {
      controller.abort();
    } else {
      options.clientSignal.addEventListener('abort', onClientAbort, { once: true });
    }
  }
  const fetchFn = options.fetchFn ?? fetch;
  try {
    const response = await fetchFn(`${options.upstreamEndpoint}/v1/${options.signal}`, {
      method: 'POST',
      headers,
      body: options.canonicalBody,
      signal: controller.signal,
      redirect: 'manual',
    });
    if (response.status >= 200 && response.status < 300) {
      const bodyText = await readUpstreamBody(response);
      return {
        status: response.status,
        rejectedRecords: parsePartialSuccess(options.signal, bodyText),
      };
    }
    // Drain/cancel so the connection is not held by an unread body;
    // upstream bodies and headers are never reflected to the client.
    await response.body?.cancel().catch(() => undefined);
    const result: ForwardResult = { status: response.status, rejectedRecords: 0 };
    if (response.status === 429) {
      const retryAfter = sanitizeRetryAfter(response.headers.get('retry-after'));
      if (retryAfter !== undefined) {
        result.retryAfter = retryAfter;
      }
    }
    return result;
  } finally {
    clearTimeout(timer);
    options.clientSignal?.removeEventListener('abort', onClientAbort);
  }
}
