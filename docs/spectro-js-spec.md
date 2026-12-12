# spectro for JavaScript / TypeScript — Specification

- **Package:** `@auricvex/spectro`
- **First release:** `0.1.0`
- **Status:** DECIDED design; Phase 0 spike complete 2026-12-11 (§11,
  decision records D34+ in §15); Phase 1 (Node core), Phase 2
  (browser + relay), and Phase 3 (SvelteKit + e2e) implemented and
  merged 2026-12-11 (D42–D54). Firefox/WebKit e2e and real tab-close
  flush verified Phase 3; bfcache `persisted` restore remains
  unproven headless (D54). Phase 4 preparation (docs + release
  gates) complete 2026-12-12 (D56); `0.1.0` release pending the
  maintainer's one-time npm bootstrap — nothing is on npm yet.
- **Date:** 2026-12-12

> **Revision history**
> - v0.1 (2026-12-11): initial decided design.
> - v0.2 (2026-12-11): revision resolving an independent review (verdict:
>   "ready after fixes"). Relay accepts OTLP/JSON only and canonicalizes
>   payloads; consent state machine, lifecycle state machine, staged relay
>   abuse limits, same-origin-only relay, email redaction by default, and
>   deferral of generic token/DPoP providers are now specified. Decisions
>   D23+ record the changes.
> - v0.3 (2026-12-11): Phase 2 integration amendments (D42–D47):
>   `logRecordsSampledOut` diagnostics counter; relay-mode client
>   markers (`x-spectro-client`, `?spectro-beacon=1`) with neither
>   marker in direct-endpoint mode; relay string caps (8192 names,
>   4096 attribute/body/status); missing upstream endpoint throws at
>   handler creation; web-vitals observers register once and stay
>   inert while consent is off; SvelteKit per-origin relay-handler
>   cache deferred to Phase 3.
> - v0.4 (2026-12-11): Phase 3 integration amendments (D48–D54):
>   relay native-span dropping under every sampler mode; abort-before-
>   response RED semantics; shared relay limiters replacing the
>   per-origin handler cache; Kit 3 expected-error classification by
>   kind; prerender detection; exactly-one-error-log dedupe; bfcache
>   persisted restore unproven headless, honestly renamed e2e.
> - v0.5 (2026-12-11): tooling refactored onto the
>   `typescript-library-template` standard (D55): consolidated CI,
>   weekly audit, changelog+tag releases replacing changesets,
>   dispatchable bootstrap workflow, coverage/boundary/exports/smoke
>   gates. Library behaviour unchanged; Phase 4 not done.
> - v0.6 (2026-12-12): Phase 4 preparation amendments (D56): README
>   canonical anonymous-first three-file presentation with prominent
>   warning and `relayAuth` form after; docs drift gate; TypeScript
>   consumer gate; `0.1.0` changelog draft + `RELEASING.md`. Release
>   itself pending maintainer bootstrap.
- **Runtimes in v1:** Node.js server and browser, with first-class SvelteKit
  integration on both sides.
- **Standalone public library.** spectro has no consumer-specific behaviour,
  naming, or gates. Examples in this spec use `example.com` and
  "Example service" only.

Research facts checked 2026-12-11 and relied on below:

- OpenTelemetry JS SDK 3.x was released in October 2026. The Logs signal is
  stable: log APIs live in `@opentelemetry/api` 1.10.0 and
  `@opentelemetry/sdk-logs` is a stable 3.x package. Tracing consolidated
  into `@opentelemetry/sdk-trace` (the former `sdk-trace-base`,
  `sdk-trace-node`, and `sdk-trace-web` packages are gone). Minimum Node.js
  for SDK packages is `>=22.15.0`. Stable SDK packages are `>=3.0.0`;
  unstable ones are `>=0.300.0`.
- SvelteKit emits first-party OpenTelemetry spans for the `handle` hook
  (including `sequence` children), `load` functions (including universal
  `load` on the server), form actions, and remote functions, with attributes
  such as `http.route`. `src/instrumentation.server.ts` is loaded before
  application code on adapters with a server component.
- The OpenTelemetry Browser SIG publishes experimental
  `@opentelemetry/browser-api`, `@opentelemetry/browser-instrumentation`, and
  `@opentelemetry/browser-sdk`. Its model is event-based: navigation, web
  vitals, errors, console, and user actions are structured log records;
  fetch/XHR remain spans. Classic browser instrumentations are deprecated or
  will be, and must not be mixed with the new ones for the same API (every
  call would be recorded twice). Phase 0 (2026-12-11) proved the current
  browser packages (browser-sdk 0.11.0, browser-instrumentation 0.14.0)
  compose cleanly with SDK 3.1.2 / api 1.10.0 — and spectro still ships its
  own minimal instrumentations, for measured size, privacy-default, and
  control reasons (D34, §11).
- `navigator.sendBeacon()` survives page unload, is POST-only, cannot set
  custom headers, cannot read the response, and is capped at roughly 64 KB
  of queued body in Chromium. `fetch(..., { keepalive: true })` can set
  headers but shares a similar keepalive byte budget.

---

## 1. Mission and simplicity contract

**Mission: spectro makes collecting observability simple.**

spectro is the JavaScript/TypeScript sibling of the spectro family. The
family pattern is constant across languages: one-call init, sane defaults,
all signals over OTLP, redaction before export, no footguns. This spec
applies that pattern to Node.js, the browser, and SvelteKit.

The simplicity contract — every design decision in this spec is subordinate
to these rules, in this order:

1. **One call per runtime.** Server: one `init()`. Browser: one `init()`.
   SvelteKit: three small files (§10), nothing else.
2. **One required field.** `serviceName` is the only required
   configuration: required in the browser, and on the server satisfied by
   either config or `OTEL_SERVICE_NAME` (validated after the env merge,
   §5.1). Everything else has a safe default or comes from standard
   `OTEL_*` environment variables on the server.
3. **Safe defaults.** Sampling, redaction, privacy, batching, and flush
   behaviour are correct for a small application with zero tuning. Turning
   volume down is one documented line; turning safety on is never required.
4. **Telemetry never crashes the app.** Invalid configuration throws at
   `init()` (a programmer error, caught in development). After init, no
   exporter failure, network failure, redaction failure, or upstream
   misbehaviour may throw into application code, reject an application
   promise, or block a request.
5. **No silent loss.** Anything dropped — sampled out, queue full, consent
   off, export failed, deduped — increments a diagnostics counter (§4.6).
   "We sent nothing" is always explainable from `diagnostics()`.
6. **Standard wire, standard names.** OTLP/HTTP only. OpenTelemetry semantic
   conventions for attribute and metric names wherever a convention exists.
   No proprietary protocol, no vendor lock-in; any OTLP backend works.
7. **No magic.** No build plugin, no config file, no monkey-patching of
   libraries by default, no hidden globals beyond the documented instance.
   Wiring is explicit and visible in the user's own files. The single
   sanctioned exception is the browser entry wrapping `window.fetch` and
   listening to history/navigation signals (§7.5, §7.2) — trace
   propagation and SPA navigation detection are impossible without it, it
   patches only platform APIs (never application libraries), and it is
   removable on disable/shutdown (§4.8).
8. **Secrets are unrepresentable where they must not go.** Upstream
   credentials exist only in server environment variables. The browser
   configuration type has no credential fields (§5.4).
9. **Honest support claims.** A runtime, adapter, or browser is "supported"
   only when CI tests it. Everything else is documented as unverified, not
   implied.

Non-goals for the mission: spectro is not an analytics product, not a
session-replay tool, not an error-tracking SaaS client, and not a general
auto-instrumentation bundle. It collects observability — traces, logs,
metrics, and browser events — and gets out of the way.

---

## 2. Scope for v0.1.0

### 2.1 In scope

Server (Node.js):

- One-call `init()` composing traces, logs, and metrics over OTLP/HTTP.
- Correlated structured logger (trace/span IDs injected, redacted).
- Manual spans via `traced()` and an OpenTelemetry escape hatch.
- HTTP RED metrics and Node runtime metrics (§6.4) via the SvelteKit layer
  and a generic helper.
- Sampling: parent-based, ratio, and force-keep rules (§6.5).
- Built-in redaction before export, recursive with caps (§6.6).
- No-endpoint console-only mode with an explicit not-exported line (§6.7).
- Graceful flush/shutdown including signal handling (§6.8).
- Diagnostics counters (§4.6).
- In-memory test harness (§3.2, `/testing`).

Browser:

- One-call `init()`; events for navigation, Core Web Vitals, errors, and
  user actions; spans for fetch and manual instrumentation (§7).
- Session model, session-based sampling at 1.0 by default, error force-keep
  under a rate cap (§7.3).
- Privacy defaults and consent gate (§7.4).
- `traceparent` propagation to same-origin and allowlisted cross-origin
  fetch targets (§7.5).
- Bounded batching with unload-safe flush (§7.6).
- Error fingerprinting and per-session dedupe (§7.7).
- Same-origin relay transport by default; generic direct-endpoint mode
  for non-SvelteKit hosting (§8.6). No credential fields in browser
  config; token/DPoP providers are deferred to v0.2 (§2.2).

Relay:

- Same-origin relay intercepted by the SvelteKit server `handle` at
  `/__spectro/v1/{traces,logs}` — no separate route file (§8.2).
- Standalone runtime-agnostic relay handler (`Request → Response`) for
  non-SvelteKit mounting (§8.3).
- Fail-closed auth, explicit anonymous mode, same-origin validation,
  staged abuse limits, JSON schema validation and canonicalization with a
  resource-attribute allowlist (§8.4–§8.5). OTLP/JSON only; protobuf is
  rejected with `415` in v1 (D23).

SvelteKit:

- Three-file wiring: `instrumentation.server.ts`, `hooks.server.ts`,
  `hooks.client.ts` (§10.2).
- Server `handle` = RED metrics by route pattern + root-span enrichment;
  never duplicates SvelteKit's native spans (§10.3).
- `handleError` on both sides returning the trace ID as the user-facing
  error ID (§10.4).
- Browser↔server trace joining via injected context, link not parent
  (§10.5).
- Optional layout navigation helper for exact route IDs (§10.6).

### 2.2 Explicitly out of scope for v0.1.0

Each item below is a deliberate exclusion, not an oversight. Adding any of
them requires a new decision, not a drive-by pull request.

| Excluded | Why |
|---|---|
| Session replay | Different product; privacy and bundle cost. |
| Source-map upload / symbolication | Needs build integration and a symbol server story. Release tagging is in v1 so this can be added without changing the data. |
| Offline persistence (localStorage/IndexedDB queue) | Privacy, staleness, and quota complexity. In-memory bounded queue only. |
| Long-task instrumentation | No upstream replacement planned; low signal-to-noise for v1. |
| XHR instrumentation | Fetch only in v1. XHR is a later, additive instrumentation. |
| Profiling | Out of family scope for v1 in every language. |
| Prometheus endpoint | OTLP-only, matching the rest of the family. |
| Auto-instrumentation by default | DECIDED. No library patching unless a future opt-in subpath is designed. Fetch instrumentation in the browser is the single exception (§7.2) because trace propagation is core to the product, and it is spectro's own or the Browser SIG's, never a bundle. |
| Config file (`spectro.config.ts` loader) | JS already has config modules and env vars; a loader is build complexity buying nothing. |
| Vite plugin | Explicit wiring in v1. A plugin is justified only if source-map upload lands. |
| Verified edge / Bun / Deno / Cloudflare Workers support | Core and relay use fetch-standard APIs so these are future entry points, but v1 tests Node and browsers only (§14). |
| Console capture by default | Opt-in only (§7.4). Capturing `console.*` by default is how secrets reach telemetry. |
| Resource-timing and element-timing events by default | Volume and URL leakage; opt-in flags exist (§5). |
| Browser metrics signal | Web vitals travel as log-record events (§7.2). No browser meter provider is claimed. |
| gRPC OTLP | Browsers cannot send it; OTLP/HTTP only keeps one transport story. |
| Protobuf at the relay | The relay must validate, redact, and stamp identity, which requires decoding. v1 relays OTLP/JSON only and rejects `application/x-protobuf` with `415` — no pass-through, no unsafe opt-in (D23). Browser clients always send JSON (§7.6). |
| Generic token/DPoP providers in browser config | Deferred to v0.2 for simplicity (D27). v1 browser transport is the same-origin relay (recommended) or a direct endpoint that needs no client credential (same-origin proxy or collector with its own ingress controls). |
| Cross-origin relay / relay CORS | Relay is same-origin only in v1 (D28). Cross-origin browser telemetry uses direct-endpoint mode and the collector's own CORS configuration, which is out of relay scope (§8.6). |
| Element-ID allowlisting for user actions | Removed from v1. Element IDs are never recorded; `data-spectro-action` labels are the explicit, greppable mechanism (§7.4). |

---

## 3. Package architecture

### 3.1 One package, subpath exports

One npm package, `@auricvex/spectro`, ESM-only, with strict subpath
isolation. A SvelteKit application uses both halves, so one package with one
version is simpler than a package family. Split into multiple packages only
on a real trigger (e.g. measured install-size complaints from browser-only
consumers), never speculatively.

| Subpath | Contents | May import |
|---|---|---|
| `@auricvex/spectro` | Shared core: config types, attribute types, redaction, sampling rules, logger interface, diagnostics types, plus runtime-agnostic `traced()` and `logger` dispatching to the active instance (§4.9). No runtime side effects, no Node or DOM APIs. | Nothing runtime-specific. |
| `@auricvex/spectro/node` | Server `init()`, guard, logger, `traced()`, diagnostics. | Node APIs, OTel SDK 3.x server packages. |
| `@auricvex/spectro/browser` | Browser `init()`, guard, logger, `traced()`, `captureException()`, `setUser()`, `setEnabled()`. | DOM APIs, browser-safe OTel packages. |
| `@auricvex/spectro/sveltekit` | Server `handle`, `handleError`. All options come from `init({ sveltekit: {...} })` (§10.3); there is no separate handle factory in v1. | `/node`, `@sveltejs/kit` types. |
| `@auricvex/spectro/sveltekit/client` | Client `init()` re-export with SvelteKit defaults, client `handleError`, navigation helper. | `/browser`, `@sveltejs/kit` types. |
| `@auricvex/spectro/relay` | `createRelayHandler()` — runtime-agnostic `Request → Response`. | Fetch-standard APIs only. No Node, no DOM. |
| `@auricvex/spectro/testing` | In-memory harness: captured spans/logs/metrics/events, assertion helpers, instance reset for tests. | Core + Node/browser test doubles. |

Rules:

- `package.json` sets `"type": "module"`, `"sideEffects": false`,
  `"license": "MIT"`, `"engines": { "node": ">=22.15.0" }`,
  `"files": ["dist", "README.md", "LICENSE"]`,
  `"publishConfig": { "access": "public", "provenance": true }`, and an
  `exports` map with exactly the subpaths above, each with `types` first
  then `default` conditions. No deep imports into `dist/` are supported.
  Repository: `auricvex/spectro-js` (§14).
- The browser entry must not transitively import any Node builtin or
  server-only OTel package. This is enforced by the bundle gate (§3.3),
  not by convention.
- The root entry must be importable in Node, browsers, and edge runtimes
  without side effects.
- TypeScript declarations ship for every subpath. `publint` and
  `@arethetypeswrong/cli` (or equivalent) pass in CI (§12).

### 3.2 ESM-only

DECIDED: ESM-only, no CommonJS build. Rationale is correctness, not fashion:
dual ESM/CJS packages create the dual-package hazard — one copy of the
library registers the telemetry providers while another copy creates spans
into the void. For an observability library that failure mode is silent data
loss, the worst possible outcome. SvelteKit, Vite, and Node >=22.15 are all
ESM-capable.

### 3.3 Bundle-size CI gate

CI builds a minimal browser fixture importing only
`@auricvex/spectro/browser` (and a second importing
`@auricvex/spectro/sveltekit/client`) with Vite, and fails if:

- any Node builtin (`node:*`) appears in the bundle graph;
- gzipped size exceeds the budget set from Phase 0 measurements (§11).
  The budget is **50 KB gzip** for the browser entry with default
  instrumentations, confirmed by Phase 0 measurement: hand-composed
  variant 22,746 B gzip, upstream variant 35,476 B gzip, both before the
  spectro layer (D34). The budget may only be raised by an explicit
  decision, never by a routine dependency bump silently passing.

Bundle size is reported on every pull request that touches browser code or
dependencies.

### 3.4 Dependency strategy

- **Compose the OTel SDK manually.** spectro depends on the specific SDK
  3.x packages it needs (`@opentelemetry/sdk-trace`,
  `@opentelemetry/sdk-metrics`, `@opentelemetry/sdk-logs`, OTLP/HTTP
  exporters, `@opentelemetry/resources`,
  `@opentelemetry/context-async-hooks`, semantic conventions). It does
  **not** depend on `@opentelemetry/sdk-node` or
  `@opentelemetry/auto-instrumentations-node`: no mega-bundle, no patching
  machinery (`import-in-the-middle`) by default.
- **`@opentelemetry/api` is a peer dependency** (`^1.10.0`), so the
  application and spectro share exactly one API instance. spectro's own
  development pins an exact version for reproducible CI.
