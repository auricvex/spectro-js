# Configuration reference

Every configuration option spectro accepts, with its default and its
environment equivalent where one exists. This page is checked in CI
against the option types in `src/` (`pnpm check:docs`): adding an
option to the code without documenting it here fails the build, and
every TypeScript example on the documentation pages is typechecked
against the real entry points.

spectro has no config file and no `SPECTRO_*` environment variables.
Configuration is one object passed to `init()` per runtime, plus
standard `OTEL_*` environment variables on the server.

## Precedence and validation

Server (Node.js, relay): explicit config object wins over `OTEL_*`
environment variables, which win over defaults. Browser: explicit
config object, then defaults — browser code reads no environment.

- Invalid configuration throws synchronously at `init()` (or at
  `createRelayHandler()`) with a `SpectroConfigError` naming the
  offending field. Secret values are never echoed in the message.
  Invalid means, for example: `serviceName` missing after the
  environment merge, `sampling.ratio` outside `0..1`, a malformed
  `endpoint`, or `endpoint` and `relayPath` both set in browser
  config.
- Unknown top-level keys warn once, naming the key, and are ignored —
  a config written for a newer spectro must not crash an older one.
  TypeScript still catches typos at compile time.
- After a successful `init()`, nothing throws into application code:
  exporter, relay, and redaction failures are counted in
  `diagnostics()` and swallowed.
- Configuration is immutable after `init()`, except `setEnabled()` and
  `setUser()`. There is no live-reconfiguration API.
- Duplicate `init()` with an identical normalized config returns the
  existing guard (the HMR path) and increments `initIgnored`. A
  differing `serviceName`, `endpoint`, `relayPath`, `environment`, or
  `release` throws; other differences warn once and are ignored —
  first init wins. `init()` after `shutdown()` throws; tests use
  `resetSpectroForTests()` from `@auricvex/spectro/testing`.

## Root entry (`@auricvex/spectro`)

The root entry has no `init()` and no configuration. It exports the
shared types and the universal `logger` / `traced()` helpers, which
dispatch to whichever runtime instance is active and are safe no-ops
before `init()`. The shared option types below are used by the Node
and browser entries.

### `SamplingConfig` (Node)

| Option      | Type              | Default | Notes                                                                                                                                                                                                                   |
| ----------- | ----------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ratio`     | `number` (`0..1`) | `1.0`   | Head sampling ratio. Below `1`, the root-span decision is trace-ID-ratio based and children follow the parent. The browser equivalent is `sampling.ratio` too, but session-based (see Browser).                         |
| `forceKeep` | `SamplingRule[]`  | `[]`    | Rules that keep matching spans regardless of `ratio`. Node only; the browser config has no `forceKeep` field. Force-keep never overrides consent/`enabled: false`, `OTEL_SDK_DISABLED`, or a sampled-out remote parent. |

### `SamplingRule`

All criteria present in a rule must match; a missing attribute never
matches; attribute values compare with strict type equality
(`"200"` is not `200`). `spanName` and `route` are exact matches, or
prefix matches when the pattern ends in `*`.

| Option       | Type                                          | Default | Notes                                                               |
| ------------ | --------------------------------------------- | ------- | ------------------------------------------------------------------- |
| `spanName`   | `string`                                      | unset   | Force-keep spans whose name matches (exact or trailing-`*` prefix). |
| `route`      | `string`                                      | unset   | Force-keep spans whose `http.route` / route pattern matches.        |
| `attributes` | `Record<string, string \| number \| boolean>` | unset   | Force-keep spans carrying all of these attribute values at start.   |

```ts
import type { SamplingConfig } from '@auricvex/spectro';

export const sampling: SamplingConfig = {
  ratio: 0.1,
  forceKeep: [
    { route: '/checkout/*' },
    { spanName: 'example.critical_operation' },
    { attributes: { 'example.tier': 'critical' } },
  ],
};
```

### `TracedOptions`

Passed as the third argument to `traced(name, fn, options)`.

| Option       | Type                                                             | Default      | Notes                                    |
| ------------ | ---------------------------------------------------------------- | ------------ | ---------------------------------------- |
| `attributes` | `Attributes`                                                     | unset        | Span attributes; redacted before export. |
| `kind`       | `'internal' \| 'client' \| 'server' \| 'producer' \| 'consumer'` | `'internal'` | OpenTelemetry span kind.                 |

### `Redactor`

An object with one method, `redact(key, value)`, returning the
redacted value or `undefined` to drop the attribute. It runs after
the built-in redaction, and its output is re-checked by the built-in
value rules, so a custom redactor cannot reintroduce a secret the
built-ins would have caught. If it throws, the attribute is dropped
and `diagnostics().redactionErrors` increments.

```ts
import type { Redactor } from '@auricvex/spectro';

