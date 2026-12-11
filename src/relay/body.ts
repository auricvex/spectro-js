/**
 * Streaming body reads with hard caps for the relay (spec section
 * 8.4 stages 7-8). The wire cap aborts the read the moment the body
 * exceeds it, before decompression and before any parsing; the
 * decompressed cap aborts the gzip stream past its bound, so a zip
 * bomb is never fully materialized. Memory is bounded by the caps
 * plus one stream chunk either way.
 */

export class RelayBodyError extends Error {
  readonly code: 'wire_too_large' | 'decompressed_too_large' | 'invalid_gzip' | 'body_read_failed';

  constructor(code: RelayBodyError['code']) {
    super(code);
    this.name = 'RelayBodyError';
    this.code = code;
  }
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

/**
 * Read a request body as a stream, aborting (and cancelling the
 * underlying stream) as soon as it exceeds `maxBytes`. An absent
 * body reads as zero bytes; the JSON stage rejects it.
 */
export async function readBodyWithCap(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^[0-9]+$/.test(declared.trim())) {
    if (Number(declared.trim()) > maxBytes) {
      // The declared length alone busts the cap; do not read at all.
      // The streaming check below stays authoritative for bodies
      // whose declared length lies.
      await request.body?.cancel().catch(() => undefined);
      throw new RelayBodyError('wire_too_large');
    }
  }
  if (request.body === null) {
    return new Uint8Array(0);
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RelayBodyError('wire_too_large');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof RelayBodyError) {
      throw error;
    }
    throw new RelayBodyError('body_read_failed');
  } finally {
    reader.releaseLock();
  }
  return concatChunks(chunks, total);
}

/**
 * Decompress gzip bytes as a stream, aborting past `maxBytes`
 * decompressed. The wire input is already bounded by the wire cap;
 * the output side is what a zip bomb inflates, and it is never
 * buffered beyond the cap plus one chunk.
 */
export async function gunzipWithCap(wireBytes: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  let stream: ReadableStream<Uint8Array>;
  try {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(wireBytes);
        controller.close();
      },
    });
    // The DOM lib types DecompressionStream over BufferSource, which
    // pipeThrough rejects; the runtime shape is a plain byte transform.
    stream = source.pipeThrough(
      new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>,
    );
  } catch {
    throw new RelayBodyError('invalid_gzip');
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RelayBodyError('decompressed_too_large');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof RelayBodyError) {
      throw error;
    }
    throw new RelayBodyError('invalid_gzip');
  } finally {
    reader.releaseLock();
  }
  return concatChunks(chunks, total);
}

/**
 * JSON nesting-depth pre-scan (spec section 8.5: depth cap 32),
 * iterative and string-aware, run before `JSON.parse` so a payload
 * of ten thousand opening brackets is rejected by counting, not by
 * blowing the parser's stack. Returns true when depth exceeds cap.
 */
export function jsonDepthExceeds(text: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{' || char === '[') {
      depth += 1;
      if (depth > maxDepth) {
        return true;
      }
    } else if (char === '}' || char === ']') {
      depth = Math.max(0, depth - 1);
    }
  }
  return false;
}