- **`@sveltejs/kit` is an optional peer dependency**, required only by the
  `/sveltekit` subpaths. Version range is set from Phase 0 verification
  (§10.7); spectro imports types from it, never runtime internals.
- **Browser instrumentations are spectro's own** (D34): `sdk-trace` +
  `sdk-logs` composed directly, `web-vitals` pinned exactly. The
  experimental `@opentelemetry/browser-*` packages are not dependencies;
  revisit only if they reach stable with privacy-safe defaults.
- Stable OTel SDK packages use caret ranges within the 3.x generation,
  with the lockfile pinning CI. A major SDK upgrade is a spectro major or
  minor decision per §14.3, never automatic.
- `web-vitals` (if used, §11) is a normal dependency of the browser entry;
  its size counts against the bundle budget.
- No dependency may be added to the browser entry without a bundle-size
  report in the pull request.

---

## 4. Public API

Design rules for the API surface:

- Small. The primary API is `init`, `logger`, `traced`,
  `captureException`, `setUser`, `setEnabled`, and the guard. Anything else
  needs justification against the simplicity contract.
- OpenTelemetry types do not appear in primary signatures. spectro defines
  its own attribute/value types; OTel is reachable only through the explicit
  escape hatch (§4.7).
- Helpers exported from a runtime entry (`logger`, `traced`, …) are bound
  to the current instance. Before `init()` they are safe no-ops:
  `logger.*` discards, `traced` simply runs the function,
  `captureException` discards. Importing spectro never throws.
- Instance lifecycle is a state machine (§4.8):
  `uninitialized → active → shutting-down → shutdown`. Duplicate `init()`
  with an identical normalized config is idempotent; with a differing
  config it throws. It never registers duplicate providers. Tests reset
  the instance via `/testing` only (§4.8).

### 4.1 Shared types (root entry)

```ts
/** JSON-like attribute value. Complex values are supported on spans/logs. */
export type AttributeValue =
  | string
  | number
  | boolean
  | null
  | AttributeValue[]
  | { [key: string]: AttributeValue };

export type Attributes = Record<string, AttributeValue>;

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface Logger {
  trace(message: string, attributes?: Attributes): void;
  debug(message: string, attributes?: Attributes): void;
  info(message: string, attributes?: Attributes): void;
  warn(message: string, attributes?: Attributes): void;
  error(message: string, attributes?: Attributes): void;
  fatal(message: string, attributes?: Attributes): void;
  /** Returns a logger that merges `attributes` into every record. */
  child(attributes: Attributes): Logger;
}

export interface Redactor {
  /**
   * Return the redacted value, or undefined to drop the attribute.
   * Called after built-in redaction. Must not throw; if it does, the
   * attribute is dropped and diagnostics.redactionErrors increments.
   */
  redact(key: string, value: AttributeValue): AttributeValue | undefined;
}

export interface SamplingRule {
  /** Force-keep spans whose name matches (exact or trailing-* prefix). */
  spanName?: string;
  /** Force-keep spans whose http.route / route pattern matches. */
  route?: string;
  /** Force-keep spans carrying all of these attribute values at start. */
  attributes?: Record<string, string | number | boolean>;
}

export interface SamplingConfig {
  /** Head sampling ratio 0..1. Default 1.0. */
  ratio?: number;
  /** Rules that force-keep regardless of ratio. */
  forceKeep?: SamplingRule[];
}
```

### 4.2 Guard

```ts
export interface SpectroGuard {
  readonly logger: Logger;
  /** Current effective enabled state (§7.4 consent machine; §6.9 Node). */
  readonly enabled: boolean;
  /** Flush queued telemetry. Resolves even on export failure. */
  flush(timeoutMs?: number): Promise<void>;
  /** Flush and shut down providers. Idempotent. */
  shutdown(timeoutMs?: number): Promise<void>;
  diagnostics(): Diagnostics;
  setEnabled(enabled: boolean): void;
  captureException(error: unknown, attributes?: Attributes): void;
  traced<T>(name: string, fn: () => Promise<T> | T, options?: TracedOptions): Promise<T>;
  /** Escape hatch (§4.7): OTel API objects only, never providers. */
  readonly otel: OtelEscapeHatch;
}

export interface OtelEscapeHatch {
  tracer(name?: string): import('@opentelemetry/api').Tracer;
  meter(name?: string): import('@opentelemetry/api').Meter;
  logger(name?: string): import('@opentelemetry/api').Logger;
}

export interface TracedOptions {
  attributes?: Attributes;
  /** 'internal' (default) | 'client' | 'server' | 'producer' | 'consumer' */
  kind?: 'internal' | 'client' | 'server' | 'producer' | 'consumer';
}
```

`traced()` semantics: starts a span, runs `fn` inside its context, records
exception and error status if `fn` throws/rejects, always ends the span,
and rethrows the original error unchanged. It never swallows application
errors and never adds its own.

### 4.3 Node entry (`@auricvex/spectro/node`)

```ts
export interface NodeConfig {
  /** Optional here: OTEL_SERVICE_NAME may satisfy it. Validated after
      the env merge (§5.1); missing from both throws. */
  serviceName?: string;
  environment?: string;                // default: NODE_ENV if set
  /** Maps to resource service.version and spectro.release. */
  release?: string;
  endpoint?: string;                   // OTLP/HTTP base URL; env fallback §5
  // No headers field: upstream credentials come from
  // OTEL_EXPORTER_OTLP_HEADERS env only (§5.4).
  sampling?: SamplingConfig;
  redactor?: Redactor;
  /** Redact email addresses everywhere. Default true (§6.6). */
  redactEmail?: boolean;
  logLevel?: LogLevel;                 // default 'info'
  consoleLogs?: boolean;               // default true (§6.7)
  runtimeMetrics?: boolean;            // default true (§6.4)
  shutdownSignals?: boolean;           // default true (§6.8)
  /** Master switch, aligned with browser consent semantics (§6.9). */
  enabled?: boolean;                   // default true
  resourceAttributes?: Attributes;     // allowlist-filtered (§6.6)
  sveltekit?: SvelteKitServerOptions;  // §10.3 — the only SvelteKit config path
}

export interface SvelteKitServerOptions {
  /** Relay interception path prefix. Default '/__spectro'. Must match
      the browser client's relayPath (§10.3, base-path rules there). */
  relayPath?: string;
  /** SvelteKit paths.base, e.g. '/base'. Phase 0: event.url.pathname
      INCLUDES the base and Kit 3 exposes no base export, so spectro
      needs it from config and strips it before relay matching (§10.3).
      Browser client relayPath must include the base. */
  basePath?: string;
  /** Relay auth callback (§8.4). Omit + allowAnonymousRelay unset
      => relay fail-closed. */
  relayAuth?: (request: Request) =>
    Promise<boolean | { subjectId?: string }>;
  allowAnonymousRelay?: boolean;       // default false
  /** SvelteKit native tracing assumed on. Default true (§10.3). */
  nativeTracing?: boolean;
  /** Relay limit overrides (§8.5). Defaults are the spec values. */
  relayLimits?: RelayLimits;
}

export function init(config?: NodeConfig): SpectroGuard;
// config is optional: env-only init() is satisfied entirely from
// OTEL_* variables (serviceName from OTEL_SERVICE_NAME).
export const logger: Logger;
export function traced<T>(name: string, fn: () => Promise<T> | T,
                          options?: TracedOptions): Promise<T>;
export function captureException(error: unknown, attributes?: Attributes): void;
export function diagnostics(): Diagnostics;
```

### 4.4 Browser entry (`@auricvex/spectro/browser`)

```ts
export interface BrowserConfig {
  serviceName: string;                 // required, only required field
  environment?: string;
  /** Maps to resource service.version and spectro.release. */
  release?: string;
  /** Same-origin relay base path. Default '/__spectro'. */
  relayPath?: string;
  /** Generic mode: absolute OTLP/HTTP base URL. Mutually exclusive
      with relayPath; setting both throws at init. No credential
      fields exist in v1 (§8.6). */
  endpoint?: string;
  sampling?: { ratio?: number };       // session-based, default 1.0
  redactor?: Redactor;
  redactEmail?: boolean;               // default true (§6.6)
  /** Consent gate (§7.4): boolean, or a function evaluated ONCE at
      init. Runtime changes go through setEnabled(). Default true. */
  enabled?: boolean | (() => boolean);
  userActions?: boolean;               // default true, minimal (§7.2)
  webVitals?: boolean;                 // default true
  navigation?: boolean;                // default true
  fetchSpans?: boolean;                // default true
  consoleCapture?: boolean;            // default false
  resourceTiming?: boolean;            // default false
  propagateTraceHeaderCorsUrls?: (string | RegExp)[]; // §7.5
  logLevel?: LogLevel;                 // default 'info'
}

export function init(config: BrowserConfig): SpectroGuard;
export const logger: Logger;
export function traced<T>(name: string, fn: () => Promise<T> | T,
                          options?: TracedOptions): Promise<T>;
export function captureException(error: unknown, attributes?: Attributes): void;
export function setUser(user: { id: string } | null): void;
export function setEnabled(enabled: boolean): void;
export function diagnostics(): Diagnostics;
```

Note what is absent: no credential fields of any kind — no headers, no
token, no provider callbacks in v1. A browser config object is safe to
commit and safe to bundle by construction (§5.4).

### 4.5 `setUser` — opaque ID only

`setUser({ id })` attaches `user.id` to subsequent browser events, spans,
and logs. The type has no email, name, or free-form profile fields, so
personal data cannot be attached through this API. The application maps the
opaque ID to a person itself, server-side. `setUser(null)` clears it.
While consent is off, `setUser` is **dropped, not retained**: the ID is
not stored, and granting consent later does not resurrect it — the app
must call `setUser` again after grant (§7.4). Disabling consent also
clears any previously set user.
Server-side, user identity is attached per-request by the application via
span/log attributes if desired; there is no global server `setUser`
(multi-request process, would leak across users).

### 4.6 Diagnostics

```ts
export interface Diagnostics {
  initIgnored: number;
  spansStarted: number;
  spansSampledOut: number;
  spansForceKept: number;
  spansDroppedQueueFull: number;
  logRecordsEmitted: number;
  logRecordsSampledOut: number;   // logs/events dropped by sampling (D42)
  logRecordsDroppedQueueFull: number;
  eventsEmitted: number;          // browser events (log records)
  errorsCaptured: number;
  errorsDeduped: number;
  errorsRateCapped: number;
  exportAttempts: number;
  exportFailures: number;
  exportDropped: number;          // batches dropped after failure policy only (D42)
  redactionErrors: number;
  redactionsApplied: number;      // values replaced/stripped by redaction
  attributesTruncated: number;    // attributes dropped by count caps
  valuesTruncated: number;        // values truncated by size/depth caps
  shutdownDropped: number;        // queued records lost to shutdown timeout
  consentDropped: number;         // dropped while consent/enabled off
  beaconFlushes: number;          // browser only, 0 on server
  beaconFailures: number;         // browser only, 0 on server
  relayRequests: number;          // relay handler only
  relayRejected: number;          // relay handler only
  relayRateLimited: number;       // relay handler only
  relayUpstreamRejectedRecords: number; // partial-success rejections (§8.5)
  /** Sanitized: error name + HTTP status only. Never a message, URL,
      header, or upstream body. */
  lastExportError?: string;
}
```

Counters are monotonic for the life of the instance, cheap to read, and
safe to expose on a health endpoint. They contain no attribute values, URLs
with query strings, or credentials.

Exact increment points (no double-counting):

- `spansStarted`: at span creation, before the sampling decision.
  `spansSampledOut` / `spansForceKept`: at that decision, mutually
  exclusive. `spansDroppedQueueFull`: when a sampled span cannot enter
  the export queue.
- `logRecordsEmitted`: when a non-event log record is accepted into the
  queue. `eventsEmitted`: when a browser **event** record is accepted.
  Events are log records on the wire but are counted **only** in
  `eventsEmitted`, never in both; total log records = the sum.
  `logRecordsDroppedQueueFull` covers both kinds.
  `logRecordsSampledOut` (D42): per log record or browser event
  dropped because the session (browser, §7.3) was sampled out and
  the record was not a force-kept error. It is deliberately separate
  from `exportDropped`: sampling is a configured decision, not an
  export failure, and conflating them would make `exportDropped`
  useless as an export-health signal. No silent loss either way.
- `errorsCaptured`: per error entering the pipeline, before dedupe.
  `errorsDeduped` / `errorsRateCapped`: per error suppressed by each.
- `exportAttempts`: per batch send attempt (retries count separately).
  `exportFailures`: per failed attempt. `exportDropped`: per batch
  discarded after the failure policy, counted in records.
- `redactionsApplied`: per value replaced or stripped.
  `attributesTruncated` / `valuesTruncated`: per attribute/value cut by
  caps (§6.6). `redactionErrors`: per throwing custom redactor call.
- `consentDropped`: per record/span/event suppressed while disabled,
  including queue purge counts on disable (§7.4).
- `shutdownDropped`: per queued record still unsent when the shutdown
  timeout expires (§6.8).
- Relay counters increment once per relay request at its terminal
  decision (§8.5 decision table); `relayUpstreamRejectedRecords` adds
  the upstream partial-success rejected-record count when present.

Relay counters are readable two ways: through the server guard's
`diagnostics()` when the relay runs inside the SvelteKit `handle`, and
through `handler.diagnostics()` on the standalone handler returned by
`createRelayHandler()` (§8.3).

### 4.7 Escape hatch

`guard.otel` is deliberately minimal: `tracer(name?)`, `meter(name?)`,
and `logger(name?)` returning OpenTelemetry **API** objects bound to
spectro's providers. Providers themselves are never exposed — handing out
a provider would let callers register unredacted processors and void the
redaction guarantee. Anything created through the escape hatch flows
through spectro's processors, so redaction, caps, and sampling still
apply; this property is tested (§12). Using it is supported but outside
the simplicity contract. Phase 0 verified processor-level redaction
intercepts every span/log path including SvelteKit native spans and
escape-hatch telemetry (D35); no exporter wrapper needed.

### 4.8 Lifecycle state machine

One instance per runtime, stored in a `globalThis` registry under
`Symbol.for('@auricvex/spectro/instance')` so duplicate module copies
(HMR, duplicated bundles, symlinked workspaces) share one instance and
can never double-register providers or double-wrap `fetch`.

States: `uninitialized → active → shutting-down → shutdown`.

- **`init()` while active:** identical normalized config (scalar fields
  equal after env merge; function fields compared by presence, not
  identity) returns the existing guard and increments `initIgnored` —
  this is the HMR path and is silent outside development. A differing
  `serviceName`, `endpoint`, `relayPath`, `environment`, or `release`
  throws `SpectroConfigError` naming the differing field: two different
  services in one process is a bug, not a feature. Other differing
  options warn once and are ignored (first init wins).
- **`init()` after shutdown:** throws `SpectroConfigError`. Providers
  cannot be reliably restarted in-process; pretending otherwise risks
  silent loss. The only way back is `/testing` reset (below).
- **`shutdown()`:** concurrent calls share one in-flight shutdown; the
  timeout is an **overall** budget across all signals, not per-signal.
  Records still queued at expiry increment `shutdownDropped`. Browser
  shutdown removes every listener spectro added (error, rejection,
  visibility, pagehide, click/submit, navigation) and restores
  `window.fetch` if spectro's wrapper is still the installed function;
  if other code wrapped over it, spectro leaves the chain intact and
  disables its wrapper internally instead of breaking the chain.
- **`flush()`:** concurrent flushes coalesce; the timeout bounds the
  whole flush. Flush after shutdown resolves immediately.
- **Helpers before init / after shutdown:** safe no-ops (§4).
- **SvelteKit `handle` before init** (hooks imported but
  `instrumentation.server.ts` missing): application requests pass
  through uninstrumented, relay paths return `503`, and a one-time
  development warning names the missing init. Never a crash.
- **Wrong-runtime init:** `/node` init in a browser (no
  `process.versions.node`) or `/browser` init in Node (no
  `window`/`document`) throws `SpectroConfigError` immediately.
- **`/testing` reset:** `resetSpectroForTests()` shuts the instance down
  (listeners removed, fetch restored, providers shut down), clears the
  global registry, and permits a fresh `init()`. It exists only in the
  `/testing` entry, is documented as test-only, and the harness's
  captured-records assertions read from the in-memory exporters of the
  current instance. Production code importing `/testing` is a lint-level
  error in the README guidance.

### 4.9 Universal `traced()` and `logger` (root entry)

Universal code (SvelteKit universal `load`, shared modules) imports
`traced` and `logger` from the **root** entry
`@auricvex/spectro`. The root entry contains no Node or DOM imports; its
helpers dispatch to whichever instance is active in the global registry
(server instance during SSR, browser instance after hydration) and are
safe no-ops when none is active. The same universal `load` therefore
produces a real span in both environments with one import — tested in
both (§12). Runtime entries re-export the same helpers for convenience;
there is one implementation.

---

## 5. Configuration reference

### 5.1 Precedence and validation

Server precedence, highest first: explicit config object → `OTEL_*`
environment variables → defaults. Browser: explicit config object →
defaults (no environment access; bundlers substitute what the app passes).