export const redactor: Redactor = {
  redact(key, value) {
    return key === 'example.internal_id' ? undefined : value;
  },
};
```

`LogLevel` is `'trace' | 'debug' | 'info' | 'warn' | 'error' |
'fatal'`. `Attributes` is `Record<string, AttributeValue>`, where an
`AttributeValue` is a string, number, boolean, `null`, or nested
arrays/objects of those.

## Node entry (`@auricvex/spectro/node`)

`init(config?)` — the config argument is optional; an env-only
`init()` is satisfied entirely from `OTEL_*` variables.

| Option               | Type                     | Default              | Environment equivalent                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serviceName`        | `string`                 | from environment     | `OTEL_SERVICE_NAME`. Either source satisfies the requirement; config wins. Missing from both throws at `init()`.                                                                                                                                                                                                                                                                                            |
| `environment`        | `string`                 | `NODE_ENV` if set    | `NODE_ENV` (fallback only; `environment` in config wins). Maps to `deployment.environment.name`.                                                                                                                                                                                                                                                                                                            |
| `release`            | `string`                 | unset                | — Maps to resource `service.version` and `spectro.release`.                                                                                                                                                                                                                                                                                                                                                 |
| `endpoint`           | `string` (base URL)      | unset → console-only | `OTEL_EXPORTER_OTLP_ENDPOINT`; per-signal `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, and `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` are honoured when config `endpoint` is unset. Explicit config `endpoint` overrides all of them. With no endpoint anywhere, spectro exports nothing, never defaults to a localhost collector, and logs one explicit console-only line at init. |
| _(no config field)_  | —                        | —                    | `OTEL_EXPORTER_OTLP_HEADERS` — upstream credentials, server environment only, `key=value,key2=value2` (percent-decoded). There is deliberately no `headers` config field, even on the server. Malformed values throw at `init()` naming the variable, never echoing its value.                                                                                                                              |
| `sampling`           | `SamplingConfig`         | `{ ratio: 1.0 }`     | When `sampling` is unset: `OTEL_TRACES_SAMPLER` (one of `parentbased_always_on`, `parentbased_always_off`, `always_on`, `always_off`, `parentbased_traceidratio`, `traceidratio`) and, for the ratio modes, `OTEL_TRACES_SAMPLER_ARG` (`0..1`). Setting `sampling` in config replaces the env sampler entirely.                                                                                             |
| `redactor`           | `Redactor`               | built-ins only       | —                                                                                                                                                                                                                                                                                                                                                                                                           |
| `redactEmail`        | `boolean`                | `true`               | — Email addresses are redacted everywhere unless this is `false`. See [Privacy and defaults](privacy.md).                                                                                                                                                                                                                                                                                                   |
| `logLevel`           | `LogLevel`               | `'info'`             | — Records below this level are filtered before queueing and are not counted as drops.                                                                                                                                                                                                                                                                                                                       |
| `consoleLogs`        | `boolean`                | `true`               | — One JSON object per line (stdout up to `info`, stderr from `warn`), carrying the same redacted record that is exported.                                                                                                                                                                                                                                                                                   |
| `runtimeMetrics`     | `boolean`                | `true`               | — Event-loop delay, heap, and GC metrics (`spectro.node.*`), sampled every 30 s with unref'd timers.                                                                                                                                                                                                                                                                                                        |
| `shutdownSignals`    | `boolean`                | `true`               | — Flush on `SIGTERM`/`SIGINT`, then re-raise the signal.                                                                                                                                                                                                                                                                                                                                                    |
| `enabled`            | `boolean`                | `true`               | — Master switch. `OTEL_SDK_DISABLED=true` is stronger (below). Runtime changes go through `guard.setEnabled()`.                                                                                                                                                                                                                                                                                             |
| `resourceAttributes` | `Attributes`             | `{}`                 | `OTEL_RESOURCE_ATTRIBUTES` (merged, config wins per key). Allowlist-filtered before export: only `service.name`, `service.version`, `deployment.environment.name`, `spectro.release`, `telemetry.sdk.*`, and `process.runtime.name`/`version` survive — hostname, PID, container, and cloud identity never do.                                                                                              |
| `sveltekit`          | `SvelteKitServerOptions` | unset                | — The only SvelteKit server configuration path; see below.                                                                                                                                                                                                                                                                                                                                                  |

Endpoint rules (config and environment, validated at init): the
endpoint is a base URL and signal paths append after any path prefix
(`https://example.com/otel` → `https://example.com/otel/v1/traces`).
Trailing slashes are trimmed. Embedded credentials
(`https://user:pass@host`), query strings, fragments, and a base
ending in `/v1/traces`, `/v1/logs`, or `/v1/metrics` are rejected —
credentials belong in `OTEL_EXPORTER_OTLP_HEADERS`, never in a URL
that gets logged. Per-signal env endpoints are used as-is (a signal
suffix is expected there), with the same credential/query/fragment
rejection. Plain `http` to a non-local, non-private host is accepted
with a one-time warning, because telemetry and upstream headers
would travel unencrypted.

`OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`,
`OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`, and
`OTEL_EXPORTER_OTLP_METRICS_PROTOCOL`: spectro exports OTLP/HTTP JSON
only (`http/json`). Any other value is warned about once and ignored,
never silently honoured.

`OTEL_SDK_DISABLED=true` is the strongest switch: no providers are
registered, nothing is exported, the relay returns `503`, console
logging still works, `guard.enabled` is `false`, and drops are
counted as `consentDropped`. It beats `enabled`, sampling, and error
force-keep. It is a server environment variable and cannot reach the
browser; the browser equivalent is `enabled: false` in config.

### SvelteKit server options (`sveltekit`)

There is no separate handle factory: these options, passed to
`init({ sveltekit: { ... } })` in `src/instrumentation.server.ts`,
are the one configuration path.

| Option                          | Type                                                               | Default        | Notes                                                                                                                                                                                                                                                                                                     |
| ------------------------------- | ------------------------------------------------------------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sveltekit.relayPath`           | `string`                                                           | `'/__spectro'` | Relay interception prefix. The server `handle` intercepts exactly `{relayPath}/v1/traces` and `{relayPath}/v1/logs` (no trailing-slash variants) and interception wins over application routes. Must match the browser client's `relayPath`, subject to the base-path rule below.                         |
| `sveltekit.basePath`            | `string`                                                           | unset          | SvelteKit `paths.base`, e.g. `'/base'`. Request pathnames include the base, so spectro strips it before relay matching; the browser client's `relayPath` must include the base (`'/base/__spectro'`).                                                                                                     |
| `sveltekit.relayAuth`           | `(request: Request) => Promise<boolean \| { subjectId?: string }>` | unset          | Relay auth callback: validate the application session and return `false` to reject, `true` to accept, or `{ subjectId }` with an opaque ID to accept and stamp. Omit it with `allowAnonymousRelay` unset and the relay is fail-closed. See [Relay security](relay-security.md).                           |
| `sveltekit.allowAnonymousRelay` | `boolean`                                                          | `false`        | Explicit public-site opt-in. If `relayAuth` is also set, auth wins and anonymous mode is ignored — set exactly one.                                                                                                                                                                                       |
| `sveltekit.nativeTracing`       | `boolean`                                                          | `true`         | SvelteKit native tracing assumed on: spectro enriches the native root span and never duplicates it. `false` selects fallback mode, where spectro creates one server span per request honouring the incoming `traceparent`. Keep this in agreement with the application config; spectro warns on mismatch. |
| `sveltekit.relayLimits`         | `RelayLimits`                                                      | spec defaults  | Relay limit overrides; every field and default is in the relay table below.                                                                                                                                                                                                                               |

## Browser entry (`@auricvex/spectro/browser`)

`init(config)` — `serviceName` is the only required field. The
browser configuration type has no credential fields of any kind: no
headers, no token, no provider callbacks. A browser config object is
safe to commit and safe to bundle by construction.

| Option                         | Type                         | Default            | Notes                                                                                                                                                                                                                                                                                     |
| ------------------------------ | ---------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serviceName`                  | `string`                     | **required**       | Missing or empty throws at `init()`.                                                                                                                                                                                                                                                      |
| `environment`                  | `string`                     | unset              | Maps to `deployment.environment.name`.                                                                                                                                                                                                                                                    |
| `release`                      | `string`                     | unset              | Maps to resource `service.version` and `spectro.release`.                                                                                                                                                                                                                                 |
| `relayPath`                    | `string`                     | `'/__spectro'`     | Same-origin relay base path; telemetry posts to `{relayPath}/v1/traces` and `{relayPath}/v1/logs` on this origin. Mutually exclusive with `endpoint`; setting both throws. Include any SvelteKit `paths.base` prefix here.                                                                |
| `endpoint`                     | `string` (absolute URL)      | unset (relay mode) | Generic direct mode: absolute OTLP/HTTP base URL, for a same-origin proxy that injects credentials server-side or a collector with its own ingress controls. Must be HTTPS, or HTTP on localhost, else `init()` throws. No credential fields exist for this mode.                         |
| `sampling.ratio`               | `number` (`0..1`)            | `1.0`              | Session-based sampling: the decision is deterministic per tab session. Errors are force-kept in sampled-out sessions under a rate cap; consent beats force-keep always. There is no browser `forceKeep` option. Set via `sampling: { ratio: 0.1 }`.                                       |
| `redactor`                     | `Redactor`                   | built-ins only     | Runs after built-in redaction; output is re-checked.                                                                                                                                                                                                                                      |
| `redactEmail`                  | `boolean`                    | `true`             | Email addresses redacted everywhere unless `false`.                                                                                                                                                                                                                                       |
| `enabled`                      | `boolean \| (() => boolean)` | `true`             | Consent gate. A function is evaluated exactly once at `init()` (to read a consent cookie at startup); runtime changes go through `setEnabled()`. While consent is off, instrumentations are not installed and nothing is collected or backfilled. See [Privacy and defaults](privacy.md). |
| `userActions`                  | `boolean`                    | `true`             | Minimal click/submit events: action type, element tag, role, input type, route, and an explicit `data-spectro-action` label if present. Never text, values, name attributes, or element IDs. Password-field clicks record only the action type and route.                                 |
| `webVitals`                    | `boolean`                    | `true`             | Core Web Vitals events (CLS, INP, LCP, FCP, TTFB) as log records, not a metrics signal.                                                                                                                                                                                                   |
| `navigation`                   | `boolean`                    | `true`             | Initial, SPA, back-forward, and reload navigation events on normalized paths (query/fragment stripped, ID-like segments replaced with `:id`). Hash-only changes emit nothing.                                                                                                             |
| `fetchSpans`                   | `boolean`                    | `true`             | One client span per `fetch` call; wraps `window.fetch` (the single sanctioned platform patch, removed on disable/shutdown).                                                                                                                                                               |
| `consoleCapture`               | `boolean`                    | `false`            | Opt-in capture of `console.warn`/`console.error` as log records, redacted like everything else. Off by default: capturing `console.*` by default is how secrets reach telemetry.                                                                                                          |
| `resourceTiming`               | `boolean`                    | `false`            | Opt-in aggregated resource-timing events (count and total duration per initiator type, no URLs). Off by default.                                                                                                                                                                          |
| `propagateTraceHeaderCorsUrls` | `(string \| RegExp)[]`       | `[]`               | Cross-origin fetch targets that may receive a `traceparent` header. Same-origin targets always receive it; other cross-origin targets never do. String entries match an exact origin, optionally with a path prefix; RegExp entries are tested against the full URL.                      |
| `logLevel`                     | `LogLevel`                   | `'info'`           | Records below this level are filtered before queueing.                                                                                                                                                                                                                                    |

