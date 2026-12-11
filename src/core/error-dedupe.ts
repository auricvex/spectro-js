/**
 * Cross-path error-log deduplication for the SvelteKit
 * integration. One downstream throw can otherwise produce
 * several error logs for the same failure:
 *
 * 1. spectro's `handle` records the downstream throw,
 * 2. SvelteKit then calls `handleError` with the same error,
 * 3. the native root/sequenced/resolve spans end with error
 *    status and the span processor emits an error log per span.
 *
 * Two registries collapse that to one error log:
 *
 * - A WeakSet of error objects already recorded by `handle` or
 *   `handleError`, so the second of the pair skips recording.
 * - A bounded map of `traceId:fingerprint` keys for error logs
 *   already emitted in a trace, so the processor's span error
 *   logs (and any repeat capture in the same trace) skip when
 *   the failure was already logged. A genuinely different
 *   error in the same trace has a different fingerprint and
 *   still logs; the same error in a different trace logs again.
 *
 * Both live on `globalThis` under `Symbol.for` keys, like the
 * instance registry: the `/node` and `/sveltekit` bundles each
 * contain their own copy of this module and must share marks.
 * The fingerprint map is bounded and entries expire.
 */

const OBJECTS_KEY = Symbol.for('@auricvex/spectro/recorded-errors');
const FINGERPRINTS_KEY = Symbol.for('@auricvex/spectro/error-log-fingerprints');
const MAX_FINGERPRINT_KEYS = 2048;
const FINGERPRINT_TTL_MILLIS = 10 * 60 * 1000;

function recordedObjects(): WeakSet<object> {
  const holder = globalThis as Record<symbol, unknown>;
  let existing = holder[OBJECTS_KEY] as WeakSet<object> | undefined;
  if (!(existing instanceof WeakSet)) {
    existing = new WeakSet<object>();
    holder[OBJECTS_KEY] = existing;
  }
  return existing;
}

function fingerprintKeys(): Map<string, number> {
  const holder = globalThis as Record<symbol, unknown>;
  let existing = holder[FINGERPRINTS_KEY] as Map<string, number> | undefined;
  if (!(existing instanceof Map)) {
    existing = new Map<string, number>();
    holder[FINGERPRINTS_KEY] = existing;
  }
  return existing;
}

function isObject(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/**
 * Mark an error object as already recorded (or deliberately
 * suppressed, e.g. a late throw after client abort). Returns
 * true when it was already marked — the caller should skip
 * recording it again. Non-object throwables cannot be
 * WeakSet keys and always return false.
 */
export function markErrorRecorded(error: unknown): boolean {
  try {
    if (!isObject(error)) {
      return false;
    }
    const set = recordedObjects();
    if (set.has(error)) {
      return true;
    }
    set.add(error);
    return false;
  } catch {
    return false;
  }
}

/** True when this exact error object was already recorded. */
export function isErrorRecorded(error: unknown): boolean {
  try {
    return isObject(error) && recordedObjects().has(error);
  } catch {
    return false;
  }
}

function fingerprintKey(traceId: string, fingerprint: string): string | undefined {
  if (!/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId) || fingerprint.length === 0) {
    return undefined;
  }
  return `${traceId}:${fingerprint}`;
}

/**
 * Claim the error-log slot for a trace+fingerprint. Returns
 * true when the slot was already claimed (skip the duplicate
 * log), false when this caller claimed it (emit the log).
 * Invalid trace IDs never dedupe: without a trace there is no
 * evidence two logs describe the same request failure.
 */
export function claimErrorLog(traceId: string, fingerprint: string): boolean {
  try {
    const key = fingerprintKey(traceId, fingerprint);
    if (key === undefined) {
      return false;
    }
    const map = fingerprintKeys();
    const now = Date.now();
    const claimedAt = map.get(key);
    if (claimedAt !== undefined && now - claimedAt <= FINGERPRINT_TTL_MILLIS) {
      return true;
    }
    map.delete(key);
    map.set(key, now);
    for (const [candidate, at] of map) {
      if (now - at > FINGERPRINT_TTL_MILLIS) {
        map.delete(candidate);
      } else {
        break;
      }
    }
    while (map.size > MAX_FINGERPRINT_KEYS) {
      const oldest = map.keys().next();
      if (oldest.done === true) {
        break;
      }
      map.delete(oldest.value);
    }
    return false;
  } catch {
    return false;
  }
}