Validation behaviour:

- Invalid configuration **throws synchronously at `init()`** with a
  `SpectroConfigError` naming the offending field. Invalid means:
  `serviceName` missing/empty **after** the env merge on the server
  (config or `OTEL_SERVICE_NAME`), or missing/empty in the browser;
  `sampling.ratio` outside `0..1`; malformed `endpoint` URL (§5.2
  normalization rules); `endpoint` and `relayPath` both set in browser
  config.
- **Unknown top-level keys warn, never throw** (once, naming the key):
  forward compatibility means a config written for a newer spectro must
  not crash an older one. TypeScript still catches typos at compile time
  for same-version users.
- After successful init, **nothing throws into application code**:
  exporter failures, relay failures, redaction errors, and provider errors
  are counted in diagnostics and otherwise swallowed (§1 rule 4).
- Configuration is immutable after init except `setEnabled()` and
  `setUser()`. There is no live-reconfiguration API in v1.

### 5.2 Server options

| Option | Type | Default | Env equivalent |
|---|---|---|---|
| `serviceName` | `string` | from env | `OTEL_SERVICE_NAME` (either source satisfies the requirement; config wins) |
| `environment` | `string` | `NODE_ENV` if set | — |
| `release` | `string` | `undefined` | — (maps to `service.version` + `spectro.release`) |
| `endpoint` | `string` (base URL) | `undefined` → console-only (§6.7) | `OTEL_EXPORTER_OTLP_ENDPOINT` |
| *(no config field)* | — | — | `OTEL_EXPORTER_OTLP_HEADERS` (W3C baggage-style `k=v,k2=v2`, percent-decoded; env only, §5.4) |
| `sampling.ratio` | `number` 0..1 | `1.0` | `OTEL_TRACES_SAMPLER_ARG` when sampler is ratio-based (see §6.5) |
| `sampling.forceKeep` | `SamplingRule[]` | `[]` | — |
| `redactor` | `Redactor` | built-ins only | — |
| `redactEmail` | `boolean` | `true` | — |
| `logLevel` | `LogLevel` | `'info'` | — |
| `consoleLogs` | `boolean` | `true` | — |
| `runtimeMetrics` | `boolean` | `true` | — |
| `shutdownSignals` | `boolean` | `true` | — |
| `enabled` | `boolean` | `true` | — (§6.9; `OTEL_SDK_DISABLED` is stronger) |
| `resourceAttributes` | `Attributes` | `{}` | `OTEL_RESOURCE_ATTRIBUTES` (merged, config wins; allowlist-filtered §6.6) |
| `sveltekit.relayPath` | `string` | `'/__spectro'` | — |
| `sveltekit.relayAuth` | function (§8.4) | `undefined` → relay fail-closed | — |
| `sveltekit.allowAnonymousRelay` | `boolean` | `false` | — |
| `sveltekit.nativeTracing` | `boolean` | `true` (§10.3) | — |
| `sveltekit.relayLimits` | `RelayLimits` (§8.5) | spec defaults | — |

There are **no `SPECTRO_*` environment variables** in v1. Standard
`OTEL_*` variables cover the operational knobs; inventing a parallel
namespace would violate the simplicity contract. Every env var spectro
reads is listed in this section.

Per-signal endpoint overrides (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, etc.)
are honoured if set, per the OTel specification; explicit config
`endpoint` overrides all of them.

**Endpoint normalization** (config and env, validated at init):
trailing slashes are trimmed; a path prefix is preserved and signal paths
append after it (`https://example.com/otel` →
`https://example.com/otel/v1/traces`); embedded credentials
(`https://user:pass@host`) are **rejected** (credentials belong in
`OTEL_EXPORTER_OTLP_HEADERS`, never in a URL that gets logged); query
strings and fragments are rejected; a base endpoint ending in
`/v1/traces|logs|metrics` is a config error (common copy-paste mistake,
fails loudly instead of silently 404ing) — per-signal env endpoints are
used as-is. Non-HTTPS endpoints are accepted on the server (local
collectors) with a one-time warning when the host is not
localhost/private; in the browser, a direct `endpoint` must be HTTPS or
localhost, else init throws.

**Header parsing:** malformed `OTEL_EXPORTER_OTLP_HEADERS` (pair without
`=`, invalid percent-encoding) throws at init naming the variable, never
echoing its value.

**`OTEL_SDK_DISABLED=true`** is the strongest switch: no providers are
registered, nothing is exported, the relay returns `503`, browser
instrumentations are not installed (server env cannot reach the browser,
so the browser equivalent is `enabled: false` in config — documented as
such), console logging still works, and diagnostics report the disabled
state via `guard.enabled === false` with drops counted as
`consentDropped`. It beats `enabled`, sampling, and error force-keep
(§6.5 precedence).

### 5.3 Browser options

| Option | Type | Default |
|---|---|---|
| `serviceName` | `string` | — required |
| `environment` / `release` | `string` | `undefined` / `undefined` |
| `relayPath` | `string` | `'/__spectro'` |
| `endpoint` | `string` (absolute URL) | `undefined` (relay mode; §8.6) |
| `sampling.ratio` | `number` 0..1 | `1.0` (session-based, §7.3) |
| `redactor` | `Redactor` | built-ins only |
| `redactEmail` | `boolean` | `true` |
| `enabled` | `boolean \| (() => boolean)` | `true` (consent gate, §7.4; function evaluated once at init) |
| `userActions` | `boolean` | `true` |
| `webVitals` | `boolean` | `true` |
| `navigation` | `boolean` | `true` |
| `fetchSpans` | `boolean` | `true` |
| `consoleCapture` | `boolean` | `false` |
| `resourceTiming` | `boolean` | `false` |
| `propagateTraceHeaderCorsUrls` | `(string \| RegExp)[]` | `[]` (same-origin always) |
| `logLevel` | `LogLevel` | `'info'` |

### 5.4 Secrets rule

Upstream credentials exist only as server environment variables
(`OTEL_EXPORTER_OTLP_HEADERS`) — there is deliberately no `headers`
config field even on the server, so the rule has no exceptions to
remember. The browser config type, the shared root types, and any module
importable by client code contain no credential fields. Documentation must show public config (service name, release,
sample rate) in a shared module and secrets only in server env — and the
type system must make the wrong thing unrepresentable, not merely
discouraged. A test asserts the browser bundle contains no reference to
`OTEL_EXPORTER_OTLP_HEADERS` handling code paths that read secrets (§12).

---

## 6. Node / server design

### 6.1 Composition

`init()` builds, in order: resource (service name/version, environment,
release, host/process detection limited to non-sensitive attributes),
tracer provider with spectro's sampler and span processors, meter provider
with a periodic OTLP metric reader (60 s interval), logger provider with
batch log processor, async-hooks context manager, and W3C trace-context +
baggage propagators. Providers are registered globally exactly once.

Span and log processors are spectro's own wrappers, inserting, in order:
redaction (§6.6) → attribute caps (§6.6) → spectro's own bounded batch
queue → OTLP/HTTP exporter. Phase 0 verified (D35): processor-level
redaction in `onEnd`/`onEmit` intercepts every path including SvelteKit
native spans and escape-hatch telemetry, by in-place mutation of the
readable span (runtime-writable, type-readonly: deliberate cast,
fail-closed — if mutation throws, drop and count `redactionErrors`, never
forward) and public log-record setters; no exporter wrapper needed.
Scope/resource attributes are sanitized once at construction, never
mutated per-record (shared objects). The stock batch processors are not
used: they cannot purge on disable, cannot report shutdown drops, and
queue-full drops are countable only via experimental self-observability
metrics — spectro's own queue gives exact diagnostics (§4.6) on both
runtimes and shares byte accounting with the browser transport (§7.6).
Server-to-upstream encoding is OTLP/JSON: the `exporter-*-otlp-http`
0.302.0 packages serialize JSON (`application/json`), verified on the
wire; there is no protobuf hop anywhere in v1. SDK 3 composition traps,
verified: no `provider.register()` (use `trace.setGlobalTracerProvider`
and check its boolean return, §4.8), processors take an options object
(positional form silently exports nothing), and
`@opentelemetry/context-async-hooks` is required for async context on
Node. Export timeout 10 s per
batch; retry policy is the exporter's bounded default — spectro does not
add unbounded retry queues. A failed batch increments
`exportFailures`/`exportDropped` and is discarded; telemetry must never
apply backpressure to the application.

Batch defaults: max queue 2048 spans / 2048 log records, max batch 512,
scheduled delay 5 s. Queue-full drops the newest item and increments the
matching diagnostics counter.

### 6.2 Traces

Manual spans via `traced()`; SvelteKit native spans pass through the same
processors (redaction, sampling, export) because spectro owns the provider.
Span attribute caps: 128 attributes, 4096 chars per string value, complex
values depth-capped by redaction (§6.6). Exceeding caps truncates and
counts; it never throws.

Incoming `traceparent` is honoured by the SvelteKit layer and by any
framework integration using the global propagator; spectro itself does not
patch `http` or any framework (no auto-instrumentation, §2.2).

### 6.3 Logs

The spectro logger emits OTLP log records with severity mapping
(trace=1, debug=5, info=9, warn=13, error=17, fatal=21), body = message,
attributes as given (redacted), and trace/span IDs from the active context
when present. `child()` merges attributes; child attributes are redacted
at emit time like any others.

Console output (when `consoleLogs` is true) is one JSON object per line on
stdout for info and below, stderr for warn and above, with fields
`timestamp`, `level`, `message`, `service.name`, `trace_id`, `span_id`
(when present), plus redacted attributes. Console output is the same
redacted record that is exported — never a rawer version.

Log-level filtering happens before queueing; filtered records are not
counted as drops.

### 6.4 Metrics

Metrics are OTLP-exported every 60 s and on flush/shutdown. Instruments:

HTTP RED metrics, recorded by the SvelteKit `handle` (§10.3) and
available to generic servers via a minimal helper exported from `/node`:

```ts
export interface HttpServerRequestRecord {
  method: string;              // normalized (§6.4 rules)
  route: string;               // route PATTERN, never a concrete path
  statusCode: number;
  durationSeconds: number;
  errorType?: string;          // normalized (§6.4 rules)
}
export function recordHttpServerRequest(r: HttpServerRequestRecord): void;
/** Increments active_requests; returns an idempotent completion callback. */
export function httpServerRequestStarted(method: string): () => void;
```

| Instrument | Type | Unit | Attributes |
|---|---|---|---|
| `http.server.request.duration` | histogram | `s` | `http.request.method`, `http.route`, `http.response.status_code`, `error.type` (on 5xx) |
| `http.server.active_requests` | up-down counter | `{request}` | `http.request.method` |

`http.route` is always the route pattern (e.g. `/users/[id]`), never a
concrete path. Unmatched routes use `http.route = "unmatched"`. This is a
cardinality rule, not a preference; a test proves concrete IDs never appear
in metric attributes (§12).

Normalization rules (cardinality defence, applied inside the helper and
the SvelteKit layer alike):

- `http.request.method`: uppercased; known methods (`GET`, `POST`, `PUT`,
  `PATCH`, `DELETE`, `HEAD`, `OPTIONS`) pass through; anything else
  becomes `_OTHER`.
- `error.type`: present only on failure. Values are normalized to a
  closed set: `5xx` (server error status), `aborted` (client disconnect /
  abort), `timeout`, or a sanitized exception name matching
  `/^[A-Za-z][A-Za-z0-9_.]{0,63}$/`; anything else becomes `error`.
  Raw messages never become attribute values.
- **Streaming/abort semantics:** duration is measured until the response
  body is fully consumed, cancelled, or errors — not until headers are
  sent. The SvelteKit layer wraps the response body stream to observe
  completion without altering bytes, backpressure, or cancellation;
  client disconnect records the status already sent with
  `error.type = "aborted"`. `active_requests` decrements exactly once
  per request on whichever terminal event comes first (complete, error,
  abort), guarded idempotently. Streaming preservation is tested (§12).

Node runtime metrics (when `runtimeMetrics` is true), sampled every 30 s
with unref'd timers so they never keep a process alive:

| Instrument | Type | Unit | Aggregation |
|---|---|---|---|
| `spectro.node.event_loop.delay.p95` | gauge | `ms` | `perf_hooks.monitorEventLoopDelay` histogram, p95 read then reset each 30 s sample |
| `spectro.node.heap.used` | gauge | `By` | `process.memoryUsage().heapUsed` at sample time |
| `spectro.node.heap.total` | gauge | `By` | `process.memoryUsage().heapTotal` at sample time |
| `spectro.node.gc.duration` | histogram | `ms` | One recording per GC entry via `PerformanceObserver`; `gc.type` normalized to `major` / `minor` / `incremental` / `other` |

That is the whole runtime set in v1 (event-loop lag, heap, GC).
`active_handles`-style gauges are excluded: they depend on unstable
Node internals and are not worth the support surface.

Metric attributes are simple values only (no complex attributes), enforced
by spectro's attribute cleaning before recording.

### 6.5 Sampling

Default: parent-based, always-on at ratio 1.0 — matching spectro Rust.
With `sampling.ratio < 1`, the root-span decision is ratio-based
(trace-ID-ratio, deterministic per trace) and children follow the parent
decision.

Force-keep rules (`sampling.forceKeep`) are evaluated at span start.
Matching semantics, exactly: **all** criteria present in a rule must
match; a missing attribute never matches; attribute values compare with
strict type equality (`"200"` ≠ `200`); `spanName` and `route` are exact
matches, or prefix matches when the pattern ends in `*`. A match records
and exports regardless of ratio. `spansForceKept` increments only when
the rule was the deciding factor — the span would otherwise have been
sampled out; a rule that merely agrees with always-on, a sampled
parent, or a ratio keep does not count, so the counter measures what
the rules rescued. Ratio sampling without a usable trace ID fails
closed (sampled out unless a rule rescues the span).

Parent/child behaviour: children of a sampled parent are sampled;
children of an unsampled parent are not, and force-keep does **not**
override a sampled=false remote parent in any mode, including
`always_on` and `traceidratio` (respecting the upstream decision
keeps traces coherent instead of creating orphans; non-parent-based
modes ignore a *local* parent only). Force-keep applies to root spans
and to children of sampled parents. `parentbased_always_off` follows a
sampled parent and drops roots and children of unsampled parents;
force-keep overrides neither it nor `always_off`.

**Route rules verified (Phase 0):** SvelteKit native root/resolve/load/
action/endpoint spans carry `http.route` at sampler time, so route
force-keep works on them. The one gap: `sveltekit.handle.sequenced.*`
spans have no attributes at sampler time; they inherit via parent-based
sampling. Manual spans must pass route at creation — the sampler sees
creation attributes only, never late `setAttribute` values. Spectro's
sampler explicitly checks parent sampled flags and refuses force-keep
under a sampled-out parent (mechanically it would export an orphan;
Phase 0 proved the orphan, the check prevents it).

Parity note, stated honestly: a sampler cannot know at span start whether
the span will end in error or run long, so "keep all errors" is **not**
claimed for spans. Instead, errors are force-kept as log records:
`captureException` and error-status span completion emit an error log
record carrying the trace ID even when the span itself was sampled out, so
the failure is never invisible. This mirrors the known limitation
documented in the Rust sibling rather than faking tail sampling.
Mechanism (Phase 0, D36): plain `NOT_RECORD` spans are invisible to
processors, so spectro wraps its sampler in `createAlwaysRecordSampler` —
sampled-out spans are recorded in memory (flags stay 0, traceparent
`-00`, nothing exported) so the processor can observe error completion,
count `spansSampledOut`, and emit the error log. Recording cost is
accepted and documented; `always_off` precedence below is enforced in
spectro's processor, since AlwaysRecord would otherwise surface those
errors.

**Error-log precedence, highest first:** consent/`enabled` off drops
everything including error logs (D24 — consent beats force-keep,
always); `OTEL_SDK_DISABLED` drops everything; `always_off` sampler
drops error logs too (the operator said off); ratio sampling is the only
thing error force-keep overrides. Error force-keep also beats
`logLevel`: `captureException` and error-status span completion emit
their error log even when `logLevel` is `fatal` (a fatal-only level
must not silently swallow captured failures); regular `logger.error`
remains subject to `logLevel`.

`OTEL_TRACES_SAMPLER` values `parentbased_always_on`,
`parentbased_always_off`, `always_on`, `always_off`, and
`parentbased_traceidratio` / `traceidratio` (with
`OTEL_TRACES_SAMPLER_ARG`) are honoured when no explicit `sampling` config
is given. Unknown sampler names are a config error at init.

### 6.6 Redaction

Redaction runs in spectro's processors **before** batching and export, on
span attributes, span events, log attributes and bodies, metric attributes
(key-based only), browser event attributes, and console output. Data that
has been redacted cannot leak downstream because downstream never sees the
original.