## Relay entry (`@auricvex/spectro/relay`)

`createRelayHandler(options)` returns a runtime-agnostic
`Request → Response` handler with a `diagnostics()` method. Mount it
where the browser client's relay path lands; the signal is decided
by the `/v1/traces` or `/v1/logs` path suffix.

| Option             | Type                                                               | Default                       | Notes                                                                                                                                                                                                                                                                                 |
| ------------------ | ------------------------------------------------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `upstreamEndpoint` | `string` (base URL)                                                | `OTEL_EXPORTER_OTLP_ENDPOINT` | Upstream OTLP/HTTP base URL; signal paths append after any prefix. Missing from both options and environment throws at handler creation, not on the first request. Same endpoint rules as Node.                                                                                       |
| `upstreamHeaders`  | `Record<string, string>`                                           | `OTEL_EXPORTER_OTLP_HEADERS`  | Upstream credentials, server-side only, never accepted from the client. When set in options, the environment variable is not consulted. `host`, `content-length`, `connection`, `transfer-encoding`, and `content-encoding` may not be set; duplicate names (case-insensitive) throw. |
| `serviceName`      | `string`                                                           | **required**                  | Identity stamped onto forwarded telemetry as `service.name`, replacing anything the client asserted.                                                                                                                                                                                  |
| `environment`      | `string`                                                           | unset                         | Stamped as `deployment.environment.name` when set.                                                                                                                                                                                                                                    |
| `release`          | `string`                                                           | unset                         | Stamped as `service.version` and `spectro.release` when set.                                                                                                                                                                                                                          |
| `auth`             | `(request: Request) => Promise<boolean \| { subjectId?: string }>` | unset                         | Auth callback. Required unless `allowAnonymous` is `true`; if both are set, auth wins and anonymous mode is ignored (with a warning). `subjectId` must be a non-empty string of at most 256 characters without control characters; any other return shape fails closed.               |
| `allowAnonymous`   | `boolean`                                                          | `false`                       | Explicit anonymous opt-in. Default is fail-closed: with neither `auth` nor `allowAnonymous: true`, every request is rejected with `403`. Read the warning in [Relay security](relay-security.md) before enabling.                                                                     |
| `trustedOrigin`    | `string`                                                           | **required**                  | Exact trusted origin, e.g. `'https://example.com'` — scheme, host, and port, no path, query, fragment, or credentials. Requests whose `Origin` header does not match exactly are rejected. Same-origin only; there is no relay CORS mode.                                             |
| `getClientAddress` | `(request: Request) => string \| null`                             | `() => null`                  | Trusted client-address source for rate-limit keys, supplied by the hosting platform. The relay never parses `X-Forwarded-For` itself. Without a trusted address, every request shares the `unknown` rate-limit bucket.                                                                |
| `limits`           | `RelayLimits`                                                      | spec defaults                 | Limit overrides; see below. The SvelteKit path spells this `sveltekit.relayLimits`.                                                                                                                                                                                                   |

