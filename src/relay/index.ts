/**
 * spectro relay entry: a runtime-agnostic `Request -> Response`
 * handler that forwards browser telemetry to an upstream OTLP
 * endpoint, holding the upstream credentials server-side
 * (spec section 8).
 *
 * OTLP/JSON only, canonicalized and identity-stamped, same-origin
 * only, fail-closed without auth or explicit anonymous opt-in.
 * The implementation lives in `./handler.ts`; this entry is the
 * public surface only (fixed `trustedOrigin`, no per-request
 * overrides — those are internal to the SvelteKit integration).
 */
export {
  createRelayHandler,
  type Diagnostics,
  type RelayHandler,
  type RelayLimits,
  type RelayOptions,
} from './handler.js';