Built-in key rules use **tokenized key matching**, not substring matching:
the key is split on non-alphanumeric separators and camelCase boundaries,
lowercased, trailing digits stripped from each token, and matched
against sensitive tokens (`password`, `passwd`, `pwd`, `passphrase`,
`secret`, `token`, `authorization`, `cookie`, `apikey`, `privatekey`,
`creditcard`, `cardnumber`, `cvv`, `ssn`, `auth`, `credentials`,
`credential`, `encryptionkey`, `signingkey`, `accesskey`, `bearer`,
`jwt`, `otp`, and the concatenated compounds `clientsecret`,
`accesstoken`, `authtoken`, `userpassword`). Separator and digit-suffix
variants therefore match uniformly: `api-key`, `api_key`, `x-api-key`,
`apiKey`, `apiKey2`, `token1`, and `authToken` all redact, while
substring lookalikes (`author`, `authority`) do not. Exact-key allowlist exceptions are checked
first — notably `session.id` is **preserved** (it is a random tab ID, not
a credential), while `session.token` / `sessionToken` redact. Matching
values are replaced with `[REDACTED]`.

Built-in value rules (applied to string values regardless of key, and to
free text in log bodies, span event attributes, link attributes, and
status messages):

- `Bearer <token>` (colons allowed in the token) and
  `Basic <base64>` credentials.
- JWT-shaped strings (three base64url segments), including short and
  unsigned `eyJ…` header-anchored forms (`header.payload.`).
- PEM and PGP private-key blocks (`-----BEGIN ... PRIVATE KEY-----`,
  `-----BEGIN PGP PRIVATE KEY BLOCK-----`).
- Key=value free-text patterns: `password=…`, `passwd: …`, `api_key=…`,
  `secret=…`, `token=…`, `authorization: …`, and the extended key names
  above (value redacted, key kept). Stated limit: the value is one
  token or a quoted string; an unquoted multi-word value redacts only
  its first word.
- Card-like numbers: 13–19 digit sequences (spaces/dashes allowed) that
  pass the Luhn check, including numbers glued to a letter or buried
  in a longer digit run (the whole run is redacted).
- **Email addresses, redacted by default everywhere** (D26) — attributes,
  bodies, messages. Explicit opt-out: `redactEmail: false`. The default
  is redaction because log lines collect emails incidentally far more
  often than operationally.
- Email-shaped values with bracketed-IP or localhost domains
  (`user@[127.0.0.1]`, `user@localhost`) are covered by the email rule.
- URLs — absolute, protocol-relative, relative, bare (`reset?code=…`,
  `example.com?code=…`), query/fragment-only (`?code=…`, `#code=…`), or
  embedded in free text: query string and fragment are stripped
  (`/reset?token=abc` → `/reset?[REDACTED]`;
  `see https://example.com/x?y=1#z` → `see https://example.com/x?[REDACTED]`;
  a fragment alone leaves `#[REDACTED]`). Matrix parameters
  (`;jsessionid=…`) and userinfo (`//user:pass@host`) are stripped too.
  Path is kept. URL matching is scheme-bounded and left-boundary
  anchored, so pathological inputs cannot trigger quadratic
  backtracking.

**Baggage:** spectro propagates W3C trace context only. Incoming baggage
is dropped, never forwarded, and spectro never populates baggage — an
unfiltered baggage channel would bypass every rule above.

**Resource attributes are allowlist-filtered** on both sides. Server
resource may carry only: `service.name`, `service.version`,
`deployment.environment.name`, `spectro.release`, `telemetry.sdk.name`,
`telemetry.sdk.version`, `telemetry.sdk.language`,
`process.runtime.name`, `process.runtime.version`. Hostname, process ID,
container, and cloud identity attributes are excluded by default even if
detectors or `OTEL_RESOURCE_ATTRIBUTES` supply them; user-supplied
`resourceAttributes` outside the allowlist are dropped with a one-time
development warning naming the keys. Browser resource allowlist is in
§7.2; the relay enforces its own allowlist on forwarded payloads (§8.5).

Path-segment normalization (browser URLs, §7.4) has stated limits: it
normalizes UUIDs, ≥16-char hex, ≥20-char mixed alphanumeric tokens, and
pure numbers. It does **not** normalize slugs, usernames, or short IDs —
route patterns (§10.6) are the correct mechanism where they exist, and
the residual cardinality/privacy risk of normalized paths is documented,
not hidden.

Recursion and caps: complex attribute values are walked recursively to
depth 4; deeper levels are replaced with `[TRUNCATED]`. Arrays cap at
64 items, object keys at 64, string values at 4096 chars post-redaction.
Circular structures are detected and replaced with `[CIRCULAR]`.
Truncation counters increment per dropped item/value:
`valuesTruncated` per array item, object key, depth/circular
replacement, or truncated string cut by a cap; `attributesTruncated`
per attribute dropped by the count cap. The custom `Redactor` runs
after built-ins and its output is re-run through the built-in value
rules and caps, so it cannot reintroduce a secret; a throwing redactor
drops the attribute and increments `redactionErrors`. Redaction and
fingerprinting never throw: unreadable values (throwing getters,
invalid `Date`, throwing error `name`) fail closed — dropped or
`[REDACTED]` — with `redactionErrors` incremented. Every
replacement/strip increments `redactionsApplied`.

The same redaction module ships in the shared core and runs identically in
Node and browser, so client-side data is redacted before it leaves the
device and again (defence in depth) is never trusted by the relay (§8.5).

### 6.7 No endpoint = console-only, said out loud

With no endpoint configured (config or env), spectro exports nothing,
never defaults to localhost, and logs exactly one line at init:

```
spectro: no OTLP endpoint configured — telemetry is console-only and is NOT being exported (service: Example service)
```

Spans and metrics are still created (so `traced()` and diagnostics behave
identically) but processors discard after redaction. This is the
development default and must be impossible to mistake for production
export.

### 6.8 Shutdown and signals

`guard.shutdown(timeoutMs = 5000)` flushes all signals within one
**overall** timeout budget (not per-signal), then shuts providers down.
Concurrent calls share one in-flight shutdown (§4.8). It resolves even if
export fails or times out; records still queued at expiry increment
`shutdownDropped`.

With `shutdownSignals` true (default), spectro registers one-time
`SIGTERM`/`SIGINT` handlers that flush with a 5 s bound and then
**re-raise the signal only if no other listener for that signal
remains** after spectro's handler is removed, so the process exits
with the correct status. If an application handler is present it runs
exactly once (in the original emit) and decides the outcome;
re-raising would invoke it a second time. spectro never calls
`process.exit()` itself and never swallows a signal. Registration
happens once even across duplicate `init()` calls.

### 6.9 Node `enabled` semantics

`enabled: false` (or `guard.setEnabled(false)`) on the server means: no
export, metrics not recorded, spans created but sampled out at the
processor (so `traced()` and context propagation keep working), error
force-keep overridden (consent beats force-keep, D24), drops counted as
`consentDropped`. Console logging continues — disabling telemetry export
must not blind local logs. `guard.enabled` reports the effective state.
`OTEL_SDK_DISABLED` is stronger still (§5.2): no providers at all.
Re-enabling resumes export for new telemetry; nothing queued while
disabled is sent later (queues are purged on disable, counted).

---

## 7. Browser design

### 7.1 Model: events, not spans, for page life

Following the OpenTelemetry Browser SIG direction (§0), most browser
telemetry is **events**: structured log records with an `event.name`
attribute. Spans are reserved for things with a real start and end: fetch
requests and manual `traced()` operations. There is no Zone.js and no
async-context patching; correlation is by session ID, navigation ID, and
explicit trace context where it genuinely exists.

Events are produced by spectro's own minimal instrumentations over
`sdk-trace` + `sdk-logs` (D34, Phase 0): upstream browser packages compose
with SDK 3.x but cost +12.7 KB gzip and their defaults violate §7.4
(element IDs via CSS selector, click coordinates, query keys retained,
hash-change events, localStorage session, consent-off still exporting
manual telemetry), so spectro would need scrubbing, consent, fingerprint,
and transport layers regardless.

### 7.2 Signals and defaults

| Signal | Kind | Default | Contents |
|---|---|---|---|
| Page load / navigation | event `spectro.browser.navigation` | on | route pattern or normalized path (§7.4), navigation type (initial, spa, back-forward, reload), duration to interactive where available, linked server trace context (§10.5) |
| Core Web Vitals | event `spectro.browser.web_vital` | on | metric name (LCP, INP, CLS, FCP, TTFB), value, rating (good / needs-improvement / poor per published thresholds), navigation ID, route |
| Errors | event `spectro.browser.error` | on | error name, redacted message, stack (truncated 8192 chars), fingerprint, occurrence count, route, release |
| User actions | event `spectro.browser.user_action` | on | action type (click, submit), element tag, role, input type, explicit `data-spectro-action` label if present, route. Never text, never values (§7.4) |
| Fetch | span | on | method, normalized URL (origin + path, no query), status, duration; `traceparent` propagation (§7.5) |
| Manual spans | span via `traced()` | — | application-defined |
| Logger | log records | on | as §6.3, correlated by session/navigation IDs |
| Console capture | log records | **off** | opt-in; `console.warn`/`console.error` only, redacted |
| Resource timing | event | **off** | opt-in; aggregated counts/durations by resource type, no per-resource URLs by default |

Event attribute naming uses OTel semantic conventions where they exist
(`url.path`, `http.request.method`, `http.response.status_code`,
`error.type`, `session.id`, `user.id`) and `spectro.*` names elsewhere
(`spectro.navigation.id`, `spectro.web_vital.name`,
`spectro.web_vital.value`, `spectro.web_vital.rating`,
`spectro.error.fingerprint`, `spectro.error.count`,
`spectro.action.type`, `spectro.action.label`).

Navigation detection listens to history changes (`pushState`/
`replaceState` via wrapped history methods, `popstate`) and the
Navigation API where available. Stated behaviours: **bfcache** restores
emit a navigation event with type `back-forward` and a fresh navigation
ID in the same session; **hash-only** changes emit no navigation event
(fragment is stripped from URLs anyway); **iframes** are not instrumented
— spectro runs in the top frame only, and cross-frame telemetry is the
embedding application's decision. History wrapping is removed on
disable/shutdown like every other instrumentation (§7.4).

Every browser record carries resource attributes from a fixed allowlist
(the same list the relay enforces, §8.5): `service.name`,
`service.version`, `deployment.environment.name` (when set),
`spectro.release`, `telemetry.sdk.*`, `browser.name`, `browser.version`
(major only), and `os.name` — coarse families derived from the user
agent, never the full user-agent string, never device fingerprints.

### 7.3 Session and sampling

- A session is one browser tab's lifetime. `session.id` is a random UUID
  stored in `sessionStorage` under `spectro.session.id`; a new tab is a
  new session. No cross-tab, cross-visit, or persistent identifier is
  created. If `sessionStorage` is unavailable, the ID lives in memory.
- Sampling is **session-based**: the decision is a deterministic hash of
  `session.id` against `sampling.ratio` (default **1.0**). A session is
  wholly in or wholly out for navigation, vitals, user actions, fetch
  spans, and logs — never a torn half-session.
- **Errors are force-kept** even in sampled-out sessions — but never
  when consent is off: consent beats force-keep, always (D24, §7.4).
  Force-keep is under a rate cap of 20 distinct fingerprints per session
  and 100 error events per session;
  beyond the cap, errors increment `errorsRateCapped` and are dropped.
  Force-kept errors carry session and route context but do not resurrect
  the rest of the sampled-out session. Logs and events dropped by a
  sampled-out session increment `logRecordsSampledOut`, never
  `exportDropped` (D42, §4.6).
- Rationale for the 1.0 default: spectro's mission is simplicity of
  collection for the applications it serves; silently discarding most data
  by default fails that mission. Volume is bounded by batch caps, dedupe,
  and relay rate limits (§8.5). Documentation shows the one-line change
  (`sampling: { ratio: 0.1 }`) for high-traffic public sites.

### 7.4 Privacy defaults and consent

Defaults are the privacy policy; opt-ins are explicit:

- No user ID unless the app calls `setUser({ id })` (§4.5). No
  fingerprinting of any kind: no canvas, font, hardware, or behavioural
  identifiers.
- URLs: query string and fragment are stripped before recording, always,
  including fetch span URLs and navigation paths. Path segments that look
  like opaque IDs (UUIDs, long hex/base64, pure numbers) are normalized to
  `:id` in navigation/fetch attributes unless the SvelteKit route pattern
  is known, in which case the pattern is used (§10.6).
- User actions record element tag, ARIA role, and input `type` only.
  Element text, input values, `name` attributes, and element IDs are
  **never** recorded in v1 — there is no ID allowlist. The one explicit
  mechanism is a `data-spectro-action="label"` attribute the developer
  placed for this purpose. Clicks on password fields record nothing
  beyond the route.
- Console capture and resource timing are off by default (§7.2).
- **Consent state machine (D24).** Initial state: `enabled` boolean, or
  the function form evaluated **once at init** (it exists to read a
  consent cookie at startup). Runtime changes happen only through
  `setEnabled()`, which overrides the initial value until the next
  `setEnabled()` call; the init function is never re-evaluated.
  `guard.enabled` is the current effective state.
  - **While disabled, instrumentations are not installed at all**: no
    fetch wrapper, no error/navigation/user-action listeners, no
    web-vitals observers, no network activity. One upstream-forced
    exception (D46): `web-vitals` observers cannot be unregistered,
    so after a grant-then-revoke they remain registered but **inert**
    — callbacks are consent-gated, pending values are discarded, and
    nothing is stored, emitted, or sent while consent is off.
    Registration happens at most once per instance, and **never
    before the first grant**: pre-grant, no observer exists at all.
    Nothing is collected,
    queued, or buffered — pre-consent data must not exist. API calls
    (`logger`, `traced`, `captureException`, `setUser`) are dropped and
    counted in `consentDropped`; `setUser` while disabled is dropped,
    not retained (§4.5).
  - **On grant** (`setEnabled(true)`), instrumentations install then.
    Honest consequence: navigation and web-vitals data from before the
    grant is **lost**, not backfilled — buffered performance entries
    timestamped before the grant are discarded, not reported.
  - **On revoke** (`setEnabled(false)`), listeners are removed, the
    fetch wrapper is restored/disabled (§4.8), queues are **purged**
    (purged records increment `consentDropped`), and the stored user ID
    is cleared.
  - Consent off beats error force-keep, sampling, and every other
    keep mechanism, always.
  - Respecting Do-Not-Track / Global Privacy Control is the
    application's policy decision expressed through `enabled` /
    `setEnabled()`; spectro documents the pattern and does not silently
    second-guess it.
- Redaction (§6.6) runs in the browser before queueing.

### 7.5 Fetch spans and trace propagation

Fetch instrumentation wraps `window.fetch` — stated plainly, this is
monkey-patching, and it is the sanctioned exception in §1 rule 7: trace
propagation into outgoing requests is impossible any other way. Scope is
exactly `window.fetch` plus history/navigation listeners (§7.2); no
application library is patched, no other platform API is wrapped in v1.
The wrapper is marked with a symbol, installed once (double-init and
duplicate module copies never double-wrap, §4.8), and removed on
disable/shutdown.

Coverage honesty: SvelteKit's `event.fetch` in load functions calls the
platform fetch, so it is covered **when it runs in the browser**; during
SSR it is server fetch and is not browser-instrumented (server spans
cover it). Phase 0 verified `event.fetch` routes through `window.fetch` on client
navigation in Kit 3.5.2 (and the initial-load data request does not
re-run in the browser). For each call it creates a client span, injects
`traceparent` (and `tracestate` if present) for same-origin requests and
for cross-origin URLs matching `propagateTraceHeaderCorsUrls`, and records
status or error. It never injects headers into cross-origin requests by
default (that would break CORS preflights and leak trace context to third
parties), never records request/response bodies or headers, and ignores:
spectro's own relay/export requests, `data:`/`blob:` URLs, and requests
made while consent is off (no span, no header injection — the request
itself is untouched).

The wrapper preserves `fetch` semantics exactly: same promise, same
rejection **identity** (the original error object), `Request` objects
passed through unmodified (headers are injected via a cloned request only
when propagation applies, preserving method/body/credentials/abort
signal), streaming response bodies untouched, `credentials` and other
init options forwarded verbatim. If span creation itself fails, the
original fetch still runs. Preservation is tested case by case (§12):
Request-object input, abort mid-flight, streaming body, rejection
identity, credentials modes.

### 7.6 Batching and flush lifecycle

- Separate bounded in-memory queues for spans and log records/events.
  Normal flush triggers: every 5 s, at 50 records, or at 48 KB
  **measured serialized size** (UTF-8 bytes of the actual encoded JSON,
  not an estimate), whichever comes first. Queue caps: 500 records per
  signal; overflow drops newest and increments diagnostics.
- Browser transport encoding is OTLP/HTTP **JSON** (`application/json`),
  chosen because `sendBeacon` needs a Blob with a simple content type and
  the relay must validate and stamp identity (§8.5), which requires
  decoding anyway. Direct-endpoint mode (§8.6) also uses JSON in v1 for
  one transport story.
- **Final flush budget: 56 KiB (57,344 bytes) combined** across the
  traces and logs payloads together — one shared budget under the ~64 KB
  beacon ceiling, leaving headroom for other beacons the page may send.
  Splitting algorithm: records are serialized individually and measured
  exactly; candidates are admitted in priority order — **errors first,
  then navigation/web-vitals events, then other log records, then fetch
  spans, then user actions** — until the next record would exceed the
  combined budget including envelope overhead. A single record larger
  than the whole budget is truncated (stack/attributes, §6.6 caps) and
  retried once, else dropped and counted. Records left behind are
  dropped and counted; the tab is dying and honesty beats hope.