### `RelayLimits`

Every limit is a positive integer unless noted; zero is allowed only
for the per-minute limits, where it rejects everything at that stage.
Upper bounds exist so a config typo cannot disable a cap: byte caps
at most 16 MiB, `maxRecordsPerRequest` at most 100000, per-minute
limits at most 1000000, timeouts at most 600000 ms. Out-of-range
values throw at handler creation. Unknown limit keys warn once and
are ignored.

| Option                         | Default            | Notes                                                                                                   |
| ------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------- |
| `limits.maxWireBytes`          | `262144` (256 KiB) | Request body cap before decompression, enforced while streaming. Over it: `413`, upstream untouched.    |
| `limits.maxDecompressedBytes`  | `1048576` (1 MiB)  | Cap after gzip decompression (and on identity bodies). Over it: `413`.                                  |
| `limits.maxRecordsPerRequest`  | `1000`             | Spans or log records per request. Over it: `413`.                                                       |
| `limits.preAuthPerIpPerMinute` | `120`              | Cheap per-client-address limit before auth and before any body work. Over it: `429` with `Retry-After`. |
| `limits.perSubjectPerMinute`   | `60`               | Post-auth limit keyed by the auth subject (or client address when anonymous/subjectless).               |
| `limits.perIpPerMinute`        | `300`              | Post-auth per-client-address limit.                                                                     |
| `limits.authTimeoutMs`         | `2000`             | Auth callback budget. Timeout: `503`; a throwing callback: `500`.                                       |
| `limits.upstreamTimeoutMs`     | `10000`            | Upstream forward budget, one attempt, no relay-side retry.                                              |

## SvelteKit client entry (`@auricvex/spectro/sveltekit/client`)

Client `init(config)` takes exactly the browser options above —
there is one browser configuration path, with the relay defaulting
to `/__spectro` (include any `paths.base` prefix in `relayPath`).
The entry additionally exports `handleError`, `setUser`,
`setEnabled`, `logger`, `traced`, `captureException`,
`diagnostics`, and the optional `spectroNavigation` helper.

`spectroNavigation(beforeNavigate, afterNavigate)` takes the
application's own `$app/navigation` functions as arguments (library
code never imports app aliases) and is wired once in the root
layout. It adds no configuration options; with it, navigation events
and fetch-span `http.route` attributes use exact route patterns,
without it they use normalized paths.

The client `handleError` input is supplied by SvelteKit, not by
application configuration: `error` (required), plus optional
`event` (route ID and URL), `status`, `message`, and `kind`,
covering both supported Kit majors. The Kit 2 `message` is never
reflected to the user; the return value is always the generic
`{ message: 'Internal Error', errorId }` shape.
