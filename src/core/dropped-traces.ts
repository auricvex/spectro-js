/**
 * Registry of trace IDs whose spans must never export: relay
 * traffic (telemetry about telemetry, spec section 10.3) and
 * prerendering (build-time rendering, not a user request).
 *
 * Why a trace-ID set, not just span attributes: SvelteKit creates
 * the native root and sequenced spans before spectro's `handle`
 * runs, and child spans (resolve, load, relay-auth callbacks) are
 * created afterwards. A non-parent-based sampler (`always_on`,
 * `traceidratio`) ignores the unsampled parent and would resurrect
 * those children as sampled orphans. Marking the whole trace when
 * relay/prerender handling is first recognised — in the sampler
 * (relay-prefixed root attributes), in `handle` (stamping the
 * root/active span), or in the processor (a stamped span ending) —
 * lets the sampler and processor drop every span of the trace
 * regardless of sampler mode or span creation order.
 *
 * The set lives on `globalThis` under a `Symbol.for` key, like the
 * instance registry: the `/node` and `/sveltekit` bundles each
 * contain their own copy of this module, and both must see the
 * same marks. It is bounded (oldest entries evicted) and entries
 * expire, so a long-lived process cannot grow it without limit;
 * eviction only risks a very late span of an old relay trace
 * exporting, never application data loss.
 */

const REGISTRY_KEY = Symbol.for('@auricvex/spectro/dropped-traces');
const MAX_DROPPED_TRACES = 2048;
const DROPPED_TRACE_TTL_MILLIS = 10 * 60 * 1000;

type DroppedTraceRegistry = Map<string, number>;

function registry(): DroppedTraceRegistry {
  const holder = globalThis as Record<symbol, unknown>;
  let existing = holder[REGISTRY_KEY] as DroppedTraceRegistry | undefined;
  if (!(existing instanceof Map)) {
    existing = new Map<string, number>();
    holder[REGISTRY_KEY] = existing;
  }
  return existing;
}

function validTraceId(traceId: unknown): traceId is string {
  return typeof traceId === 'string' && /^[0-9a-f]{32}$/.test(traceId) && !/^0+$/.test(traceId);
}

function prune(map: DroppedTraceRegistry, now: number): void {
  for (const [traceId, markedAt] of map) {
    if (now - markedAt > DROPPED_TRACE_TTL_MILLIS) {
      map.delete(traceId);
    } else {
      // Insertion order is mark order; the first live entry means
      // the rest are younger.
      break;
    }
  }
  while (map.size > MAX_DROPPED_TRACES) {
    const oldest = map.keys().next();
    if (oldest.done === true) {
      return;
    }
    map.delete(oldest.value);
  }
}

/** Mark a trace as never-export (relay or prerender traffic). */
export function markDroppedTrace(traceId: unknown): void {
  try {
    if (!validTraceId(traceId)) {
      return;
    }
    const map = registry();
    const now = Date.now();
    // Refresh position so active traces are evicted last.
    map.delete(traceId);
    map.set(traceId, now);
    prune(map, now);
  } catch {
    // Marking is best-effort; attribute checks still apply.
  }
}

/** True when the trace was marked never-export and has not expired. */
export function isDroppedTrace(traceId: unknown): boolean {
  try {
    if (!validTraceId(traceId)) {
      return false;
    }
    const map = registry();
    const markedAt = map.get(traceId);
    if (markedAt === undefined) {
      return false;
    }
    if (Date.now() - markedAt > DROPPED_TRACE_TTL_MILLIS) {
      map.delete(traceId);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