- **Web-vitals ordering:** on `visibilitychange` to hidden / `pagehide`,
  final web-vitals values are collected first (synchronously, from the
  web-vitals callbacks), then the final flush runs — vitals are in the
  beacon, not racing it. INP/CLS values that finalize after the flush
  are sent on the next flush if the page survives, else lost; stated,
  not hidden.
- **Client markers are relay-mode only (D43).** In relay mode, fetch
  flushes carry `x-spectro-client: 1` and `sendBeacon` URLs carry
  `?spectro-beacon=1` (a beacon cannot set headers, and without the
  marker it is indistinguishable from a cross-site form post). In
  direct-endpoint mode (§8.6) **neither** marker is sent: the wire
  is plain OTLP/JSON, so collector CORS only needs to allow
  `content-type: application/json`.
- Final flush uses `navigator.sendBeacon()` with an `application/json`
  Blob per signal, within the combined budget. If `sendBeacon` returns
  `false` or is unavailable, fall back to `fetch(..., { keepalive:
  true })`. Normal flushes use `fetch` so status and `Retry-After` are
  visible. `beforeunload`/`unload` are never used.
- **Delivery semantics: at-least-once.** A retry after a lost response
  may duplicate a batch the server already processed. There are no
  idempotency keys in v1; backends and dashboards must tolerate
  duplicates. This is stated in the README, not discovered in production.
- Failed normal flushes: one retry after 2 s with the same batch, then
  drop and count. No persistent retry queue. `429` pauses normal export
  for `Retry-After` (bounded to 5 minutes); during the pause, records
  queue to caps and overflow drops are counted. A final (unload) flush
  during a pause is attempted **once** anyway — the page is dying, the
  relay may reject it, and the attempt is counted either way.
- No localStorage/IndexedDB persistence (§2.2).

### 7.7 Errors: fingerprint and dedupe

Unhandled errors (`window.onerror`), unhandled promise rejections, SvelteKit
client `handleError` (§10.4), and `captureException()` all funnel into one
pipeline. Each error is fingerprinted by a hash of error name + normalized
message (numbers, UUIDs, and URLs scrubbed) + top stack frame
(function + file, no line/column). Within a session, repeat occurrences of
a fingerprint increment a count and emit at most one event per 10 s per
fingerprint, carrying `spectro.error.count`. A render loop therefore
produces a trickle, not a flood. Stack traces are truncated to 8192 chars
and redacted (§6.6); `release` tagging (§7.2) is always attached so future
symbolication can map stacks to builds.

### 7.8 Browser diagnostics

Same `Diagnostics` shape (§4.6), including beacon counters. Browser
diagnostics are readable via `diagnostics()` for support pages and tests;
they are never auto-sent as telemetry (that would be a feedback loop).

---

## 8. Relay design

### 8.1 Why the relay exists

The browser can never hold upstream OTLP credentials: anything shipped to a
browser is public. Browser telemetry therefore goes to a relay that holds
the credentials server-side, validates and limits what it forwards, and
stamps identity the client cannot forge. This mirrors the relay contract
already proven in the spectro family (authenticated forwarding, payload
caps, gzip acceptance) without depending on any particular host
application. In v1 the relay accepts **OTLP/JSON only** and rejects
protobuf with `415` (D23): validation, redaction, and identity stamping
require decoding, and there is no pass-through or unsafe opt-in.

### 8.2 Default SvelteKit path: intercepted by `handle`

In a SvelteKit app there is **no relay route file**. spectro's server
`handle` (§10.3) intercepts requests whose path is exactly
`{relayPath}/v1/traces` or `{relayPath}/v1/logs` (default relayPath
`/__spectro`) and handles them as relay requests; all other requests pass
through normal handling. `relayPath` is configurable in server config and
must match the browser client's `relayPath`; mismatch fails visibly in
development (client export failures in diagnostics, 404s in server logs),
never silently.

Browser metrics are not relayed in v1 (§2.2): `POST {relayPath}/v1/metrics`
returns `404`.

### 8.3 Standalone relay handler

```ts
// @auricvex/spectro/relay
export interface RelayLimits {
  maxWireBytes?: number;          // default 262144 (256 KiB), pre-decompression
  maxDecompressedBytes?: number;  // default 1048576 (1 MiB)
  maxRecordsPerRequest?: number;  // default 1000 spans or log records
  preAuthPerIpPerMinute?: number; // default 120
  perSubjectPerMinute?: number;   // default 60
  perIpPerMinute?: number;        // default 300 (post-auth stage)
  authTimeoutMs?: number;         // default 2000
  upstreamTimeoutMs?: number;     // default 10000
}

export interface RelayOptions {
  /** Upstream OTLP/HTTP base URL. Default: OTEL_EXPORTER_OTLP_ENDPOINT. */
  upstreamEndpoint?: string;
  /** Upstream headers (credentials). Default: OTEL_EXPORTER_OTLP_HEADERS.
      Server-side only; never accepted from the client. */
  upstreamHeaders?: Record<string, string>;
  /** Identity stamped onto forwarded telemetry. */
  serviceName: string;
  environment?: string;
  release?: string;
  /** Auth callback (§8.4). Required unless allowAnonymous is true.
      If both are set, auth wins and anonymous is ignored (warned). */
  auth?: (request: Request) => Promise<boolean | { subjectId?: string }>;
  allowAnonymous?: boolean;          // default false — fail closed
  /** Exact trusted origin, e.g. 'https://example.com'. Required for
      the standalone handler; the SvelteKit integration supplies
      event.url.origin (§8.4). Same-origin only in v1 (D28). */
  trustedOrigin: string;
  /** Trusted client-address source. The relay NEVER parses
      X-Forwarded-For itself (§8.4). Default: () => null. */
  getClientAddress?: (request: Request) => string | null;
  limits?: RelayLimits;
}

export interface RelayHandler {
  (request: Request): Promise<Response>;
  diagnostics(): Diagnostics;   // relay counters (§4.6)
}

export function createRelayHandler(options: RelayOptions): RelayHandler;
```

A missing upstream endpoint — neither `upstreamEndpoint` nor
`OTEL_EXPORTER_OTLP_ENDPOINT` set — **throws at handler creation**
(D45), like every other invalid configuration (§4.6/D20): a relay
with nowhere to forward is a programmer error, discovered at
startup, not a per-request `502` discovered in production.

The handler uses only fetch-standard APIs (`Request`, `Response`, `fetch`,
`Headers`, Web Crypto for hashing) so it mounts in SvelteKit `+server.ts`
routes, generic Node servers via an adapter shim, and — unverified in v1 —
edge runtimes. The SvelteKit `handle` interception (§8.2) is this same
handler with options sourced from `init({ sveltekit: {...} })` (§10.3),
`trustedOrigin` from `event.url.origin`, and `getClientAddress` from
SvelteKit's `event.getClientAddress()`.

### 8.4 Request pipeline: order of operations

Fail closed: with neither `auth` nor `allowAnonymous: true` configured,
every relay request is rejected `403` and a one-time server warning is
logged. Anonymous mode is an explicit, greppable opt-in for public sites;
it is never the default. If both `auth` and `allowAnonymous` are set,
**auth wins** and anonymous is ignored (one-time warning) — a config
mistake must not silently open the relay.

Every relay request passes these stages **in this order**; the first
failure decides the response (§8.5 decision table) and upstream receives
nothing:

1. **Method/path:** `POST` only (`405`); path must be a known signal
   path (`404`; `v1/metrics` is `404` in v1).
2. **Cheap pre-auth per-IP limit:** token bucket keyed by client address
   (below), default 120/min. This runs before auth so credential-
   stuffing floods cost almost nothing. Over limit → `429`.
3. **Origin validation (the CSRF control):** the `Origin` header is
   **required** and must exactly match the trusted origin (scheme +
   host + port). Missing or mismatched → `403`. This applies in cookie-
   auth mode and anonymous mode alike. The relay is same-origin only in
   v1 (D28); there is no CORS allowlist. A cross-site form post, beacon,
   or fetch cannot forge a matching `Origin`, and a cross-site fetch
   with `application/json` triggers a preflight the relay never answers
   with CORS headers.
4. **Content checks:** `Content-Type` must be `application/json`;
   `application/x-protobuf` and everything else → `415` (D23).
   `Content-Encoding` must be absent/identity or `gzip`; else `415`.
   The `x-spectro-client: 1` header is required on fetch flushes as
   defence-in-depth and client identification — it is **not** the CSRF
   control and the spec does not claim otherwise. `sendBeacon` flushes
   cannot set custom headers and are exempt from this header only;
   they are recognised by the `?spectro-beacon=1` query marker the
   client adds to the beacon URL (or `sec-fetch-mode: no-cors`), and
   they remain fully subject to origin validation (stage 3), auth,
   caps, and rate limits, which is where the protection actually
   lives. Both markers exist only in relay mode (D43); a
   direct-endpoint client sends neither (§8.6).
5. **Auth:** if `auth` is configured it is awaited with the raw
   `Request` (cookies/headers intact), bounded by `authTimeoutMs`
   (default **2000 ms**). `false` → `401`. Timeout → `503`. Throw →
   `500`. `{ subjectId }` stamps `spectro.relay.subject_id` (§8.5).
   spectro never derives identity from cookies itself.
6. **Post-auth rate limits:** per-subject bucket (auth `subjectId`, or
   client address in anonymous mode), default 60/min, plus per-IP
   300/min. `session.id` from the payload may be used only as a
   **secondary, untrusted** key inside the subject/IP bucket — a client
   can rotate session IDs, so it never replaces the primary key.
   Over limit → `429` with `Retry-After`. Auth failures never consume
   post-auth quota, so unauthenticated floods cannot burn a legitimate
   subject's budget.
7. **Streaming wire cap:** the body is read as a stream and aborted the
   moment it exceeds `maxWireBytes` (default 256 KiB) → `413`. The cap
   applies before decompression and before any parsing.
8. **Decompression cap:** gzip bodies decompress as a stream, aborted
   past `maxDecompressedBytes` (default 1 MiB, zip-bomb protection)
   → `413`.
9. **Parse, schema-validate, canonicalize** (§8.5). Invalid → `400`.
10. **Forward** the re-encoded canonical JSON upstream (§8.5).

**Trusted client address.** Rate limiting is only as honest as its key.
The relay never trusts `X-Forwarded-For` or similar headers by default —
they are client-spoofable. The address comes only from
`getClientAddress`, which the host wires to a source it trusts:
SvelteKit's `event.getClientAddress()` (which itself is configured per
adapter), or, behind a known proxy/Vercel deployment, a host function
that reads the platform-provided header **only** because the platform
guarantees it strips client-supplied values. If no address is available,
all such requests share one `unknown` bucket at the pre-auth limit —
degraded, visible in diagnostics, never silently unlimited. Docs must
show the proxy/Vercel wiring explicitly and warn against trusting
forwarded headers on a directly exposed server.

Rate-limit state is per-process in v1 (multi-instance deployments get
per-instance limits, documented) and LRU-bounded so the limiter cannot be
memory-DoSed.

### 8.5 Canonicalization, stamping, forwarding

The relay **never forwards the original body**. It parses, validates,
strips, redacts, stamps, and re-encodes canonical JSON. Anything the
client sent that is not explicitly allowed does not reach upstream.

**Schema validation** (OTLP/JSON traces/logs shape) with hard caps;
violations → `400` unless noted:

| Dimension | Cap |
|---|---|
| JSON nesting depth | 32 |
| ResourceSpans / ResourceLogs entries | 16 |
| Scope entries per resource | 64 |
| Spans / log records total | `maxRecordsPerRequest` (default 1000) → `413` |
| Attributes per span/log/event/link | 128 |
| Attribute key length | 256 chars |
| Name length (span/event/severity/event-name) | 8192 chars (truncated, counted) (D44) |
| Attribute string / log body / status message length | 4096 chars (truncated, counted) (D44) |
| Events per span / links per span | 128 / 128 |
| Total attributes per request | 20000 |

String caps are split by kind (D44): names (span, span-event,
severity text, event name) cap at 8192 chars; attribute string
values, log bodies, and status messages cap at 4096 chars, matching
the client-side free-text cap (§6.6) so legitimate browser telemetry
is never truncated by the relay that the client would not already
have truncated itself. Truncation is counted in `valuesTruncated`.

Unknown fields are dropped, not forwarded. Wrong types (e.g. `traceId`
not hex of the right length, timestamps not numeric strings) → `400`.
Duplicate keys inside one OTLP attribute list → `400`
(`duplicate_attribute_keys`) after identity stripping: ambiguity about
which value wins is rejected, never resolved by guessing. (Duplicate
keys in raw JSON objects follow `JSON.parse` last-wins before validation;
that is the only last-wins in the pipeline and it is stated here.)

**Resource attributes: allowlist, not overwrite.** Only these keys may
pass, and identity keys are always replaced with relay-configured values:
`service.name`, `service.version`, `deployment.environment.name`,
`spectro.release`, `telemetry.sdk.name`, `telemetry.sdk.version`,
`telemetry.sdk.language`, `browser.name`, `browser.version`, `os.name`.
Everything else — client-forged service identity, host/container/cloud
attributes, arbitrary keys — is stripped. Scope name/version are replaced
with spectro's own.

**Identity stripping at every level** (resource, scope, span, log record,
span event, span link): `user.id`, `spectro.relay.subject_id`, and every
`service.*` key supplied by the client are removed. The relay then stamps
`spectro.relay.subject_id` from auth (when present) as a resource
attribute. `session.id` is kept only if it is a well-formed UUID,
wherever it appears; malformed values are dropped. Client-supplied
`user.id` is never trusted — impersonation through telemetry ends here.

**Redaction re-applied server-side** with the full §6.6 rule set over
span/log attributes, log bodies, span events, link attributes, status
messages, and nested `AnyValue` structures, recursively with the same
caps. The relay trusts nothing the client redacted.

**Forwarding:** `POST {upstream}/v1/traces|logs` with upstream headers
from server env/config and `content-type: application/json`. Client
`Authorization` and `Cookie` headers are **never** forwarded. Timeout
`upstreamTimeoutMs` (default 10 s) via `AbortController`.

**Caps rationale:**

| Cap | Default | Why |
|---|---|---|
| Final-flush beacon budget (client) | 56 KiB combined | Under the ~64 KB beacon ceiling with headroom (§7.6) |
| Normal batch (client) | 48 KB / 50 records | Flush early, keep relay requests small |
| Wire cap (relay) | 256 KiB | ~4× the largest legitimate beacon; stops upload abuse pre-parse |
| Decompressed cap (relay) | 1 MiB | Family relay contract; zip-bomb bound |
| Records per request (relay) | 1000 | Bounds canonicalization CPU per request |

**Decision table** — every terminal outcome, its status, and the counter
it increments (exactly one of `relayRejected`/`relayRateLimited` per
rejected request; `relayRequests` increments for every request reaching
stage 1):

| Condition | Status | Counter |
|---|---|---|
| Non-POST method | 405 | relayRejected |
| Unknown signal path (incl. metrics) | 404 | relayRejected |
| Pre-auth per-IP limit | 429 + Retry-After | relayRateLimited |
| Missing/mismatched Origin | 403 | relayRejected |
| Non-JSON content type (incl. protobuf) | 415 | relayRejected |
| Unsupported content encoding | 415 | relayRejected |
| Missing `x-spectro-client` (fetch flush) | 400 | relayRejected |
| No auth configured and not anonymous | 403 | relayRejected |
| Auth returns false | 401 | relayRejected |
| Auth timeout (2 s) | 503 | relayRejected |
| Auth throws | 500 | relayRejected |
| Post-auth rate limit | 429 + Retry-After | relayRateLimited |
| Wire cap exceeded | 413 | relayRejected |
| Decompressed cap exceeded | 413 | relayRejected |
| Schema violation / duplicate attribute keys | 400 | relayRejected |
| Record cap exceeded | 413 | relayRejected |
| Upstream 2xx | 202 | — |
| Upstream 2xx with partial success | 202 | relayUpstreamRejectedRecords += rejected count |
| Upstream 429 | 429 + Retry-After passed through | relayRateLimited |
| Upstream other 4xx | 502 | relayRejected |
| Upstream 5xx / timeout / network error | 502 | relayRejected |
| `OTEL_SDK_DISABLED` | 503 | relayRejected |

**Partial success:** an upstream 2xx carrying OTLP `partialSuccess` with
a rejected-record count still returns `202` to the client (the client
cannot fix upstream rejection), and the count is added to
`relayUpstreamRejectedRecords` so the loss is visible server-side.
Response bodies are empty or minimal JSON `{ "error": "<code>" }`;
upstream bodies/headers are never reflected. Relay access logs must not
include payload bodies.

### 8.6 Generic browser client mode (non-SvelteKit)

With `endpoint` set instead of `relayPath`, the browser client posts OTLP
JSON directly to `{endpoint}/v1/traces|logs` with **no credential
headers** — v1 browser config has no credential fields (§5.4) — and
with **neither relay marker**: no `x-spectro-client` header and no
`?spectro-beacon=1` query parameter on beacon flushes (D43). Direct
mode is plain OTLP/JSON on the wire. This mode
is for same-origin proxies that inject credentials server-side, or
collectors with their own ingress controls. Cross-origin use requires
the collector's CORS configuration (allow the site origin, `POST`,
`content-type: application/json`); that CORS setup is the operator's,
outside relay scope (D28). Documentation must state plainly that a
long-lived token placed in browser code by hand is public credential
disclosure, and that the relay (§8.2) is the recommended default.

Generic token/DPoP providers are **deferred to v0.2** (D27): they add
per-request async credential plumbing to every export path, and v1's
simplicity budget is spent on the relay path that needs no client
credential at all. When they land, they will mirror the family relay
client contract (fresh proof per request, shared timeout, no silent
downgrade).

### 8.7 Protocol compatibility notes

- Wire format is standard OTLP/HTTP JSON from browser to relay, and
  standard OTLP/HTTP from relay/server to any backend or collector.
- Caps are aligned with the family relay contract: 1 MiB decompressed
  ceiling, gzip accepted inbound, auth rejected before post-auth
  rate-limit accounting.
- `traceparent`/`tracestate` propagation follows W3C Trace Context.
  Baggage is dropped, never forwarded (§6.6).

---

## 9. Shared core and cross-runtime rules

The root entry (`@auricvex/spectro`) contains only runtime-agnostic code:
types (§4.1), redaction (§6.6), sampling-rule matching (§6.5), attribute
cleaning/caps, URL normalization (§7.4), error fingerprinting (§7.7), and
diagnostics counter definitions. It has no side effects on import and no
Node or DOM references; a test imports it in both environments (§12).

Cross-runtime invariants, tested on both sides:

- Universal `traced()`/`logger` from the root entry dispatch to the
  active instance in both environments (§4.9); the root entry imports no
  Node or DOM APIs, proven by importing it in both test environments.

- Identical redaction results for identical inputs in Node and browser.
- Identical attribute caps and truncation markers.
- Identical diagnostics shape (§4.6); runtime-irrelevant counters are 0,
  never absent.
- `init()` idempotency and no-op-before-init helper behaviour (§4).
- Telemetry code paths never throw into application code after init
  (§1 rule 4); internal failures increment counters.

Versioning of the wire-visible names (`spectro.*` events/attributes,
metric names in §6.4) follows semver (§14.3): renaming or removing one is a
major change.

---

## 10. SvelteKit integration

### 10.1 Principles

- SvelteKit already emits first-party spans for `handle`, `load`, form
  actions, and remote functions (§0). spectro **must not duplicate** them.
  spectro owns the providers/processors those spans flow through, adds RED
  metrics and error handling around them, and joins browser telemetry to
  the same traces.
- Three files, explicit wiring, no Vite plugin (§2.2).
- The integration works with SvelteKit's native tracing enabled (default
  assumption) and degrades correctly with it disabled (§10.3).

### 10.2 Three-file wiring (exact sketches)

```ts
// src/instrumentation.server.ts
import { init } from '@auricvex/spectro/node';

init({
  serviceName: 'example-service',
  // endpoint + credentials come from OTEL_EXPORTER_OTLP_* env vars.
  sveltekit: {
    // Relay auth: validate the app session. Omit + allowAnonymousRelay
    // unset => relay fail-closed (§8.4).
    relayAuth: async (request) => {
      const session = await getSession(request); // app code
      return session ? { subjectId: session.userId } : false;
    },
  },
});
```

```ts
// src/hooks.server.ts
import { handle, handleError } from '@auricvex/spectro/sveltekit';

export { handle, handleError };
```

Composing with application hooks uses SvelteKit's `sequence`, spectro
first so relay interception and metrics wrap everything:

```ts
import { sequence } from '@sveltejs/kit/hooks';
import { handle as spectroHandle, handleError } from '@auricvex/spectro/sveltekit';

export const handle = sequence(spectroHandle, appHandle);
export { handleError };
```

```ts
// src/hooks.client.ts
import { init, handleError } from '@auricvex/spectro/sveltekit/client';

init({ serviceName: 'example-service' }); // relay defaults to /__spectro
export { handleError };
```

That is the complete integration. Native tracing must also be enabled in
app config — verified syntax per major (Phase 0, D37): Kit 3 has no
`svelte.config.js`; in `vite.config.js`,
`sveltekit({ adapter: adapter(), tracing: { server: true } })`, and
`src/instrumentation.server.ts` is auto-detected by adapter-node. Kit 2:
`svelte.config.js` with
`kit.experimental.{tracing,instrumentation}.server = true`. The README
shows both.

### 10.3 Server `handle`

For each request, in order:

1. **Relay interception:** if the path matches `{relayPath}/v1/traces` or
   `{relayPath}/v1/logs`, delegate to the relay handler (§8) and return
   its response. Relay requests produce no RED metrics and no request span
   enrichment (they are telemetry, not application traffic), but are
   counted in relay diagnostics. All relay options come from
   `init({ sveltekit: {...} })` (§4.3) — the single config path (D25);
   there is no handle factory in v1. The standalone handler takes a
   fixed `trustedOrigin`; the SvelteKit path must derive it per
   request from `event.url.origin`, so Phase 3 caches one relay
   handler **per origin** (preserving rate-limiter and diagnostics
   state across requests to the same origin) rather than creating a
   handler per request (D47). That cache is Phase 3 work; the
   standalone handler shipped in Phase 2 has no such need.
   - **Base path (Phase 0 verified):** `event.url.pathname` **includes**
     the base (`/base/__spectro/v1/logs`); only `event.route.id` is
     base-stripped, and Kit 3 removed the `base` export from
     `$app/paths`. Spectro therefore takes `sveltekit.basePath` from
     config, strips it from `url.pathname` before relay matching, and
     the browser client's `relayPath` includes the base. Without
     `basePath` configured under a base deployment, relay interception
     misses and the app route runs — README shows the wiring explicitly
     and init warns when the first request path suggests a base mismatch.
   - **Route shadowing:** interception wins over application routes. An
     app route that would match `{relayPath}/...` is unreachable; the
     reserved prefix is documented, and choosing a colliding
     `relayPath` is a config error the docs warn against. Relay paths
     are matched exactly (no trailing-slash variants).
   - **Hook ordering:** spectro's handle runs first in `sequence`, so
     relay requests **bypass application hooks** (auth hooks, i18n,
     etc.). That is deliberate — telemetry must not depend on app hook
     health — and it means `sveltekit.relayAuth` is the one and only
     auth point for relay traffic. Apps must not assume their session
     hook ran before relay auth; `relayAuth` receives the raw request
     and validates the session itself.
2. **Active-request gauge** increment (§6.4), decremented in `finally`.
3. **Resolve** the request inside the active trace context. With native
   tracing on (default, `sveltekit.nativeTracing: true`), spectro creates
   **no span of its own**. Root-span enrichment uses
   `event.tracing.root` (Phase 0 verified: the active span in a sequenced
   handle is the sequenced child, not root; enrichment attributes appear
   on the exported root span). Relay requests still get native root +
   sequenced spans from Kit before `handle` runs; spectro's sampler/
   processor drops spans whose `http.route` starts with the relay prefix
   so telemetry traffic never exports as application traces. With `nativeTracing: false`, spectro creates one server
   span per request named `{method} {routePattern}` (or `{method}
   unmatched`), honouring incoming `traceparent`.
4. **RED metrics** on completion: duration histogram + status attributes
   (§6.4), keyed by `event.route.id` pattern, never concrete path.
5. **Trace-context injection** for HTML responses (§10.5).

Errors thrown by downstream handlers are recorded (exception on the active
span when present, error log record always) and **rethrown unchanged**;
spectro never converts application errors into its own responses.

There is exactly one configuration path: `init({ sveltekit: {...} })`
in `instrumentation.server.ts`. A handle factory was considered and
removed for v1 (D25) — two ways to configure the same thing is how
options silently diverge.

### 10.4 `handleError` on both sides

Server `handleError` records the exception (span exception + error log with
route pattern and status), and returns an error object carrying the trace
ID as the user-facing error ID. Phase 0 verified the trace ID is
reachable via both the active span and `event.tracing.root` (Kit 3.5.2
and 2.70.4); with tracing off it falls back to a generated correlation ID
in the same `errorId` field, present in the error log record. Input
shape differs per major — Kit 3 `{ kind, error, event }`, Kit 2
`{ error, event, status, message }` — spectro destructures tolerantly
on both sides.

```ts
{ message: 'Internal Error', errorId: '<trace-id>' }
```

The message is deliberately generic: internal error messages, stack traces,
and SQL/connection details never reach the client through spectro. Apps
augment SvelteKit's `App.Error` interface with `errorId: string` (README
shows the declaration). Expected errors (SvelteKit `error()` with 4xx
status) are recorded at `warn` level without exception stack noise;
unexpected errors at `error` level with fingerprint (§7.7 rules applied
server-side too).

Client `handleError` captures the error through the browser pipeline
(§7.7), deduped against the global handlers so one throw is one event, and
returns the same generic shape with the current trace/session correlation
ID as `errorId` when available.

### 10.5 Joining browser and server traces

Goal: one trace story from page load through fetch calls into server spans,
without lying about causality.

- On HTML responses, the server `handle` injects the root span context
  into the page as `<meta name="spectro-traceparent" content="...">` via
  `transformPageChunk`, only when the root span is sampled. The value is a
  standard W3C `traceparent`; it contains no user data. Phase 0 verified
  both halves: `transformPageChunk` injection lands exactly once on
  home/action/500/404/streamed responses (shell chunk, TTFB unaffected,
  composes with app transforms in reverse order; guard with an injected
  flag anyway), and the sampled flag is knowable at handle time via
  `event.tracing.root.spanContext().traceFlags` — inject iff sampled,
  omit when unsampled or tracing off. Sub-requests (server `event.fetch`)
  run the handle chain again; injection no-ops on non-HTML responses.
- The browser client reads and removes that meta element at init. The
  initial navigation event **links** to the server span context (span link
  / `spectro.linked_trace_id` attribute on the event) — it is not made a
  child, because the server span ends before the client finishes loading;
  parentage would misrepresent duration and causality.
- Subsequent same-origin fetch calls create client spans (§7.5) whose
  `traceparent` makes the resulting server spans true children. That is
  the real distributed trace.
- If native tracing is off and spectro creates the server span (§10.3),
  the same injection uses spectro's span context.
- CSP note for docs: meta injection needs no inline script and is
  compatible with strict CSP.

### 10.6 Optional navigation helper (route IDs)

Browser navigation detection works without app wiring (§7.2), using
normalized paths. For exact SvelteKit route patterns, an optional helper
is called once in the root layout:

```svelte
<script>
  import { beforeNavigate, afterNavigate } from '$app/navigation';
  import { spectroNavigation } from '@auricvex/spectro/sveltekit/client';

  spectroNavigation(beforeNavigate, afterNavigate);
</script>
```

The helper receives the navigation functions as arguments rather than
importing `$app/navigation` itself (library code must not depend on app
aliases). When wired, navigation events and fetch-span route attributes use
`to.route.id` patterns; when not wired, normalized paths are used. Both
modes are tested; neither is required for correctness.

Universal `load` functions use `traced()` from the **root** entry
(§4.9), which dispatches to the active instance in whichever environment
the load runs — a real span during SSR and a real span on client
navigation, from one import. There is no per-runtime no-op behaviour to
document or trip over.

### 10.7 Version support policy

- Primary target: current SvelteKit 3.x with `adapter-node`, and
  Vercel Node-function deployments where `instrumentation.server.ts` is
  supported by the adapter.
- Phase 0 verified every conditional on Kit 3.5.2 + adapter-node 6.0.7
  (and 2.70.4 runtime for the 2.x line), real Chromium, fake upstream:
  config syntax per major (§10.2), root-span enrichment via
  `event.tracing.root`, sampled-flag knowledge, `transformPageChunk`
  exactly-once incl. streamed/500/404, `handleError` trace ID both
  sides, `hooks.client.ts` evaluated pre-hydration catching first-load
  errors (three-file promise holds), `http.route` at sampler time
  (except sequenced-handle spans), processor redaction of native spans,
  `event.fetch` through `window.fetch`, base-path semantics (§10.3,
  spec assumption corrected). Full evidence: Phase 0 spike report.
- Peer range from evidence: `@sveltejs/kit` `^2.70.0 || ^3.0.0`
  (2.31.0 types show the same shapes but was not runtime-verified;
  widening to `^2.31.0` requires a CI run on 2.31.x first).
- The `@sveltejs/kit` optional peer range is set only from verified
  versions. Unsupported versions fail at install (peer range) rather than
  misbehaving at runtime.
- `adapter-static` has no server: browser entry + generic endpoint/relay
  hosted elsewhere is the documented path; the `/sveltekit` server entry
  is simply unused.

---

## 11. Phase 0 spike — COMPLETE 2026-12-11

Phase 0 ran on the dev VM (Node v24.24.0, pnpm 12.29.0) in three parallel
workstreams: browser upstream vs hand-composed, SvelteKit sample
conditionals, processor/sampler mechanics. All exit criteria (§11.2) met:
decision records D34–D40 in §15, bundle budget confirmed from
measurements, SvelteKit syntax/APIs verified, contradicted sections
amended in the same change. Scratch code was retained in a throwaway spike project (132 MB,
never merged). Unproven items carried to Phase 3 test matrix: Firefox/WebKit,
real tab-close final flush (navigate-away proven; headless
`page.close()` lost the flush), bfcache. Questions as originally posed:

### 11.1 Spike questions

1. Do `@opentelemetry/browser-sdk` / `browser-instrumentation` (current
   published versions) install and run alongside `@opentelemetry/api`
   1.10.0 and SDK 3.x packages without peer conflicts, duplicate API
   instances, or runtime errors — in Vite (dev + build) and in a real
   browser via Playwright?
2. Which browser signals (§7.2) do the upstream instrumentations cover
   with acceptable attribute quality, and which need spectro's own minimal
   implementation regardless?
3. What is the real gzipped bundle size of (a) upstream browser packages,
   (b) a hand-composed `sdk-trace` + `sdk-logs` + own instrumentations
   build, each with spectro's default signal set?
4. SvelteKit verification items in §10.7, on a fresh sample app with the
   current SvelteKit version and `adapter-node`.
5. Does OTLP/JSON export from the browser packages (if used) allow the
   batch caps, beacon transport, and header control §7.6 requires, or is a
   spectro transport layer needed in front of the processors?
6. Every conditional in the §10.7 table, answered with running code on
   the sample app: root-span access, sampled-flag knowledge,
   `transformPageChunk`, `handleError` trace ID, `hooks.client.ts`
   ordering, route attribute at sampler time, processor-level redaction
   interception, `event.fetch` coverage, base-path URL semantics.

### 11.2 Spike method and exit criteria

Throwaway code on the dev VM, in a scratch project, never merged. Exit
criteria — all must hold before Phase 1 starts:

- A written decision record (format §11.3) choosing upstream browser
  packages vs own instrumentations, with measured bundle sizes for both
  options actually built, not estimated.
- Browser entry bundle budget (§3.3) set from measurements.
- SvelteKit config syntax and APIs (§10.7) verified on a running sample
  app; peer range proposed from evidence.
- Any spec section contradicted by spike findings is amended in the same
  change that records the decision. The spec never silently diverges from
  verified reality.

### 11.3 Decision record format

Appended to §15 as dated entries: question, options built/tested, measured
evidence (versions, sizes, test outcomes), decision, consequences. "It
installed" is not evidence; "sample app emitted navigation + vitals +
fetch span to a fake upstream in Chromium/Firefox/WebKit, bundle N KB
gzip" is.

### 11.4 Fallback

If upstream browser packages do not compose with SDK 3.x, spectro composes
`@opentelemetry/sdk-trace` + `@opentelemetry/sdk-logs` directly in the
browser and implements minimal own instrumentations for navigation, web
vitals (via `web-vitals` or PerformanceObserver), errors, user actions,
and fetch. **The server is never downgraded to SDK 2.x** to accommodate
the browser. The public API and behaviour contract (§7) are unchanged
either way; only the implementation behind it differs.

---

## 12. Testing matrix

### 12.1 Layers

| Layer | Tooling | Covers |
|---|---|---|
| Unit | Vitest | Redaction (keys, values, recursion, caps, circular), sampling rules + ratio determinism, URL normalization, fingerprinting, config validation, diagnostics counters, relay auth/caps/rate-limit/stamping logic with fake `Request`s, batching/flush logic with fake timers. |
| Integration (Node) | Vitest + fake OTLP upstream (local HTTP server capturing OTLP JSON/protobuf) | `init()` → spans/logs/metrics arrive decoded and redacted; no-endpoint mode sends nothing and prints the line; shutdown flush; signal handling re-raises; escape-hatch telemetry still redacted; duplicate init registers one provider. |
| Integration (browser) | Vitest browser mode or Playwright component tests | Consent-off silence (zero network), session sampling determinism, dedupe/rate caps, fetch wrapper preserves semantics and propagation rules, beacon fallback paths with mocked `sendBeacon`. |
| E2E sample app | Playwright (Chromium, Firefox, WebKit) + sample SvelteKit app in `examples/sveltekit` + fake upstream | Full path browser → relay → upstream for traces and logs; SSR trace link present; fetch span parents server span; redaction of a token placed in a URL and in a log attribute; consent-off sends nothing; pagehide flush delivers; user-action event contains no text/value; error dedupe under a render loop; RED metrics keyed by route pattern with concrete IDs absent. |
| Package | `publint`, types checker, bundle fixture (§3.3) | Exports map correct, types resolve per subpath, browser bundle has no Node builtins and is within budget, root entry imports in Node and browser, published tarball contains exactly `dist` + README + LICENSE, clean-consumer install on Node 22.15.0 exactly (the floor) and on current LTS, TypeScript consumer compatibility at TS 5.0 and current TS. |
| Node sample | `examples/node` smoke in CI | Generic Node init + `traced` + logger against fake upstream. |

### 12.2 Non-negotiable test cases

These encode the contract; deleting or weakening one requires a decision
record (§15). Each is introduced in the phase that builds the feature
(§13) — a promise is tested when it is made, not at release time.

1. No endpoint configured → zero network requests, exact console-only line.
2. Secret in span attribute, log attribute, log message, URL query
   (absolute, relative, and embedded in free text), email address, and
   browser event → `[REDACTED]`/stripped in every exported record and in
   console output; `session.id` preserved, `api-key`/`x-api-key`/
   `authToken` redacted.
3. Consent off → zero browser network requests, instrumentations not
   installed, drops counted; consent toggle on→off purges queues and
   clears user; off→on installs instrumentations and does not backfill;
   `setUser` while disabled is dropped, not retained; error force-keep
   never overrides consent.
4. Relay: unauthenticated → 401/403 with upstream receiving nothing;
   anonymous only when explicitly enabled; auth+anonymous → auth wins;
   protobuf → 415; oversized wire body → 413 upstream untouched; gzip
   zip-bomb over 1 MiB decompressed → 413; forged `service.name`/
   `user.id`/`service.*` stripped at every level; resource attributes
   outside the allowlist stripped; duplicate attribute keys → 400;
   client `Authorization`/`Cookie` never forwarded; rate limit → 429 +
   `Retry-After`; auth timeout → 503; upstream partial success → 202
   with `relayUpstreamRejectedRecords` incremented; canonical re-encode
   (original body never forwarded byte-for-byte).
5. Relay origin/CSRF: cross-site form post, cross-site beacon, and
   cross-site fetch against a cookie-auth relay are all rejected on
   Origin; missing Origin rejected; spoofed `X-Forwarded-For` does not
   change the rate-limit key; trusted `getClientAddress` does.
6. SvelteKit native spans are not duplicated: one root span per request.
   Relay interception under a configured base path works; app route
   shadowing behaviour matches §10.3.
7. Metric attributes never contain concrete path IDs; methods and
   `error.type` normalized; streaming response duration measured to
   body completion; client abort records `error.type = "aborted"` and
   decrements active requests exactly once.
8. `traced()` rethrows the original error; fetch wrapper preserves
   rejection identity, Request objects, abort, streaming bodies, and
   credentials modes. Universal `traced()` from the root entry produces
   a span in SSR and in the browser.
9. Exporter down → app requests still succeed, failures counted, shutdown
   resolves within bound; shutdown timeout drops counted.
10. Browser bundle within budget, no Node builtins.
11. Duplicate `init()` identical config → one provider set, `initIgnored`
    increments; differing serviceName/endpoint → throws; init after
    shutdown → throws; HMR-style module reload → still one instance, no
    double fetch wrap; `/testing` reset permits fresh init.
12. Final flush: combined traces+logs beacon within 56 KiB measured
    bytes, errors admitted before user actions, web-vitals final values
    included; bfcache restore emits back-forward navigation; hash-only
    change emits nothing.
13. Clean consumer on Node 22.15.0 exactly installs and runs; package
    tarball contents match the `files` allowlist.

### 12.3 Traceability: promise → test → phase gate

| Promise (spec) | Named test | Gate |
|---|---|---|
| No endpoint = console-only, said out loud (§6.7) | `node/no-endpoint-console-only` | Phase 1 |
| Redaction before export, email default, tokenized keys (§6.6) | `core/redaction-matrix`, `node/redaction-export` | Phase 1 |
| Sampling honesty + precedence (§6.5) | `node/sampling-rules`, `node/error-log-precedence` | Phase 1 |
| Lifecycle: duplicate/differing init, shutdown, HMR (§4.8) | `node/lifecycle`, `browser/lifecycle-hmr` | Phase 1 / 2 |
| Universal `traced()` both environments (§4.9) | `sveltekit/universal-traced` | Phase 3 |
| Consent machine: install/remove, purge, no backfill (§7.4) | `browser/consent-toggle-purge` | Phase 2 |
| Final-flush budget/priority/vitals ordering (§7.6) | `browser/final-flush-budget` | Phase 2 |
| Fetch preservation + propagation rules (§7.5) | `browser/fetch-preservation` | Phase 2 |
| bfcache / hash / iframe behaviour (§7.2) | `browser/navigation-lifecycle` | Phase 2 |
| Relay JSON-only, canonicalization, allowlist (§8.5) | `relay/canonicalization-adversarial` | Phase 2 |
| Relay staged limits, auth timeout, decision table (§8.4–8.5) | `relay/decision-table` | Phase 2 |
| Origin/CSRF + IP-spoofing resistance (§8.4) | `relay/origin-csrf`, `relay/client-address` | Phase 2 |
| Native spans not duplicated; base path; shadowing (§10.3) | `sveltekit/native-spans`, `sveltekit/base-path` | Phase 3 |
| RED cardinality, streaming/abort semantics (§6.4) | `sveltekit/red-metrics-streaming` | Phase 3 |
| Browser→relay→upstream, SSR link, pagehide flush (§10.5) | `e2e/full-path` (3 browsers) | Phase 3 |
| Bundle budget, no Node builtins (§3.3) | `package/bundle-gate` | Phase 2, every PR |
| Node 22.15.0 floor, tarball contents, TS compat (§14) | `package/clean-consumer` | Phase 4 |
| README three-file setup verbatim (§10.2) | `e2e/readme-setup` | Phase 4 |

### 12.4 Definition of done (every phase)

Format → lint (fix, never disable rules to hide errors) → typecheck →
unit/integration tests → behaviour verified against the fake upstream or
sample app as applicable. "It compiles" is not done. Local verification is
the gate before pushing; CI is checked after each batch and a red CI stops
the next batch.

---

## 13. Build phases and gates

Work runs on the dev VM. Parallel work uses isolated git worktrees, batched
into reviewable commits; a separate review pass checks each batch before
merge; merged worktrees and branches are cleaned up immediately. Local
verification (§12.4) gates every push; CI green gates each phase.

| Phase | Deliverable | Gate |
|---|---|---|
| **0 — Spike** | Decision record (§11.3), bundle budget, verified SvelteKit facts, spec amendments. No production code. | Exit criteria §11.2 all met. |
| **1 — Core + Node** | Root core (redaction, sampling, types, universal `traced`), `/node` init/guard/logger, diagnostics, lifecycle, `/testing` harness, `examples/node`. | Unit + Node integration suites green; non-negotiable cases 1, 2 (server), 9, 11 (server) pass; traceability Phase 1 rows green. |
| **2 — Browser + relay** (complete 2026-12-11) | `/browser` full signal set (§7) incl. consent machine, `/relay` handler (§8) with canonicalization, generic direct-endpoint mode (no credential providers in v1). | Browser integration suite green; relay cases 4–5, consent case 3, final-flush case 12 pass; bundle gate active. |
| **3 — SvelteKit + sample** (complete 2026-12-11) | `/sveltekit`, `/sveltekit/client`, three-file wiring, `examples/sveltekit`, Playwright e2e. | E2E matrix green on Chromium/Firefox/WebKit; cases 6, 7, 8 pass. |
| **4 — Docs + release** (preparation complete 2026-12-12, D56; release pending maintainer bootstrap) | README (setup in first screen), configuration reference, privacy/defaults page, relay security page, migration/upgrade notes, changelog+tag release to npm (D55). | Docs examples compile/run in CI; package checks green; 0.1.0 published via trusted publishing (§14.2) and verified installable from npm in a clean sample. Preparation gate met (docs/gates/RELEASING merged, CI green); publish gate remains open until the maintainer runs the bootstrap + Trusted Publisher + tag sequence in `RELEASING.md`. |

Phases 1 and 2 may overlap in parallel worktrees after Phase 0 (shared core
lands first). Phase 3 depends on both. No phase starts on unverified
assumptions from a previous phase; gate failures stop the line.

Repository: **`auricvex/spectro-js`**, public, MIT licence (matching the
family). GitHub security features on from day one: Dependabot alerts +
security updates, secret scanning + push protection, CodeQL, and private
vulnerability reporting with a `SECURITY.md` disclosure policy. Commits
authored in the maintainer's name. No consumer projects are named in the
repo, docs, or issues.

---

## 14. Toolchain and release

### 14.1 Toolchain

- **Package manager:** pnpm (workspace for package + examples).
- **Language:** TypeScript strict mode (`strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`), target ES2022, module NodeNext/bundler
  resolution per entry as appropriate.
- **Build:** tsdown (ESM output + declarations), `sideEffects: false`
  preserved. **Source maps are published** in the tarball (debugging
  spectro itself must not require a rebuild); they are excluded from the
  browser bundle-size budget, which measures shipped JS only.
- **Test:** Vitest (unit/integration), Playwright (e2e sample app).
- **Lint/format:** Biome (D41) — one toolchain for lint, format, and
  import organization. Rules are fixed, never disabled to hide errors;
  warnings fail CI.
- **Versioning/changelog:** `CHANGELOG.md` + git tag releases (D55,
  template standard; changesets removed). Changelog gate runs in
  `pnpm check`; release notes are the changelog section for the tag.
- **CI:** GitHub Actions, template trio plus spectro e2e — `ci.yml`
  (check incl. boundaries/exports/changelog/licence gates, test with
  coverage thresholds, package publint/attw/tarball/bundle/smoke,
  clean-consumer), weekly `audit.yml` (dependency audit; licence
  check gates every push inside CI), `release.yml` (tag publish,
  dispatch dry-run), `bootstrap.yml` (dispatch-only first publish),
  `e2e.yml` (Playwright, three browsers). Node versions are **pinned
  exactly**: `22.15.0` (the floor — stricter than the template's
  `>=22.12`, OTel SDK 3 floor) and `24.24.0`. TypeScript consumer
  compatibility is tested at TS 5.0 and current TS (§12).

### 14.2 Release

- Publishing via **npm trusted publishing (OIDC from GitHub Actions)** with
  provenance attestation. **No long-lived `NPM_TOKEN`** exists in secrets.
- Release flow (D55): changelog section + version bump merged → tag
  `vX.Y.Z` → `release.yml` builds, tests, publishes via OIDC, and
  creates the GitHub release from the changelog section. Dispatching
  `release.yml` is dry-run only and publishes nothing.
- First publish (0.1.0) additionally requires: npm scope access verified
  (the `@auricvex` scope exists and the publishing identity controls it),
  package name availability confirmed at publish time (absence of a
  package today does not prove publishability), README install
  instructions verified against the published artifact in a clean
  project. Bootstrap (Phase 0 research, D40): a trusted publisher cannot
  be configured before the package exists, so the first publish cannot
  be OIDC. Procedure (D55): maintainer runs the dispatchable
  `bootstrap.yml` with a temporary `NPM_BOOTSTRAP_TOKEN` repository
  secret (never a workflow input), publishing placeholder `0.0.0`
  under the `bootstrap` tag; delete the secret and revoke the token
  immediately after. Then configure the trusted publisher immediately
  (explicitly allowing `npm publish`, not stage-only), then OIDC-publish
  the real 0.1.0 **within the 2-day trust-validation window** or the
  configuration expires. After trust works, set publishing access to
  require 2FA and disallow tokens. No long-lived token ever exists.

### 14.3 Semver policy

- Pre-1.0: minor versions may break API, with the changelog documenting every
  break; patch versions never break. The simplicity contract (§1) and
  privacy defaults (§7.4) are treated as stable from 0.1.0 — weakening a
  privacy default is a breaking change at any version.
- Wire-visible names (`spectro.*` events/attributes, metric names) are API
  (§9).
- OTel SDK major upgrades, SvelteKit peer-range changes, and browser
  package unpinning are explicit decisions recorded in §15.

### 14.4 Supported environments (v1 claims)

| Environment | Claim |
|---|---|
| Node.js | `>=22.15.0` (SDK 3.x floor), CI-tested on floor + current LTS. |
| Browsers | Current Chromium, Firefox, Safari/WebKit via Playwright. Older browsers: best-effort, no polyfills shipped; missing APIs (e.g. `sendBeacon`) degrade per §7.6. |
| SvelteKit | Versions verified in Phase 0 (§10.7), `adapter-node` primary. |
| Edge / Bun / Deno / Workers | **Not claimed.** Core/relay are fetch-standard by construction; support lands only with CI evidence. |
| TypeScript | Consumer TS >= 5.0 for types; runtime has no TS requirement. |

---

## 15. Decisions log

All entries DECIDED unless marked VERIFY IN PHASE 0. Rationale is recorded
so future changes argue with the reasoning, not with a bare conclusion.

| # | Decision | Rationale |
|---|---|---|
| D1 | General JS library with a thin SvelteKit layer, not a Svelte-only library. | The valuable majority (config, redaction, sampling, export, relay) is framework-agnostic; family pattern is general core + thin framework layer. |
| D2 | Full browser support in v1. | Product completeness for a standalone public library, decided explicitly after assessing that current internal use does not strictly require it. Browser-lite and server-only were considered and rejected by the maintainer. |
| D3 | Remaining design decisions delegated to best judgment under the mission: simplicity in collecting observability. | §1 contract is the tiebreaker for every unspecified choice. |
| D4 | Package name `@auricvex/spectro`, single package, subpath exports. | Scoped name is guaranteed-owned; one version for server+browser halves of the same app; split only on a real trigger. |
| D5 | ESM-only. | Dual-package hazard would cause silent telemetry loss (§3.2). |
| D6 | No auto-instrumentation by default; compose OTel SDK manually; no `sdk-node`/auto-instrumentations bundle. | Patching machinery and mega-bundles violate simplicity and safety defaults. |
| D7 | `@opentelemetry/api` peer dependency; `@sveltejs/kit` optional peer; experimental browser packages pinned exactly. | One API instance; no forced framework dep; upstream churn contained. |
| D8 | Browser event model (events for page life, spans for fetch/manual), no Zone.js. | Matches Browser SIG direction; page events have no natural span end. |
| D9 | Sampling default 1.0 both sides; browser session-based; errors force-kept under rate cap. | Simplicity of collection; bounded volume via caps/dedupe/rate limits; one-line opt-down documented. |
| D10 | User actions on by default, minimal (tag/role/type/label only). | Error context without surveillance; no text/values/IDs. |
| D11 | Identity: per-tab session only; `setUser` opaque-ID-only. | Personal data unrepresentable in the API. |
| D12 | Console capture and resource timing off by default. | Leak and volume traps; opt-in exists. |
| D13 | Relay in v1, same-origin default intercepted by SvelteKit `handle`; fail-closed auth; anonymous only explicit. | Browser can never hold upstream credentials; three-file wiring preserved. |
| D14 | Browser transport OTLP/JSON; relay validates, redacts, stamps, and re-encodes canonical JSON. | Beacon-compatible; stamping requires decode; original body never forwarded. |
| D15 | SvelteKit native spans never duplicated; `handle` adds RED metrics + enrichment; fallback span only when native tracing off. | Respect first-party instrumentation; route-pattern cardinality. |
| D16 | Browser↔server join via injected `traceparent` meta, link not parent. | Honest causality; CSP-friendly; no inline script. |
| D17 | Explicit three-file wiring; no Vite plugin, no config file in v1. | No magic; plugin justified only by future source-map upload. |
| D18 | Secrets only in server env; browser config has no credential fields. | Leak unrepresentable, not merely discouraged. |
| D19 | No endpoint = console-only + explicit not-exported line; never localhost default. | Family invariant; development must not masquerade as production. |
| D20 | Invalid config throws at init; after init telemetry never throws into the app; no silent loss (diagnostics). | Programmer errors loud early; runtime failures counted, never contagious. |
| D21 | pnpm, TS strict, tsdown, Vitest, Playwright, ~~changesets~~ (superseded D55); npm trusted publishing + provenance; no long-lived `NPM_TOKEN`. | Modern, auditable toolchain; no long-lived publish credential. |
| D22 | Node >=22.15; edge/Bun/Deno unverified and unclaimed in v1. | SDK 3.x floor; honest support claims (§1 rule 9). |
| D23 | Relay accepts OTLP/JSON only; protobuf rejected `415`. No pass-through, no unsafe opt-in. | Validation/redaction/stamping require decoding; an undecoded path would void every relay guarantee (§8). |
| D24 | Consent beats force-keep, always. Instrumentations install on grant, remove on revoke; pre-grant data is lost, never backfilled; `setUser` while disabled is dropped. | Pre-consent data must not exist; force-keep is a sampling concept, never a consent override (§7.4). |
| D25 | Single SvelteKit config path: `init({ sveltekit: {...} })`. No handle factory in v1. | Two ways to configure the same thing is how options silently diverge (§10.3). |
| D26 | Email addresses redacted by default everywhere; explicit `redactEmail: false` opt-out. | Log lines collect emails incidentally far more often than operationally (§6.6). |
| D27 | Generic token/DPoP providers deferred to v0.2. | Simplicity budget spent on the relay path, which needs no client credential (§8.6). |
| D28 | Relay is same-origin only in v1; Origin validation is the CSRF control; no relay CORS. | Cross-origin belongs to collector CORS in direct-endpoint mode (§8.4, §8.6). |
| D29 | Relay abuse model is staged: pre-auth per-IP → origin → auth (2 s timeout) → post-auth per-subject → streaming caps → canonicalize. Client address only from a trusted host source; forwarded headers never trusted by default. | Cheap checks first; spoofable keys are not rate limits (§8.4). |
| D30 | Lifecycle: identical re-init idempotent, differing identity config throws, init after shutdown throws; global-registry instance survives HMR/duplicate copies. | Silent divergence and double registration are silent data loss (§4.8). |
| D31 | Final flush: one combined 56 KiB budget, exact byte accounting, errors-first priority, at-least-once delivery stated. | Beacon ceiling is shared; priorities decide what survives (§7.6). |
| D32 | Unknown config keys warn, never throw; no `SPECTRO_*` env vars; upstream headers env-only even on the server. | Forward compatibility; one env namespace; secrets rule with no exceptions (§5). |
| D33 | Repo `auricvex/spectro-js`, MIT licence, source maps published, security disclosure via `SECURITY.md` + private vulnerability reporting. | Family consistency; debuggability; responsible disclosure path (§13–§14). |
| D34 | Own browser instrumentations over `sdk-trace`+`sdk-logs`+`web-vitals` (pinned), not `@opentelemetry/browser-*`. Phase 0 evidence 2026-12-11: upstream (browser-sdk 0.11.0, browser-instrumentation 0.14.0) composes cleanly with api 1.10.0/SDK 3.1.2, zero peer conflicts, all signals arrived in Chromium — but bundle 35,476 B gzip vs hand-composed 22,746 B (+56%), defaults leak element IDs/coordinates/query keys, hash events emitted, localStorage session, consent-off still exports manual telemetry. Spectro needs scrubbing/consent/fingerprint/transport layers either way. Budget stays 50 KB gzip. | Size + privacy + control; experimental-API churn avoided. Revisit if upstream stabilizes with privacy-safe defaults. |
| D35 | Processor-level redaction via in-place mutation in `onEnd`/`onEmit`, fail-closed; spectro owns batch queues both runtimes (no SDK batch processors); server export is OTLP/JSON. | Phase 0: late attrs/events/links/status/log bodies/escape-hatch all redacted on the wire; SDK batch cannot purge, report shutdown drops, or count queue-full without experimental self-obs. Exporter 0.302.0 serializes JSON, verified. |
| D36 | Sampler wrapped in `createAlwaysRecordSampler`; force-keep checks parent sampled flags (no orphans); route force-keep works on native spans except sequenced-handle spans. | Phase 0: NOT_RECORD spans invisible to processors, error-log-on-sampled-out otherwise impossible; orphan export proven and prevented by parent check; `http.route` present at sampler time except sequenced spans. |
| D37 | SvelteKit peer `^2.70.0 \|\| ^3.0.0`; config per major (Kit 3 vite.config `tracing:{server:true}`, Kit 2 svelte.config experimental flags); enrichment via `event.tracing.root`; handleError destructures both input shapes; `sveltekit.basePath` config strips base before relay matching; relay-prefix native spans dropped by sampler/processor. | Phase 0 sample app Kit 3.5.2/2.70.4, adapter-node, real Chromium; every §10.7 conditional passed, base-path assumption corrected. |
| D38 | Spectro transport layer owns browser batching/flush; stock exporter config cannot meet §7.6 (no byte cap — 50×4 KB became one 214 KB POST; no sendBeacon; keepalive silently disabled >60 KB). | Phase 0 measured. Own queues share byte accounting with §7.6 final-flush budget. |
| D39 | Init checks `setGlobal*Provider` boolean returns and installs a diag logger; duplicate API copies at same version are benign for reading but second provider registration is silently refused without diag. | Phase 0 duplicate-API probe. Silent refusal is silent data loss (§1). |
| D40 | npm first publish cannot be OIDC (trusted publisher needs existing package). Bootstrap: manual placeholder `0.0.0` publish, configure trust allowing `npm publish`, OIDC 0.1.0 within 2-day validation window, then disallow tokens. | Phase 0 docs research (npm trusted-publishers docs + npm/cli#8544 corroboration). No token ever created. |
| D41 | Biome 2.6.10 (pinned exactly) for lint + format + import organization, chosen Phase 1 Batch 0, 2026-12-11. Evidence: typescript-eslint 8.75.0 supports TypeScript `>=4.8.4 <6.1.0`, so ESLint+Prettier would force the library off current TypeScript 7.0.2; Biome is one pinned dev dependency vs four-plus plus config glue; format 5 ms / full check ~90 ms on the scaffold; recommended preset plus strict rules (noExplicitAny, noNonNullAssertion, useImportType, unused as errors) and type-aware `noFloatingPromises` as error. Trade-offs accepted: no `.svelte` support (library ships none; example app may carry own tooling) and a smaller type-checked rule set than typescript-eslint, covered by tsc strict. Single override: `noConsole` off in `scripts/` only (CLI check scripts). | One toolchain, current TypeScript, floating-promise safety for telemetry code, check cheap enough for every save and CI job. |

| D42 | Dedicated `logRecordsSampledOut` diagnostics counter for log records/events dropped by a sampled-out browser session (force-kept errors excluded). | `exportDropped` must stay a pure export-failure signal; sampling is a configured decision, not a failure. No silent loss: the drop is counted, in its own counter (§4.6, §7.3). |
| D43 | Relay-mode client markers: fetch flushes carry `x-spectro-client: 1`, `sendBeacon` flushes carry `?spectro-beacon=1`; direct-endpoint mode sends neither marker. | A beacon cannot set headers and is otherwise indistinguishable from a cross-site form post; the marker lets the relay apply the header exemption only to beacons. Direct mode stays plain OTLP/JSON so collector CORS needs only `content-type` (§7.6, §8.4, §8.6). Markers are identification, never the CSRF control — Origin validation is. |
| D44 | Relay string caps split by kind: names (span/event/severity/event-name) 8192 chars; attribute strings, log bodies, status messages 4096 chars; truncation counted in `valuesTruncated`. | 4096 matches the client-side free-text cap (§6.6), so the relay never truncates legitimate client telemetry the client would not have truncated itself; names get the wider §8.5 bound (§8.5). |
| D45 | Missing upstream endpoint (neither `upstreamEndpoint` nor `OTEL_EXPORTER_OTLP_ENDPOINT`) throws at relay handler creation. | A relay with nowhere to forward is a programmer error; invalid config throws at creation/init, never degrades into per-request failures (D20, §8.3). |
| D46 | Web-vitals observers register at most once per instance, never before the first consent grant; after revoke they remain registered but inert (consent-gated callbacks, pending values discarded). | `web-vitals` provides no unregister; pretending removal happened would be a false claim. Inert-and-gated preserves the consent guarantee — nothing stored, emitted, or sent while off — and pre-grant no observer exists at all (D24, §7.4). |
| D47 | SvelteKit relay `trustedOrigin` per-origin handler cache deferred to Phase 3. | The standalone handler (Phase 2) takes a fixed origin and needs no cache. The SvelteKit `handle` derives origin per request (`event.url.origin`); caching one handler per origin preserves limiter/diagnostics state, and belongs with the Phase 3 integration that creates it (§8.3, §10.3). |
| D48 | Relay native spans dropped under every sampler mode: `http.url`/`url.full` pathname parsing (Kit root route is `unknown`), `spectro.relay=true` stamp on root+active span, bounded dropped-trace registry (2048 IDs, 10-min TTL). Interception keys on base-stripped `request.url` pathname; `event.url` supplies origin only. | Phase 3 adversarial review: relay root/sequenced spans exported as app traces and e2e assertion could not see them; non-parent-based samplers resurrect children. E2E now asserts zero relay-trace spans after settle+flush (§10.3, case 6). |
| D49 | Abort before response: RED completes immediately on `request.signal` abort with `error.type=aborted` and NO `http.response.status_code` (`statusCode` optional in helper); abort after headers records sent status + aborted; etag revalidation records 304; discarded bodies complete via FinalizationRegistry backstop. Gauge decrements exactly once in all paths. | No status was sent pre-response; 499/500/0 would lie or pollute. Kit discards wrapped bodies on 304/data-redirect, leaking gauge without anticipation+backstop (§6.4, case 7). |
| D50 | One shared relay handler per upstream base with per-request trusted origin/address; limiter state keyed by IP/subject across origins. Supersedes D47 per-origin handler cache. | Per-origin LRU cache let Host-rotation churn reset rate limiters. Origin validation unchanged; same IP across origins shares a bucket (§8.4, §10.3). |
| D51 | Kit 3 expected errors classified by `kind` (`app`/`framework`/`validation` expected unless known status ≥500), both sides; exactly one error log per failure (WeakSet by error object + trace/name/message dedupe). | Installed Kit 3.5.2 app-error bodies carry `status`, so `error(500)` is error-level; status-less app body warns. One throw previously produced up to four error logs (§10.4). |
| D52 | Prerender detected via `sveltekit-prerender` origin or `getClientAddress()` prerender throw; skip relay interception, RED, meta injection; native spans stamped `spectro.prerender` and dropped. Transform always returns html; duplicate/stale traceparent metas removed server+client; sequence transform order app first, spectro second. | Prerendered HTML must not bake a build-time traceparent for every visitor, nor record build RED (§10.3, §10.5). |
| D53 | `handle`/`handleError` generic over event type, assignable to Kit `Handle` and composable via `sequence()` on Kit 3.5.2 and 2.70.4, type-fixture checked by svelte-check in CI. | Structural types previously failed strictFunctionTypes; unannotated export hid it. Documented composition must typecheck (§10.2). |
| D54 | Bfcache `pageshow.persisted` restore NOT claimed: headless e2e proves back-forward navigation event + real tab-close flush (Chromium/Firefox/WebKit), test renamed honestly. §12.2 case 12 bfcache clause remains open until a persisted-restore proof exists. | Popstate emits back-forward regardless of bfcache; claiming bfcache coverage would be a false claim (§1 rule 9). |
| D55 | Tooling refactored onto `typescript-library-template` standard (Ade, 2026-12-11, before Phase 4): consolidated `ci.yml` + weekly `audit.yml` + tag `release.yml` + dispatch `bootstrap.yml` + shared setup action; `CHANGELOG.md`+tag releases replace changesets; coverage (honest baseline thresholds 86/87/79/86, ratchet up), boundary/exports/smoke gates, justfile/AGENTS/issue templates adopted; `@types/node` aligned to template 26 (supersedes Dependabot PR #1). Deviations kept: engines `>=22.15.0` (template `>=22.12` weaker, OTel floor), exact Node pins 22.15.0/24.24.0, 3-browser `e2e.yml`, bundle gate, examples incl. Kit 2 fixture + audit ignores, subpath exports/peers, audit `--audit-level=moderate`, rename script NOT adopted (already named). Template does not SHA-pin actions; parity kept. Library behaviour unchanged. | One standard across Ade's TS libraries; template gates (boundaries/exports/smoke/coverage) are equal-or-better; spectro-stricter items are load-bearing (floor, e2e, bundle, Kit 2 evidence) and documented in-workflow. |

| D56 | Phase 4 preparation (2026-12-12): (a) README canonical three-file setup leads with `allowAnonymousRelay: true` for a public site, under a prominent anonymous-relay warning, with the `relayAuth` session form immediately after — a deliberate deviation from the §10.2 sketch, whose `getSession` was undefined application code and therefore could not be the verbatim, e2e-proven canonical setup; fail-closed default unchanged (neither option = relay rejects). `e2e/readme-setup` extracts the three files verbatim from the README and proves browser telemetry through the relay (Chromium-only, stated reason: wiring proof, browser behaviour already three-browser via `e2e/full-path`). (b) Docs drift gate `pnpm check:docs` in `pnpm check`: option names extracted from `src/` config interfaces must be documented in `docs/configuration.md` (and table tokens must exist in code), every `OTEL_*`/`NODE_ENV` variable read in `src/` must be documented, every ```ts example under `docs/` typechecks against the real entries, relative links/anchors resolve, unrecognised code fences fail. (c) TypeScript consumer gate in `pnpm package`: consumer snippet compiled against the packed tarball with TypeScript 5.0.4 (supported floor) and current TypeScript, `skipLibCheck` off; plus package-metadata gate in `pnpm check`, tarball allowlist derived from `files` with every exports target required, CI clean consumer on both exact Node pins (22.15.0 + 24.24.0) with `process.version` assertion and a real init/run/shutdown cycle. (d) `CHANGELOG.md` `0.1.0` draft section + `RELEASING.md` first-release checklist; Dependabot ignores `@sveltejs/kit` semver-major (Kit 2 fixture protection). No publish/tag/bootstrap dispatch in this phase; `0.1.0` awaits the maintainer sequence. | The canonical setup must be copy-paste-runnable and machine-proven verbatim, which an undefined session helper cannot be; anonymous-first is safe only with the warning prominent and the authenticated form adjacent. Docs and types are release contract surface, so drift must fail CI rather than a user's first install. |

---

## 16. Risks and open questions

Only real risks, each with a resolution path. Anything resolved moves to
§15 with its evidence.

| Risk | Impact | Resolution path |
|---|---|---|
| ~~Browser packages don't compose with SDK 3.x~~ — resolved Phase 0: they compose; own instrumentations chosen anyway (D34). | — | Closed 2026-12-11. |
| Browser bundle too large for the simplicity/adoption story. | Users reject the browser entry; budget gate blocks release. | Phase 0 measured 22.7 KB gzip hand-composed vs 50 KB budget; re-measure at Phase 3 gate with full spectro layer. Budget raised only by explicit decision with numbers. |
| SvelteKit native tracing APIs/config shift across versions. | Integration breakage, duplicated or missing spans. | Verify in Phase 0, pin peer range to tested versions, e2e sample app in CI catches drift on upgrade. |
| Relay abuse on anonymous public deployments (telemetry spam, cost). | Upstream quota/cost burn. | Fail-closed default, explicit anonymous opt-in, staged limits + canonicalization caps (§8.4–§8.5), same-origin only, docs state the trade-off plainly. Per-instance limiter limitation documented. |
| Privacy regression via a future instrumentation or attribute. | Trust-destroying leak. | Privacy defaults are semver-stable (§14.3); non-negotiable tests (§12.2); redaction-before-queue on both sides; relay re-redacts. |
| OTel semantic-convention renames (HTTP/browser attributes still evolving). | Dashboard/query churn for users. | Follow semconv, treat wire names as API (§9), changelog every rename, dual-emit during transitions if needed. |
| Error force-keep in sampled-out sessions surprises privacy reviewers. | Perceived consent/sampling violation. | Documented prominently; consent beats force-keep always (D24, §7.4) — force-keep applies to sampling, never to consent. |
| `sendBeacon` + auth cookies on final flush (SameSite, partitioned cookies). | Final-flush 401s on some deployments. | E2E test with cookie-auth relay; document SameSite requirements; fetch-keepalive fallback path tested. |
| Duplicate-init / HMR double-registration in development. | Double telemetry in dev, confusion. | Idempotent init (§4), tested; dev warning names the cause. |

Open questions deliberately deferred past v1 (not blockers): source-map
upload design, XHR instrumentation, browser metrics signal, offline
persistence, edge runtime entry points, Vite plugin, generic token/DPoP
providers (v0.2, D27), cross-origin relay/CORS (D28), protobuf at the
relay (D23). Each enters only via a new decision recorded in §15.

---

## Appendix A. Glossary

- **Guard** — the object returned by `init()`; owns flush/shutdown,
  diagnostics, and instance-bound helpers.
- **Relay** — server-side forwarder that holds upstream credentials,
  validates/limits browser telemetry, and stamps identity (§8).
- **Event** — a structured log record describing something that happened in
  the browser, identified by `event.name` (§7.1).
- **Force-keep** — a sampling rule or error path that records despite the
  configured ratio (§6.5, §7.3).
- **Diagnostics** — monotonic counters explaining everything spectro
  dropped, failed, or deduped (§4.6).

## Appendix B. What "done" means for v0.1.0

v0.1.0 is done when: all phase gates (§13) pass; the non-negotiable tests
(§12.2) are green; the sample SvelteKit app demonstrates browser → relay →
upstream with SSR trace linking in three browsers; the package installs
from npm into a clean project and the README's three-file setup works
verbatim; and every VERIFY item in §15 has been replaced by a dated
decision with evidence (Phase 0 closed V1/V2 as D34–D40; V3 lint
toolchain closed as D41 in Phase 1 Batch 0). Anything less is a pre-release, labelled as such.
